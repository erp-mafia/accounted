import { randomUUID } from 'node:crypto'
import { beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { PoolClient } from 'pg'
import { getClient, getPool, runAsServiceRole, withUserContext } from './setup'
import {
  insertAuthUser,
  insertCompanyMember,
  insertDraftJournalEntry,
  insertPostedJournalEntry,
  seedCompany,
  setActiveCompany,
} from './fixtures'

// pg-real coverage for 20261214170000_employee_expense_reports: the expense
// an employee reports through their own login. Their session reads and
// writes nothing of it (the server does, for them); members read the reports
// of their own company; what was reported does not change; a report is
// decided through decide_employee_expense_report only, as the person
// deciding, never by the person who reported it; and one report becomes at
// most one expense claim: a claim names its report and the approval claim it
// is registered under, is registered only while that very claim is held by
// the person registering it, and a report is approved exactly when a
// registered claim names it. A claim row a lapsed approval left without a
// posted verifikat is removed by the step that needs the report free; a
// receipt that is the underlag of another posted verifikat is not approved.

interface Seed {
  companyId: string
  fiscalPeriodId: string
  otherCompanyId: string
  owner: string
  member: string
  viewer: string
  invoicer: string
  otherOwner: string
  employeeUser: string
  employeeId: string
  loginId: string
  /** The member above, also employed in the company with an employee login of their own. */
  memberEmployeeId: string
  memberLoginId: string
}

let seed: Seed

/** Run one statement, expecting it to fail, without aborting the transaction. */
async function expectRefused(client: PoolClient, sql: string, params: unknown[]): Promise<string> {
  await client.query('SAVEPOINT refused')
  try {
    await client.query(sql, params)
  } catch (err) {
    await client.query('ROLLBACK TO SAVEPOINT refused')
    return (err as Error).message
  }
  await client.query('ROLLBACK TO SAVEPOINT refused')
  throw new Error(`expected the statement to be refused: ${sql}`)
}

/** The same, on a connection of its own (no session claims: the migration role). */
async function refusedByPool(sql: string, params: unknown[]): Promise<string> {
  try {
    await getPool().query(sql, params)
  } catch (err) {
    return (err as Error).message
  }
  throw new Error(`expected the statement to be refused: ${sql}`)
}

/** A hash no other document has: every file is its own bytes unless a test says they are the same. */
const freshHash = () => randomUUID().replace(/-/g, '').repeat(2)

async function insertDocument(
  companyId: string = seed.companyId,
  uploadedBy: string = seed.employeeUser,
  hash: string = freshHash(),
): Promise<string> {
  const id = randomUUID()
  await getPool().query(
    `INSERT INTO public.document_attachments
       (id, user_id, uploaded_by, company_id, file_name, mime_type, file_size_bytes, storage_path, sha256_hash, upload_source)
     VALUES ($1, $2, $2, $3, 'kvitto.pdf', 'application/pdf', 1024, $4, $5, 'file_upload')`,
    [id, uploadedBy, companyId, `documents/${companyId}/${uploadedBy}/${id}_kvitto.pdf`, hash],
  )
  return id
}

interface Report {
  id: string
  documentId: string
  employeeId: string
}

const REPORT_INSERT = `INSERT INTO public.employee_expense_reports
       (id, company_id, employee_id, login_id, requested_by, expense_date, amount_sek, description, document_id)
     VALUES ($1, $2, $3, $4, $5, '2026-11-02', 349.50, 'Tågbiljett', $6)`

async function insertReport(
  by: { employeeId: string; loginId: string; user: string; companyId?: string; documentId?: string } = {
    employeeId: seed.employeeId,
    loginId: seed.loginId,
    user: seed.employeeUser,
  },
): Promise<Report> {
  const id = randomUUID()
  const companyId = by.companyId ?? seed.companyId
  const documentId = by.documentId ?? (await insertDocument(companyId, by.user))
  await getPool().query(REPORT_INSERT, [id, companyId, by.employeeId, by.loginId, by.user, documentId])
  return { id, documentId, employeeId: by.employeeId }
}

async function insertEmployee(companyId: string, firstName: string, createdBy: string): Promise<string> {
  const id = randomUUID()
  await getPool().query(
    `INSERT INTO public.employees
       (id, company_id, user_id, first_name, last_name, personnummer, personnummer_last4, employment_start,
        salary_type, hourly_rate, email)
     VALUES ($1, $2, $3, $4, 'Anställd', $5, '0000', '2026-01-01', 'hourly', 180, $6)`,
    [id, companyId, createdBy, firstName, `enc-payload-${id}`, `${firstName.toLowerCase()}-${id}@test.invalid`],
  )
  return id
}

async function insertLogin(companyId: string, employeeId: string, userId: string, invitedBy: string): Promise<string> {
  const id = randomUUID()
  await getPool().query(
    `INSERT INTO public.employee_logins (id, company_id, employee_id, email, user_id, invited_by, accepted_at)
     VALUES ($1, $2, $3, $4, $5, $6, now())`,
    [id, companyId, employeeId, `login-${id}@test.invalid`, userId, invitedBy],
  )
  return id
}

interface ReportState {
  status: string
  decided_by: string | null
  expense_claim_id: string | null
  document_id: string | null
}

async function stateOf(id: string): Promise<ReportState> {
  const { rows } = await getPool().query<ReportState>(
    `SELECT status, decided_by, expense_claim_id, document_id FROM public.employee_expense_reports WHERE id = $1`,
    [id],
  )
  return rows[0]
}

interface Decided {
  status: string
  decision_reason: string | null
  decided_at: string
  decided_by: string | null
  approved_now: boolean
  took_over: boolean
  amount_sek: number | null
  employee_id: string
  document_id: string | null
  expense_claim_id: string | null
  claim_state: string
}

async function decide(
  client: PoolClient,
  args: { report: string; actor: string; action: string; claimedAt?: string | null; note?: string | null },
): Promise<Decided> {
  const { rows } = await client.query<{ result: Decided }>(
    `SELECT public.decide_employee_expense_report($1, $2, $3, $4, $5::timestamptz, $6) AS result`,
    [seed.companyId, args.report, args.actor, args.action, args.claimedAt ?? null, args.note ?? null],
  )
  return rows[0].result
}

const decideSql = (action: string) => `SELECT public.decide_employee_expense_report($1, $2, $3, '${action}')`

/** Claim the report for approval as `actor`, and answer the claim. */
function claim(report: Report, actor: string = seed.member): Promise<Decided> {
  return runAsServiceRole((client) => decide(client, { report: report.id, actor, action: 'claim' }))
}

async function lapseClaim(id: string): Promise<void> {
  await getPool().query(
    `UPDATE public.employee_expense_reports SET decided_at = decided_at - interval '3 minutes' WHERE id = $1`,
    [id],
  )
}

/**
 * Age the approval claim past its two minutes together with the claim row
 * registered under it, which carries the claim's time. With every trigger
 * off: the time a claim row names never changes otherwise.
 */
async function lapseClaimWithItsRow(id: string): Promise<void> {
  const client = await getClient()
  try {
    await client.query('BEGIN')
    await client.query(`SET LOCAL session_replication_role = replica`)
    const { rows } = await client.query<{ decided_at: string }>(
      `UPDATE public.employee_expense_reports SET decided_at = decided_at - interval '3 minutes'
        WHERE id = $1 RETURNING decided_at::text AS decided_at`,
      [id],
    )
    await client.query(
      `UPDATE public.expense_claims
          SET metadata = metadata || jsonb_build_object('employee_expense_report_claimed_at', $2::text)
        WHERE metadata ->> 'employee_expense_report_id' = $1`,
      [id, rows[0].decided_at],
    )
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {})
    throw error
  } finally {
    client.release()
  }
}

/**
 * Mark a claim row paid, as a payout that reached it leaves it. With every
 * trigger and key off: no payout batch exists in these tests.
 */
async function markClaimPaid(claimId: string): Promise<void> {
  const client = await getClient()
  try {
    await client.query('BEGIN')
    await client.query(`SET LOCAL session_replication_role = replica`)
    await client.query(
      `UPDATE public.expense_claims SET status = 'paid', payout_batch_id = gen_random_uuid() WHERE id = $1`,
      [claimId],
    )
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {})
    throw error
  } finally {
    client.release()
  }
}

/** The time of the report's approval claim as the database holds it, to the microsecond. */
async function claimTimeOf(id: string): Promise<string | null> {
  const { rows } = await getPool().query<{ decided_at: string | null }>(
    `SELECT decided_at::text AS decided_at FROM public.employee_expense_reports WHERE id = $1`,
    [id],
  )
  return rows[0]?.decided_at ?? null
}

/** A report whose first approval claim lapsed and was taken over by the owner. */
async function takenOverReport(): Promise<Report> {
  const report = await insertReport()
  await claim(report, seed.member)
  await lapseClaim(report.id)
  const retaken = await claim(report, seed.owner)
  expect(retaken.took_over).toBe(true)
  return report
}

const CLAIM_INSERT = `INSERT INTO public.expense_claims
    (id, company_id, user_id, employee_id, claimant_name, description, expense_date, amount_sek, vat_sek,
     expense_account, liability_account, document_id, metadata)
  VALUES ($1, $2, $3, $4, 'Anna Anställd', 'Tågbiljett', '2026-11-02', 349.50, 0, '5800', '2820', $5, $6::jsonb)`

/**
 * The claim row a registration writes for the report: under the report's
 * approval claim as it stands, unless `claimedAt` names another.
 */
async function claimParams(
  report: Report,
  overrides: { by?: string; employeeId?: string; documentId?: string | null; id?: string; claimedAt?: string | null } = {},
): Promise<unknown[]> {
  const claimedAt = overrides.claimedAt === undefined ? await claimTimeOf(report.id) : overrides.claimedAt
  return [
    overrides.id ?? randomUUID(),
    seed.companyId,
    overrides.by ?? seed.member,
    overrides.employeeId ?? report.employeeId,
    overrides.documentId === undefined ? report.documentId : overrides.documentId,
    JSON.stringify({
      inbox_item_id: null,
      employee_expense_report_id: report.id,
      employee_expense_report_claimed_at: claimedAt,
    }),
  ]
}

/**
 * The expense claim a registration writes for a report it holds, as
 * registerExpenseClaim leaves it: 'linked' with its verifikat on the row,
 * 'by_source' with a posted verifikat whose link was never written, 'none'
 * with the row alone.
 */
async function registerClaimFor(
  report: Report,
  verifikat: 'linked' | 'by_source' | 'none' = 'linked',
  by: string = seed.member,
): Promise<string> {
  const id = randomUUID()
  await getPool().query(CLAIM_INSERT, await claimParams(report, { id, by }))
  if (verifikat === 'none') return id
  const entry = { userId: by, companyId: seed.companyId, fiscalPeriodId: seed.fiscalPeriodId }
  if (verifikat === 'by_source') {
    await insertPostedJournalEntry({ ...entry, sourceType: 'expense_claim', sourceId: id })
    return id
  }
  const entryId = await insertPostedJournalEntry(entry)
  await getPool().query(`UPDATE public.expense_claims SET journal_entry_id = $1 WHERE id = $2`, [entryId, id])
  return id
}

async function claimsNaming(report: Report): Promise<number> {
  const { rows } = await getPool().query<{ n: number }>(
    `SELECT count(*)::int AS n FROM public.expense_claims
      WHERE company_id = $1 AND metadata ->> 'employee_expense_report_id' = $2`,
    [seed.companyId, report.id],
  )
  return rows[0].n
}

interface ClaimState {
  expense_claim_id: string | null
  state: string
  claimed_at: string | null
}

async function claimState(report: Report): Promise<ClaimState> {
  return runAsServiceRole(async (client) => {
    const { rows } = await client.query<{ result: ClaimState }>(
      `SELECT public.employee_expense_report_claim_state($1, $2) AS result`,
      [seed.companyId, report.id],
    )
    return rows[0].result
  })
}

/** With every trigger off: what no door does, for a test's own setup. */
async function withTriggersOff(run: (client: PoolClient) => Promise<void>): Promise<void> {
  const client = await getClient()
  try {
    await client.query('BEGIN')
    await client.query(`SET LOCAL session_replication_role = replica`)
    await run(client)
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {})
    throw error
  } finally {
    client.release()
  }
}

// Every test starts with no report open and none made in the last 24 hours:
// a login has at most twenty open at a time and makes at most sixty in a day,
// and the tests of this file share their logins. With every trigger off,
// since a report that is being approved is withdrawn by no door, and the
// time a report was made never changes.
beforeEach(async () => {
  await withTriggersOff(async (client) => {
    await client.query(
      `UPDATE public.employee_expense_reports
          SET status = 'withdrawn', decided_by = NULL, decided_at = NULL, taken_over_at = NULL
        WHERE status IN ('pending', 'approving')
          AND company_id IN ($1, $2)`,
      [seed.companyId, seed.otherCompanyId],
    )
    await client.query(
      `UPDATE public.employee_expense_reports
          SET created_at = created_at - interval '2 days'
        WHERE created_at > now() - interval '2 days'
          AND company_id IN ($1, $2)`,
      [seed.companyId, seed.otherCompanyId],
    )
  })
})

beforeAll(async () => {
  const { userId: owner, companyId, fiscalPeriodId } = await seedCompany()
  const { userId: otherOwner, companyId: otherCompanyId } = await seedCompany()
  const member = await insertAuthUser()
  const viewer = await insertAuthUser()
  const invoicer = await insertAuthUser()
  await insertCompanyMember({ companyId, userId: member, role: 'member' })
  await insertCompanyMember({ companyId, userId: viewer, role: 'viewer' })
  await insertCompanyMember({ companyId, userId: invoicer, role: 'invoicer' })
  for (const user of [owner, member, viewer, invoicer]) await setActiveCompany(user, companyId)
  await setActiveCompany(otherOwner, otherCompanyId)

  const employeeUser = await insertAuthUser()
  const employeeId = await insertEmployee(companyId, 'Anna', owner)
  const loginId = await insertLogin(companyId, employeeId, employeeUser, owner)
  const memberEmployeeId = await insertEmployee(companyId, 'Mia', owner)
  const memberLoginId = await insertLogin(companyId, memberEmployeeId, member, owner)

  seed = {
    companyId,
    fiscalPeriodId,
    otherCompanyId,
    owner,
    member,
    viewer,
    invoicer,
    otherOwner,
    employeeUser,
    employeeId,
    loginId,
    memberEmployeeId,
    memberLoginId,
  }
})

describe('employee expense reports (pg)', () => {
  it('members read the reports of their own company; the employee and another company read none', async () => {
    const report = await insertReport()
    const count = (user: string) =>
      withUserContext(user, async (client) => {
        const { rows } = await client.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM public.employee_expense_reports WHERE id = $1`,
          [report.id],
        )
        return rows[0].n
      })
    expect(await count(seed.viewer)).toBe(1)
    expect(await count(seed.member)).toBe(1)
    expect(await count(seed.otherOwner)).toBe(0)
    expect(await count(seed.employeeUser)).toBe(0)
  })

  it('no session writes a report or decides one: no INSERT, no UPDATE, no decision function, no claim state', async () => {
    const report = await insertReport()
    const documentId = await insertDocument()
    for (const user of [seed.employeeUser, seed.member, seed.owner]) {
      const messages = await withUserContext(user, async (client) => [
        await expectRefused(
          client,
          `INSERT INTO public.employee_expense_reports
             (company_id, employee_id, login_id, requested_by, expense_date, amount_sek, description, document_id)
           VALUES ($1, $2, $3, $4, '2026-11-02', 100, 'Lunch', $5)`,
          [seed.companyId, seed.employeeId, seed.loginId, seed.employeeUser, documentId],
        ),
        await expectRefused(client, `UPDATE public.employee_expense_reports SET status = 'approved' WHERE id = $1`, [
          report.id,
        ]),
        await expectRefused(client, decideSql('claim'), [seed.companyId, report.id, user]),
        await expectRefused(client, `SELECT public.employee_expense_report_claim_state($1, $2)`, [
          seed.companyId,
          report.id,
        ]),
      ])
      for (const message of messages) expect(message).toMatch(/permission denied/)
    }
    expect((await stateOf(report.id)).status).toBe('pending')
  })

  it('is made waiting, with its receipt, a description, and no amount of nothing', async () => {
    const documentId = await insertDocument()
    const insert = (columns: string, values: string, params: unknown[]) =>
      refusedByPool(
        `INSERT INTO public.employee_expense_reports
           (company_id, employee_id, login_id, requested_by, expense_date, ${columns})
         VALUES ($1, $2, $3, $4, '2026-11-02', ${values})`,
        [seed.companyId, seed.employeeId, seed.loginId, seed.employeeUser, ...params],
      )
    expect(await insert('amount_sek, description', `100, 'Lunch'`, [])).toMatch(/EMPLOYEE_EXPENSE_REPORT_RECEIPT_REQUIRED/)
    expect(await insert('amount_sek, description, document_id', `0, 'Lunch', $5`, [documentId])).toMatch(
      /employee_expense_reports_amount_sek_check/,
    )
    expect(await insert('amount_sek, description, document_id', `100, '', $5`, [documentId])).toMatch(
      /employee_expense_reports_description_check/,
    )
    expect(
      await insert('amount_sek, description, document_id, status, decided_at', `100, 'Lunch', $5, 'approved', now()`, [
        documentId,
      ]),
    ).toMatch(/EMPLOYEE_EXPENSE_REPORT_DECIDED/)
    // A document of another company is no receipt of this one's report.
    const foreign = await insertDocument(seed.otherCompanyId, seed.otherOwner)
    expect(await insert('amount_sek, description, document_id', `100, 'Lunch', $5`, [foreign])).toMatch(
      /employee_expense_reports_document_id_fkey/,
    )
  })

  it('a receipt is the receipt of one report, whoever sends it', async () => {
    const first = await insertReport()
    const again = `INSERT INTO public.employee_expense_reports
           (company_id, employee_id, login_id, requested_by, expense_date, amount_sek, description, document_id)
         VALUES ($1, $2, $3, $4, '2026-11-03', 100, 'Samma kvitto', $5)`
    // The same login is told the file is with the employer already.
    expect(
      await refusedByPool(again, [seed.companyId, seed.employeeId, seed.loginId, seed.employeeUser, first.documentId]),
    ).toMatch(/EMPLOYEE_EXPENSE_REPORT_RECEIPT_ALREADY_SENT/)
    // Another login never shares the document row itself.
    expect(
      await refusedByPool(again, [seed.companyId, seed.memberEmployeeId, seed.memberLoginId, seed.member, first.documentId]),
    ).toMatch(/employee_expense_reports_one_per_document/)
  })

  it('what the employee reported does not change, and the receipt is never swapped', async () => {
    const report = await insertReport()
    const other = await insertDocument()
    const outcome = await runAsServiceRole(async (client) => ({
      amount: await expectRefused(client, `UPDATE public.employee_expense_reports SET amount_sek = 999 WHERE id = $1`, [
        report.id,
      ]),
      date: await expectRefused(
        client,
        `UPDATE public.employee_expense_reports SET expense_date = expense_date + 1 WHERE id = $1`,
        [report.id],
      ),
      description: await expectRefused(
        client,
        `UPDATE public.employee_expense_reports SET description = 'Annat' WHERE id = $1`,
        [report.id],
      ),
      receipt: await expectRefused(client, `UPDATE public.employee_expense_reports SET document_id = $2 WHERE id = $1`, [
        report.id,
        other,
      ]),
      claim: await expectRefused(
        client,
        `UPDATE public.employee_expense_reports SET expense_claim_id = gen_random_uuid() WHERE id = $1`,
        [report.id],
      ),
    }))
    expect(outcome.amount).toMatch(/EMPLOYEE_EXPENSE_REPORT_IMMUTABLE/)
    expect(outcome.date).toMatch(/EMPLOYEE_EXPENSE_REPORT_IMMUTABLE/)
    expect(outcome.description).toMatch(/EMPLOYEE_EXPENSE_REPORT_IMMUTABLE/)
    expect(outcome.receipt).toMatch(/EMPLOYEE_EXPENSE_REPORT_IMMUTABLE/)
    // A claim is named with the approval only.
    expect(outcome.claim).toMatch(/EMPLOYEE_EXPENSE_REPORT_DECIDED|employee_expense_reports_claim_when_approved/)
  })

  describe('what a login can have open', () => {
    const employee = () => [seed.companyId, seed.employeeId, seed.loginId, seed.employeeUser] as const

    it('at most twenty reports at a time, counted where the report is made', async () => {
      const open: Report[] = []
      for (let n = 0; n < 20; n += 1) open.push(await insertReport())
      const refused = await refusedByPool(REPORT_INSERT, [randomUUID(), ...employee(), await insertDocument()])
      expect(refused).toMatch(/EMPLOYEE_EXPENSE_REPORTS_TOO_MANY_OPEN/)

      // One that is decided makes room again.
      await runAsServiceRole((client) => decide(client, { report: open[0].id, actor: seed.owner, action: 'reject' }))
      await getPool().query(REPORT_INSERT, [randomUUID(), ...employee(), await insertDocument()])
    })

    it('another login is counted by itself', async () => {
      for (let n = 0; n < 20; n += 1) await insertReport()
      const other = await insertReportOfAnother()
      expect(await stateOf(other.id)).toMatchObject({ status: 'pending' })
    })

    it('a file is the receipt of one open report of the login: the very same bytes are refused, until that report is decided', async () => {
      const hash = freshHash()
      const first = await insertReport({
        employeeId: seed.employeeId,
        loginId: seed.loginId,
        user: seed.employeeUser,
        documentId: await insertDocument(seed.companyId, seed.employeeUser, hash),
      })
      const again = await insertDocument(seed.companyId, seed.employeeUser, hash)
      expect(await refusedByPool(REPORT_INSERT, [randomUUID(), ...employee(), again])).toMatch(
        /EMPLOYEE_EXPENSE_REPORT_RECEIPT_ALREADY_SENT/,
      )
      await runAsServiceRole((client) => decide(client, { report: first.id, actor: seed.owner, action: 'reject' }))
      await getPool().query(REPORT_INSERT, [randomUUID(), ...employee(), again])
    })

    it('at most sixty reports in 24 hours, whatever became of them: withdrawing makes no room', async () => {
      // Sixty made and withdrawn again within the day: none is open.
      for (let n = 0; n < 60; n += 1) {
        const report = await insertReport()
        await getPool().query(`UPDATE public.employee_expense_reports SET status = 'withdrawn' WHERE id = $1`, [report.id])
      }
      const refused = await refusedByPool(REPORT_INSERT, [randomUUID(), ...employee(), await insertDocument()])
      expect(refused).toMatch(/EMPLOYEE_EXPENSE_REPORTS_TOO_MANY_TODAY/)
      // Another login is counted by itself.
      expect(await stateOf((await insertReportOfAnother()).id)).toMatchObject({ status: 'pending' })
      // A day later there is room again.
      await withTriggersOff(async (client) => {
        await client.query(
          `UPDATE public.employee_expense_reports SET created_at = created_at - interval '25 hours' WHERE login_id = $1`,
          [seed.loginId],
        )
      })
      await getPool().query(REPORT_INSERT, [randomUUID(), ...employee(), await insertDocument()])
    })

    /** A report of the member's own employee login: another login of the same company. */
    function insertReportOfAnother(): Promise<Report> {
      return insertReport({ employeeId: seed.memberEmployeeId, loginId: seed.memberLoginId, user: seed.member })
    }
  })

  describe('the date and the amount are read off the receipt', () => {
    /** A report as the employee's door makes it: what it was for and the receipt, nothing read yet. */
    async function insertUnreadReport(): Promise<Report> {
      const id = randomUUID()
      const documentId = await insertDocument()
      await getPool().query(
        `INSERT INTO public.employee_expense_reports
           (id, company_id, employee_id, login_id, requested_by, description, document_id)
         VALUES ($1, $2, $3, $4, $5, 'Tågbiljett', $6)`,
        [id, seed.companyId, seed.employeeId, seed.loginId, seed.employeeUser, documentId],
      )
      return { id, documentId, employeeId: seed.employeeId }
    }
    const READ = `UPDATE public.employee_expense_reports
         SET amount_sek = 340, expense_date = '2026-11-02', reading = '{"totals":{"total":340}}'::jsonb, read_at = now()
       WHERE id = $1`

    it('a report is made without a date or an amount, and the receipt is read once while it waits', async () => {
      const report = await insertUnreadReport()
      const outcome = await runAsServiceRole(async (client) => ({
        // Figures without the reading's own time are no reading.
        figuresAlone: await expectRefused(client, `UPDATE public.employee_expense_reports SET amount_sek = 340 WHERE id = $1`, [
          report.id,
        ]),
        readingAlone: await expectRefused(
          client,
          `UPDATE public.employee_expense_reports SET reading = '{}'::jsonb WHERE id = $1`,
          [report.id],
        ),
        read: (await client.query(READ, [report.id])).rowCount,
        after: (
          await client.query<{ amount_sek: string; expense_date: string; read: boolean }>(
            `SELECT amount_sek::text, expense_date::text, read_at IS NOT NULL AS read
               FROM public.employee_expense_reports WHERE id = $1`,
            [report.id],
          )
        ).rows[0],
        // Read once: neither the figures nor the reading change after that.
        again: await expectRefused(
          client,
          `UPDATE public.employee_expense_reports
              SET amount_sek = 341, reading = '{"totals":{"total":341}}'::jsonb, read_at = clock_timestamp()
            WHERE id = $1`,
          [report.id],
        ),
        figuresLater: await expectRefused(client, `UPDATE public.employee_expense_reports SET amount_sek = 999 WHERE id = $1`, [
          report.id,
        ]),
      }))
      expect(outcome.figuresAlone).toMatch(/EMPLOYEE_EXPENSE_REPORT_IMMUTABLE/)
      expect(outcome.readingAlone).toMatch(/EMPLOYEE_EXPENSE_REPORT_IMMUTABLE|employee_expense_reports_reading_when_read/)
      expect(outcome.read).toBe(1)
      expect(outcome.after).toEqual({ amount_sek: '340.00', expense_date: '2026-11-02', read: true })
      expect(outcome.again).toMatch(/EMPLOYEE_EXPENSE_REPORT_IMMUTABLE/)
      expect(outcome.figuresLater).toMatch(/EMPLOYEE_EXPENSE_REPORT_IMMUTABLE/)
    })

    it('a report that is being decided is not read any more, and no session reads one', async () => {
      const held = await insertUnreadReport()
      await claim(held)
      const refused = await runAsServiceRole((client) => expectRefused(client, READ, [held.id]))
      expect(refused).toMatch(/EMPLOYEE_EXPENSE_REPORT_IMMUTABLE/)

      const waiting = await insertUnreadReport()
      const bySession = await withUserContext(seed.owner, (client) => expectRefused(client, READ, [waiting.id]))
      expect(bySession).toMatch(/permission denied|EMPLOYEE_EXPENSE_REPORT_IMMUTABLE/)
    })

    /** A report made with the receipt alone: no purpose, no figures. */
    async function insertBareReport(): Promise<Report> {
      const id = randomUUID()
      const documentId = await insertDocument()
      await getPool().query(
        `INSERT INTO public.employee_expense_reports (id, company_id, employee_id, login_id, requested_by, document_id)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [id, seed.companyId, seed.employeeId, seed.loginId, seed.employeeUser, documentId],
      )
      return { id, documentId, employeeId: seed.employeeId }
    }
    const SAY = `UPDATE public.employee_expense_reports SET description = $2 WHERE id = $1`
    const STATE_AMOUNT = `UPDATE public.employee_expense_reports SET stated_amount_sek = $2 WHERE id = $1`

    it('a report is made with the receipt alone, and the employee says what it was for once, while it waits', async () => {
      const report = await insertBareReport()
      const outcome = await runAsServiceRole(async (client) => ({
        said: (await client.query(SAY, [report.id, 'Kundmöte hos Kundbolaget'])).rowCount,
        // Said once: not said again, and not taken back.
        again: await expectRefused(client, SAY, [report.id, 'Något annat']),
        takenBack: await expectRefused(client, SAY, [report.id, null]),
        // The words themselves are still a description: one that says nothing is none.
        empty: await expectRefused(client, SAY, [(await insertBareReport()).id, '']),
        after: (
          await client.query<{ description: string }>(`SELECT description FROM public.employee_expense_reports WHERE id = $1`, [report.id])
        ).rows[0],
      }))
      expect(outcome.said).toBe(1)
      expect(outcome.again).toMatch(/EMPLOYEE_EXPENSE_REPORT_IMMUTABLE/)
      expect(outcome.takenBack).toMatch(/EMPLOYEE_EXPENSE_REPORT_IMMUTABLE/)
      expect(outcome.empty).toMatch(/employee_expense_reports_description_check/)
      expect(outcome.after).toEqual({ description: 'Kundmöte hos Kundbolaget' })
    })

    it('the employee says the amount once when the reading got it wrong, and it never moves the amount that was read', async () => {
      const report = await insertUnreadReport()
      const outcome = await runAsServiceRole(async (client) => {
        await client.query(READ, [report.id])
        return {
          stated: (await client.query(STATE_AMOUNT, [report.id, 495])).rowCount,
          again: await expectRefused(client, STATE_AMOUNT, [report.id, 500]),
          none: await expectRefused(client, STATE_AMOUNT, [(await insertBareReport()).id, 0]),
          // Not together with anything else: the read figures stay the reading's.
          withFigures: await expectRefused(
            client,
            `UPDATE public.employee_expense_reports SET stated_amount_sek = 10, amount_sek = 10 WHERE id = $1`,
            [(await insertBareReport()).id],
          ),
          after: (
            await client.query<{ amount_sek: string; stated_amount_sek: string }>(
              `SELECT amount_sek::text, stated_amount_sek::text FROM public.employee_expense_reports WHERE id = $1`,
              [report.id],
            )
          ).rows[0],
        }
      })
      expect(outcome.stated).toBe(1)
      expect(outcome.again).toMatch(/EMPLOYEE_EXPENSE_REPORT_IMMUTABLE/)
      expect(outcome.none).toMatch(/employee_expense_reports_stated_amount_sek_check/)
      expect(outcome.withFigures).toMatch(/EMPLOYEE_EXPENSE_REPORT_IMMUTABLE/)
      expect(outcome.after).toEqual({ amount_sek: '340.00', stated_amount_sek: '495.00' })
    })

    it('nothing is added to a report the employer has begun to decide, and no session adds anything', async () => {
      const held = await insertBareReport()
      await claim(held)
      const refused = await runAsServiceRole(async (client) => [
        await expectRefused(client, SAY, [held.id, 'Kundmöte']),
        await expectRefused(client, STATE_AMOUNT, [held.id, 495]),
      ])
      for (const message of refused) expect(message).toMatch(/EMPLOYEE_EXPENSE_REPORT_IMMUTABLE/)

      const waiting = await insertBareReport()
      const bySession = await withUserContext(seed.owner, (client) => expectRefused(client, SAY, [waiting.id, 'Kundmöte']))
      expect(bySession).toMatch(/permission denied|EMPLOYEE_EXPENSE_REPORT_IMMUTABLE/)
    })

    it('a report made with the receipt alone is approved all the same: the approver states what it was for on the claim', async () => {
      const report = await insertBareReport()
      await claim(report)
      const claimId = await registerClaimFor(report, 'linked')
      const approved = await runAsServiceRole((client) => decide(client, { report: report.id, actor: seed.member, action: 'approve' }))
      expect(approved).toMatchObject({ status: 'approved', expense_claim_id: claimId, description: null })
    })

    it('a report without an amount is approved all the same: the approver states the figures on the claim', async () => {
      const report = await insertUnreadReport()
      await claim(report)
      const claimId = await registerClaimFor(report, 'linked')
      const approved = await runAsServiceRole((client) => decide(client, { report: report.id, actor: seed.member, action: 'approve' }))
      expect(approved).toMatchObject({ status: 'approved', expense_claim_id: claimId, amount_sek: null })
    })
  })

  it('the employee withdraws only while the report waits', async () => {
    const waiting = await insertReport()
    const claimed = await insertReport()
    await claim(claimed)
    const withdrawn = await runAsServiceRole(async (client) => {
      const first = await client.query(
        `UPDATE public.employee_expense_reports SET status = 'withdrawn' WHERE id = $1 AND status = 'pending'`,
        [waiting.id],
      )
      const second = await client.query(
        `UPDATE public.employee_expense_reports SET status = 'withdrawn' WHERE id = $1 AND status = 'pending'`,
        [claimed.id],
      )
      const forced = await expectRefused(
        client,
        `UPDATE public.employee_expense_reports
            SET status = 'withdrawn', decided_at = NULL, decided_by = NULL WHERE id = $1`,
        [claimed.id],
      )
      return { first: first.rowCount, second: second.rowCount, forced }
    })
    expect(withdrawn.first).toBe(1)
    expect(withdrawn.second).toBe(0)
    expect(withdrawn.forced).toMatch(/EMPLOYEE_EXPENSE_REPORT_DECIDED/)
    expect((await stateOf(waiting.id)).status).toBe('withdrawn')
    expect((await stateOf(claimed.id)).status).toBe('approving')
    // And a withdrawn report is decided by nobody.
    const after = await runAsServiceRole((client) => expectRefused(client, decideSql('claim'), [seed.companyId, waiting.id, seed.member]))
    expect(after).toMatch(/EMPLOYEE_EXPENSE_REPORT_DECIDED/)
  })

  it('is decided by an owner, admin or member of a company that is not archived, never by a viewer, an invoicer or an outsider', async () => {
    const report = await insertReport()
    const refusals = await runAsServiceRole(async (client) => ({
      viewer: await expectRefused(client, decideSql('claim'), [seed.companyId, report.id, seed.viewer]),
      invoicer: await expectRefused(client, decideSql('reject'), [seed.companyId, report.id, seed.invoicer]),
      outsider: await expectRefused(client, decideSql('claim'), [seed.companyId, report.id, seed.otherOwner]),
      employee: await expectRefused(client, decideSql('claim'), [seed.companyId, report.id, seed.employeeUser]),
      otherCompany: await expectRefused(client, decideSql('claim'), [seed.otherCompanyId, report.id, seed.otherOwner]),
      unknownAction: await expectRefused(client, decideSql('undo'), [seed.companyId, report.id, seed.owner]),
    }))
    expect(refusals.viewer).toMatch(/FORBIDDEN/)
    expect(refusals.invoicer).toMatch(/FORBIDDEN/)
    expect(refusals.outsider).toMatch(/FORBIDDEN/)
    expect(refusals.employee).toMatch(/FORBIDDEN/)
    // A report of another company is not found through this one.
    expect(refusals.otherCompany).toMatch(/EMPLOYEE_EXPENSE_REPORT_NOT_FOUND/)
    expect(refusals.unknownAction).toMatch(/VALIDATION_ERROR/)
    expect((await stateOf(report.id)).status).toBe('pending')
  })

  it('nobody decides a report of an archived company', async () => {
    const { userId: owner, companyId } = await seedCompany()
    const employeeUser = await insertAuthUser()
    const employeeId = await insertEmployee(companyId, 'Tom', owner)
    const loginId = await insertLogin(companyId, employeeId, employeeUser, owner)
    const report = await insertReport({ employeeId, loginId, user: employeeUser, companyId })
    await getPool().query(`UPDATE public.companies SET archived_at = now() WHERE id = $1`, [companyId])
    const refused = await runAsServiceRole(async (client) => ({
      claim: await expectRefused(client, decideSql('claim'), [companyId, report.id, owner]),
      reject: await expectRefused(client, decideSql('reject'), [companyId, report.id, owner]),
    }))
    expect(refused.claim).toMatch(/FORBIDDEN/)
    expect(refused.reject).toMatch(/FORBIDDEN/)
  })

  it('the person who reported the expense decides none of it, also when they write in the company', async () => {
    const own = await insertReport({ employeeId: seed.memberEmployeeId, loginId: seed.memberLoginId, user: seed.member })
    const refusals = await runAsServiceRole(async (client) => ({
      claim: await expectRefused(client, decideSql('claim'), [seed.companyId, own.id, seed.member]),
      reject: await expectRefused(client, decideSql('reject'), [seed.companyId, own.id, seed.member]),
    }))
    expect(refusals.claim).toMatch(/EMPLOYEE_EXPENSE_REPORT_OWN/)
    expect(refusals.reject).toMatch(/EMPLOYEE_EXPENSE_REPORT_OWN/)
    // A colleague decides it.
    const rejected = await runAsServiceRole((client) => decide(client, { report: own.id, actor: seed.owner, action: 'reject' }))
    expect(rejected.status).toBe('rejected')
  })

  it('approves once a registered claim names the report, as the person deciding, and only once', async () => {
    const report = await insertReport()
    const claimed = await claim(report)
    expect(claimed).toMatchObject({
      status: 'approving',
      took_over: false,
      amount_sek: 349.5,
      employee_id: seed.employeeId,
      document_id: report.documentId,
      claim_state: 'none',
    })
    // Nothing is registered yet: no approval, and no second claim or reject while this one is held.
    const early = await runAsServiceRole(async (client) => ({
      approve: await expectRefused(client, decideSql('approve'), [seed.companyId, report.id, seed.member]),
      claimAgain: await expectRefused(client, decideSql('claim'), [seed.companyId, report.id, seed.owner]),
      reject: await expectRefused(client, decideSql('reject'), [seed.companyId, report.id, seed.owner]),
    }))
    expect(early.approve).toMatch(/EMPLOYEE_EXPENSE_REPORT_NOT_REGISTERED/)
    expect(early.claimAgain).toMatch(/EMPLOYEE_EXPENSE_REPORT_IN_PROGRESS/)
    expect(early.reject).toMatch(/EMPLOYEE_EXPENSE_REPORT_BEING_APPROVED/)

    const claimId = await registerClaimFor(report)
    const approved = await runAsServiceRole((client) =>
      decide(client, { report: report.id, actor: seed.member, action: 'approve', note: '  Ok  ' }),
    )
    expect(approved).toMatchObject({ status: 'approved', expense_claim_id: claimId, claim_state: 'registered' })
    expect(await stateOf(report.id)).toMatchObject({ status: 'approved', decided_by: seed.member, expense_claim_id: claimId })
    const { rows } = await getPool().query<{ decision_note: string }>(
      `SELECT decision_note FROM public.employee_expense_reports WHERE id = $1`,
      [report.id],
    )
    expect(rows[0].decision_note).toBe('Ok')

    const again = await runAsServiceRole(async (client) => ({
      // A second approval that arrives after the first: answered as approved, and nothing changes.
      approve: await decide(client, { report: report.id, actor: seed.owner, action: 'approve', note: 'Igen' }),
      reject: await expectRefused(client, decideSql('reject'), [seed.companyId, report.id, seed.owner]),
      claim: await expectRefused(client, decideSql('claim'), [seed.companyId, report.id, seed.owner]),
    }))
    expect(again.approve).toMatchObject({ status: 'approved', expense_claim_id: claimId })
    expect(again.reject).toMatch(/EMPLOYEE_EXPENSE_REPORT_DECIDED/)
    expect(again.claim).toMatch(/EMPLOYEE_EXPENSE_REPORT_DECIDED/)
    expect(await stateOf(report.id)).toMatchObject({ status: 'approved', decided_by: seed.member, expense_claim_id: claimId })
    expect(await claimsNaming(report)).toBe(1)
  })

  it("'approve' is answered only for a report being approved or approved: not a waiting, rejected or withdrawn one", async () => {
    const waiting = await insertReport()
    const rejected = await insertReport()
    await runAsServiceRole((client) => decide(client, { report: rejected.id, actor: seed.owner, action: 'reject' }))
    const refused = await runAsServiceRole(async (client) => ({
      waiting: await expectRefused(client, decideSql('approve'), [seed.companyId, waiting.id, seed.member]),
      rejected: await expectRefused(client, decideSql('approve'), [seed.companyId, rejected.id, seed.member]),
    }))
    expect(refused.waiting).toMatch(/EMPLOYEE_EXPENSE_REPORT_DECIDED/)
    expect(refused.rejected).toMatch(/EMPLOYEE_EXPENSE_REPORT_DECIDED/)
    expect((await stateOf(waiting.id)).status).toBe('pending')
    expect((await stateOf(rejected.id)).status).toBe('rejected')
  })

  it('a released claim waits again, and a pending report is rejected once, with its note', async () => {
    const report = await insertReport()
    const claimed = await claim(report)
    const outcome = await runAsServiceRole(async (client) => {
      const notMine = await expectRefused(
        client,
        `SELECT public.decide_employee_expense_report($1, $2, $3, 'release', $4::timestamptz)`,
        [seed.companyId, report.id, seed.owner, claimed.decided_at],
      )
      const wrongClaim = await expectRefused(
        client,
        `SELECT public.decide_employee_expense_report($1, $2, $3, 'release', now())`,
        [seed.companyId, report.id, seed.member],
      )
      const released = await decide(client, {
        report: report.id,
        actor: seed.member,
        action: 'release',
        claimedAt: claimed.decided_at,
      })
      const rejected = await decide(client, { report: report.id, actor: seed.owner, action: 'reject', note: 'Privat inköp' })
      const claimAfter = await expectRefused(client, decideSql('claim'), [seed.companyId, report.id, seed.member])
      return { notMine, wrongClaim, released: released.status, rejected: rejected.status, claimAfter }
    })
    expect(outcome.notMine).toMatch(/EMPLOYEE_EXPENSE_REPORT_IN_PROGRESS/)
    expect(outcome.wrongClaim).toMatch(/EMPLOYEE_EXPENSE_REPORT_IN_PROGRESS/)
    expect(outcome).toMatchObject({ released: 'pending', rejected: 'rejected' })
    expect(outcome.claimAfter).toMatch(/EMPLOYEE_EXPENSE_REPORT_DECIDED/)
    expect(await stateOf(report.id)).toMatchObject({ status: 'rejected', decided_by: seed.owner, expense_claim_id: null })
  })

  describe("a receipt the company's own card paid (20261215213000)", () => {
    const reasonOf = async (id: string) =>
      (
        await getPool().query<{ status: string; decision_reason: string | null; decision_note: string | null; document_id: string | null }>(
          `SELECT status, decision_reason, decision_note, document_id FROM public.employee_expense_reports WHERE id = $1`,
          [id],
        )
      ).rows[0]

    it('is decided once, as a rejection with its reason, and keeps its receipt; a plain rejection has no reason', async () => {
      const card = await insertReport()
      const plain = await insertReport()
      const outcome = await runAsServiceRole(async (client) => {
        const decided = await decide(client, { report: card.id, actor: seed.member, action: 'company_card', note: ' Tack! ' })
        await decide(client, { report: plain.id, actor: seed.member, action: 'reject' })
        return {
          decided,
          again: await expectRefused(client, decideSql('company_card'), [seed.companyId, card.id, seed.owner]),
          afterReject: await expectRefused(client, decideSql('company_card'), [seed.companyId, plain.id, seed.owner]),
          claimAfter: await expectRefused(client, decideSql('claim'), [seed.companyId, card.id, seed.owner]),
        }
      })
      expect(outcome.decided).toMatchObject({ status: 'rejected', decision_reason: 'company_card', expense_claim_id: null })
      for (const refusal of [outcome.again, outcome.afterReject, outcome.claimAfter]) expect(refusal).toMatch(/EMPLOYEE_EXPENSE_REPORT_DECIDED/)
      expect(await reasonOf(card.id)).toEqual({
        status: 'rejected',
        decision_reason: 'company_card',
        decision_note: 'Tack!',
        document_id: card.documentId,
      })
      expect(await reasonOf(plain.id)).toMatchObject({ status: 'rejected', decision_reason: null })
    })

    it('is refused like a reject: for the person who reported it, a viewer, a report being approved, and one without its receipt', async () => {
      const own = await insertReport({ employeeId: seed.memberEmployeeId, loginId: seed.memberLoginId, user: seed.member })
      const held = await insertReport()
      await claim(held)
      const gone = await insertReport()
      await getPool().query(`DELETE FROM public.document_attachments WHERE id = $1`, [gone.documentId])
      const waiting = await insertReport()
      const refused = await runAsServiceRole(async (client) => ({
        own: await expectRefused(client, decideSql('company_card'), [seed.companyId, own.id, seed.member]),
        viewer: await expectRefused(client, decideSql('company_card'), [seed.companyId, waiting.id, seed.viewer]),
        held: await expectRefused(client, decideSql('company_card'), [seed.companyId, held.id, seed.owner]),
        gone: await expectRefused(client, decideSql('company_card'), [seed.companyId, gone.id, seed.member]),
      }))
      expect(refused.own).toMatch(/EMPLOYEE_EXPENSE_REPORT_OWN/)
      expect(refused.viewer).toMatch(/FORBIDDEN/)
      expect(refused.held).toMatch(/EMPLOYEE_EXPENSE_REPORT_BEING_APPROVED/)
      expect(refused.gone).toMatch(/EMPLOYEE_EXPENSE_REPORT_RECEIPT_MISSING/)
      expect(await reasonOf(waiting.id)).toMatchObject({ status: 'pending', decision_reason: null })
    })

    it('is said once an approval that stopped has lapsed, unless a claim is registered from the report', async () => {
      const lapsed = await insertReport()
      await claim(lapsed)
      await lapseClaim(lapsed.id)
      const decided = await runAsServiceRole((client) => decide(client, { report: lapsed.id, actor: seed.owner, action: 'company_card' }))
      expect(decided.status).toBe('rejected')

      const registered = await insertReport()
      await claim(registered)
      await registerClaimFor(registered, 'linked')
      await lapseClaimWithItsRow(registered.id)
      const refusal = await runAsServiceRole((client) =>
        expectRefused(client, decideSql('company_card'), [seed.companyId, registered.id, seed.owner]),
      )
      expect(refusal).toMatch(/EMPLOYEE_EXPENSE_REPORT_CLAIM_REGISTERED/)
    })

    it('the reason never moves: not added to a plain rejection, not taken back, not given to a report that waits', async () => {
      const card = await insertReport()
      const plain = await insertReport()
      const waiting = await insertReport()
      await runAsServiceRole(async (client) => {
        await decide(client, { report: card.id, actor: seed.member, action: 'company_card' })
        await decide(client, { report: plain.id, actor: seed.member, action: 'reject' })
      })
      const set = (value: string) => `UPDATE public.employee_expense_reports SET decision_reason = ${value} WHERE id = $1`
      const refused = await runAsServiceRole(async (client) => ({
        added: await expectRefused(client, set(`'company_card'`), [plain.id]),
        taken: await expectRefused(client, set('NULL'), [card.id]),
        early: await expectRefused(client, set(`'company_card'`), [waiting.id]),
        withWords: await expectRefused(
          client,
          `UPDATE public.employee_expense_reports SET stated_amount_sek = 10, decision_reason = 'company_card' WHERE id = $1`,
          [waiting.id],
        ),
      }))
      expect(refused.added).toMatch(/EMPLOYEE_EXPENSE_REPORT_DECIDED/)
      expect(refused.taken).toMatch(/EMPLOYEE_EXPENSE_REPORT_DECIDED/)
      expect(refused.early).toMatch(/EMPLOYEE_EXPENSE_REPORT_DECIDED/)
      expect(refused.withWords).toMatch(/EMPLOYEE_EXPENSE_REPORT_IMMUTABLE/)
      // Its receipt may still go, as any decided report's: only the reference is cleared.
      await getPool().query(`DELETE FROM public.document_attachments WHERE id = $1`, [card.documentId])
      expect(await reasonOf(card.id)).toMatchObject({ decision_reason: 'company_card', document_id: null })
    })
  })

  it('an invoicer reads no report and decides none', async () => {
    const report = await insertReport()
    const seen = await withUserContext(seed.invoicer, async (client) => {
      const { rows } = await client.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM public.employee_expense_reports WHERE company_id = $1`,
        [seed.companyId],
      )
      return rows[0].n
    })
    expect(seen).toBe(0)
    const refused = await runAsServiceRole(async (client) => ({
      claim: await expectRefused(client, decideSql('claim'), [seed.companyId, report.id, seed.invoicer]),
      approve: await expectRefused(client, decideSql('approve'), [seed.companyId, report.id, seed.invoicer]),
    }))
    expect(refused.claim).toMatch(/FORBIDDEN/)
    expect(refused.approve).toMatch(/FORBIDDEN/)
  })

  it('holds a decision time exactly while it is being approved or decided, a takeover only then, and a claim only when approved', async () => {
    const report = await insertReport()
    const other = await insertReport()
    await claim(other)
    const claimId = await registerClaimFor(other, 'none')
    // Each write is one the guard lets through as a step, so the table's own constraints answer.
    const refused = await runAsServiceRole(async (client) => ({
      rejectedWithoutTime: await expectRefused(
        client,
        `UPDATE public.employee_expense_reports SET status = 'rejected' WHERE id = $1`,
        [report.id],
      ),
      withdrawnWithTime: await expectRefused(
        client,
        `UPDATE public.employee_expense_reports SET status = 'withdrawn', decided_at = now() WHERE id = $1`,
        [report.id],
      ),
      withdrawnTakenOver: await expectRefused(
        client,
        `UPDATE public.employee_expense_reports SET status = 'withdrawn', taken_over_at = now() WHERE id = $1`,
        [report.id],
      ),
      rejectedWithClaim: await expectRefused(
        client,
        `UPDATE public.employee_expense_reports SET status = 'rejected', decided_at = now(), expense_claim_id = $2 WHERE id = $1`,
        [report.id, claimId],
      ),
    }))
    expect(refused.rejectedWithoutTime).toMatch(/employee_expense_reports_decided/)
    expect(refused.withdrawnWithTime).toMatch(/employee_expense_reports_decided/)
    expect(refused.withdrawnTakenOver).toMatch(/employee_expense_reports_taken_over_kept/)
    expect(refused.rejectedWithClaim).toMatch(/employee_expense_reports_claim_when_approved/)
    expect(await stateOf(report.id)).toMatchObject({ status: 'pending', expense_claim_id: null })
  })

  describe('one report, at most one expense claim', () => {
    it("a member's own session registers the claim of a report they hold, once, and nobody else's session does", async () => {
      const report = await insertReport()
      await claim(report, seed.member)
      const params = await claimParams(report)
      // As the registration writes it: on the approver's session, under RLS and the table's triggers.
      const holder = await withUserContext(seed.member, async (client) => {
        await client.query(CLAIM_INSERT, params)
        const second = await expectRefused(client, CLAIM_INSERT, await claimParams(report))
        const { rows } = await client.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM public.expense_claims WHERE metadata ->> 'employee_expense_report_id' = $1`,
          [report.id],
        )
        return { second, n: rows[0].n }
      })
      expect(holder.second).toMatch(/expense_claims_one_per_employee_expense_report/)
      expect(holder.n).toBe(1)

      // A colleague who does not hold the report, registering as themselves.
      const colleague = await withUserContext(seed.owner, async (client) =>
        expectRefused(client, CLAIM_INSERT, await claimParams(report, { by: seed.owner })),
      )
      expect(colleague).toMatch(/EMPLOYEE_EXPENSE_REPORT_CLAIM_LOST/)
      // A viewer writes no claim at all, and the employee is no member: not even one that names the holder.
      for (const user of [seed.viewer, seed.employeeUser]) {
        const refused = await withUserContext(user, async (client) => expectRefused(client, CLAIM_INSERT, await claimParams(report)))
        expect(refused).toMatch(/row-level security/)
      }
      // The sessions above wrote nothing that stays.
      expect(await claimsNaming(report)).toBe(0)
    })

    it('a claim is registered only under the approval claim it names: not an earlier one, a later one or none', async () => {
      const report = await insertReport()
      const first = await claim(report, seed.member)
      // The holder takes the claim again at once (a registration that was refused, corrected and sent again).
      const second = await claim(report, seed.member)
      expect(second).toMatchObject({ status: 'approving', took_over: false, claim_state: 'none' })
      expect(second.decided_at).not.toBe(first.decided_at)
      expect(new Date(second.decided_at).getTime()).toBeGreaterThanOrEqual(new Date(first.decided_at).getTime())
      expect(await stateOf(report.id)).toMatchObject({ status: 'approving', decided_by: seed.member })

      // A colleague still waits for it, and the earlier claim's time releases nothing.
      const waits = await runAsServiceRole(async (client) => ({
        colleague: await expectRefused(client, decideSql('claim'), [seed.companyId, report.id, seed.owner]),
        release: await expectRefused(
          client,
          `SELECT public.decide_employee_expense_report($1, $2, $3, 'release', $4::timestamptz)`,
          [seed.companyId, report.id, seed.member, first.decided_at],
        ),
      }))
      expect(waits.colleague).toMatch(/EMPLOYEE_EXPENSE_REPORT_IN_PROGRESS/)
      expect(waits.release).toMatch(/EMPLOYEE_EXPENSE_REPORT_IN_PROGRESS/)

      // The registration that stalled under the first claim arrives now: refused, though the same person holds the report.
      expect(await refusedByPool(CLAIM_INSERT, await claimParams(report, { claimedAt: first.decided_at }))).toMatch(
        /EMPLOYEE_EXPENSE_REPORT_CLAIM_LOST/,
      )
      expect(await refusedByPool(CLAIM_INSERT, await claimParams(report, { claimedAt: null }))).toMatch(
        /EMPLOYEE_EXPENSE_REPORT_CLAIM_LOST/,
      )
      expect(
        await refusedByPool(CLAIM_INSERT, await claimParams(report, { claimedAt: new Date(Date.now() + 1000).toISOString() })),
      ).toMatch(/EMPLOYEE_EXPENSE_REPORT_CLAIM_LOST/)
      expect(await claimsNaming(report)).toBe(0)
      await getPool().query(CLAIM_INSERT, await claimParams(report, { claimedAt: second.decided_at }))
      expect(await claimsNaming(report)).toBe(1)
    })

    it('a registration that stalled under a claim that lapsed is refused when the same approver has taken the report again', async () => {
      const report = await insertReport()
      await claim(report, seed.member)
      await lapseClaim(report.id)
      const lapsedTime = await claimTimeOf(report.id)
      const retaken = await claim(report, seed.member)
      expect(retaken).toMatchObject({ status: 'approving', took_over: true })
      expect(await refusedByPool(CLAIM_INSERT, await claimParams(report, { claimedAt: lapsedTime }))).toMatch(
        /EMPLOYEE_EXPENSE_REPORT_CLAIM_LOST/,
      )
      await getPool().query(CLAIM_INSERT, await claimParams(report))
      expect(await claimsNaming(report)).toBe(1)
    })

    it('a claim is registered for a report only while its approval is held by the person registering it', async () => {
      const waiting = await insertReport()
      const rejected = await insertReport()
      await runAsServiceRole((client) => decide(client, { report: rejected.id, actor: seed.owner, action: 'reject' }))
      const withdrawn = await insertReport()
      await getPool().query(`UPDATE public.employee_expense_reports SET status = 'withdrawn' WHERE id = $1`, [withdrawn.id])

      // A waiting, rejected or withdrawn report registers nothing.
      for (const report of [waiting, rejected, withdrawn]) {
        expect(await refusedByPool(CLAIM_INSERT, await claimParams(report))).toMatch(/EMPLOYEE_EXPENSE_REPORT_CLAIM_LOST/)
        expect(await claimsNaming(report)).toBe(0)
      }

      const held = await insertReport()
      await claim(held, seed.member)
      const otherDocument = await insertDocument()
      // Someone else's approval, another employee, another receipt or none: not this report's claim.
      expect(await refusedByPool(CLAIM_INSERT, await claimParams(held, { by: seed.owner }))).toMatch(
        /EMPLOYEE_EXPENSE_REPORT_CLAIM_LOST/,
      )
      expect(await refusedByPool(CLAIM_INSERT, await claimParams(held, { employeeId: seed.memberEmployeeId }))).toMatch(
        /EMPLOYEE_EXPENSE_REPORT_CLAIM_LOST/,
      )
      expect(await refusedByPool(CLAIM_INSERT, await claimParams(held, { documentId: otherDocument }))).toMatch(
        /EMPLOYEE_EXPENSE_REPORT_CLAIM_LOST/,
      )
      expect(await refusedByPool(CLAIM_INSERT, await claimParams(held, { documentId: null }))).toMatch(
        /EMPLOYEE_EXPENSE_REPORT_CLAIM_LOST/,
      )
      expect(await claimsNaming(held)).toBe(0)

      // The holder registers it, once: a second registration is refused before anything is posted.
      await getPool().query(CLAIM_INSERT, await claimParams(held))
      expect(await refusedByPool(CLAIM_INSERT, await claimParams(held))).toMatch(/expense_claims_one_per_employee_expense_report/)
      expect(await claimsNaming(held)).toBe(1)
    })

    it('a registration that arrives after its claim lapsed, or after a colleague took the report over, is refused', async () => {
      const lapsed = await insertReport()
      await claim(lapsed, seed.member)
      await lapseClaim(lapsed.id)
      expect(await refusedByPool(CLAIM_INSERT, await claimParams(lapsed))).toMatch(/EMPLOYEE_EXPENSE_REPORT_CLAIM_LOST/)

      const takenOver = await takenOverReport()
      // The first approver's stalled registration: the report is the owner's now.
      expect(await refusedByPool(CLAIM_INSERT, await claimParams(takenOver, { by: seed.member }))).toMatch(
        /EMPLOYEE_EXPENSE_REPORT_CLAIM_LOST/,
      )
      await getPool().query(CLAIM_INSERT, await claimParams(takenOver, { by: seed.owner }))
      expect(await claimsNaming(takenOver)).toBe(1)
    })

    it('a claim that names no report is registered as before, and the name on one that does never changes', async () => {
      const report = await insertReport()
      await claim(report)
      const named = await registerClaimFor(report, 'none')
      const plain = randomUUID()
      await getPool().query(
        `INSERT INTO public.expense_claims
           (id, company_id, user_id, claimant_name, description, expense_date, amount_sek, expense_account, metadata)
         VALUES ($1, $2, $3, 'Ägare', 'Lunch', '2026-11-02', 100, '5800', '{"inbox_item_id": null}'::jsonb)`,
        [plain, seed.companyId, seed.owner],
      )
      const other = await insertReport()
      expect(
        await refusedByPool(
          `UPDATE public.expense_claims SET metadata = metadata || jsonb_build_object('employee_expense_report_id', $2::text) WHERE id = $1`,
          [named, other.id],
        ),
      ).toMatch(/EMPLOYEE_EXPENSE_REPORT_IMMUTABLE/)
      expect(
        await refusedByPool(`UPDATE public.expense_claims SET metadata = metadata - 'employee_expense_report_id' WHERE id = $1`, [
          named,
        ]),
      ).toMatch(/EMPLOYEE_EXPENSE_REPORT_IMMUTABLE/)
      // Nor is a claim registered some other way given a report afterwards.
      expect(
        await refusedByPool(
          `UPDATE public.expense_claims SET metadata = metadata || jsonb_build_object('employee_expense_report_id', $2::text) WHERE id = $1`,
          [plain, other.id],
        ),
      ).toMatch(/EMPLOYEE_EXPENSE_REPORT_IMMUTABLE/)
      // Nor does the approval claim a row names change.
      expect(
        await refusedByPool(
          `UPDATE public.expense_claims SET metadata = metadata || jsonb_build_object('employee_expense_report_claimed_at', now()::text) WHERE id = $1`,
          [named],
        ),
      ).toMatch(/EMPLOYEE_EXPENSE_REPORT_IMMUTABLE/)
      // Everything else on the row still changes.
      await getPool().query(`UPDATE public.expense_claims SET description = 'Lunch med kund' WHERE id IN ($1, $2)`, [named, plain])
    })

    it('says where the registration of a report stands: none, incomplete or registered', async () => {
      const none = await insertReport()
      expect(await claimState(none)).toEqual({ expense_claim_id: null, state: 'none', claimed_at: null })

      const rowOnly = await insertReport()
      const rowOnlyHeld = await claim(rowOnly)
      const rowOnlyClaim = await registerClaimFor(rowOnly, 'none')
      const rowOnlyState = await claimState(rowOnly)
      expect(rowOnlyState).toMatchObject({ expense_claim_id: rowOnlyClaim, state: 'incomplete' })
      // With the approval claim the row was registered under.
      expect(new Date(rowOnlyState.claimed_at as string).getTime()).toBe(new Date(rowOnlyHeld.decided_at).getTime())

      const linked = await insertReport()
      await claim(linked)
      const linkedClaim = await registerClaimFor(linked, 'linked')
      expect(await claimState(linked)).toMatchObject({ expense_claim_id: linkedClaim, state: 'registered' })

      // The verifikat was posted and the link on the claim row never written: registered all the same.
      const bySource = await insertReport()
      await claim(bySource)
      const bySourceClaim = await registerClaimFor(bySource, 'by_source')
      expect(await claimState(bySource)).toMatchObject({ expense_claim_id: bySourceClaim, state: 'registered' })

      // A verifikat that was started and never posted registers nothing.
      const drafted = await insertReport()
      await claim(drafted)
      const draftedClaim = await registerClaimFor(drafted, 'none')
      await insertDraftJournalEntry({
        userId: seed.member,
        companyId: seed.companyId,
        fiscalPeriodId: seed.fiscalPeriodId,
        sourceType: 'expense_claim',
        sourceId: draftedClaim,
      })
      expect(await claimState(drafted)).toMatchObject({ expense_claim_id: draftedClaim, state: 'incomplete' })
    })

    it('an approval that registered the claim and lost its answer is never released, and is finished by whoever asks next', async () => {
      const report = await insertReport()
      const claimed = await claim(report, seed.member)
      const claimId = await registerClaimFor(report, 'linked')
      const outcome = await runAsServiceRole(async (client) => {
        const release = await expectRefused(
          client,
          `SELECT public.decide_employee_expense_report($1, $2, $3, 'release', $4::timestamptz)`,
          [seed.companyId, report.id, seed.member, claimed.decided_at],
        )
        // A colleague, without waiting for the claim to lapse and without one of their own.
        const finished = await decide(client, { report: report.id, actor: seed.owner, action: 'approve' })
        return { release, finished }
      })
      expect(outcome.release).toMatch(/EMPLOYEE_EXPENSE_REPORT_CLAIM_REGISTERED/)
      expect(outcome.finished).toMatchObject({ status: 'approved', expense_claim_id: claimId })
      // In the name of the person whose registration it is: the member's.
      expect(await stateOf(report.id)).toMatchObject({ status: 'approved', decided_by: seed.member, expense_claim_id: claimId })
      expect(await claimsNaming(report)).toBe(1)
    })

    it('a claim row without a verifikat holds the report while its approval claim lasts: not approved, released, rejected or claimed again', async () => {
      const report = await insertReport()
      const claimed = await claim(report, seed.member)
      const orphan = await registerClaimFor(report, 'none')
      const held = await runAsServiceRole(async (client) => ({
        approve: await expectRefused(client, decideSql('approve'), [seed.companyId, report.id, seed.member]),
        release: await expectRefused(
          client,
          `SELECT public.decide_employee_expense_report($1, $2, $3, 'release', $4::timestamptz)`,
          [seed.companyId, report.id, seed.member, claimed.decided_at],
        ),
        // The holder's own claim is not taken again while the row is being written.
        claimAgain: await expectRefused(client, decideSql('claim'), [seed.companyId, report.id, seed.member]),
        reject: await expectRefused(client, decideSql('reject'), [seed.companyId, report.id, seed.owner]),
      }))
      expect(held.approve).toMatch(/EMPLOYEE_EXPENSE_REPORT_NOT_REGISTERED/)
      expect(held.release).toMatch(/EMPLOYEE_EXPENSE_REPORT_IN_PROGRESS/)
      expect(held.claimAgain).toMatch(/EMPLOYEE_EXPENSE_REPORT_IN_PROGRESS/)
      expect(held.reject).toMatch(/EMPLOYEE_EXPENSE_REPORT_BEING_APPROVED/)
      expect((await stateOf(report.id)).status).toBe('approving')
      // The row is whoever wrote it's to finish or remove: nothing took it away.
      expect(await claimsNaming(report)).toBe(1)

      // Once that row is removed the report is released, and registers anew.
      await getPool().query(`DELETE FROM public.expense_claims WHERE id = $1`, [orphan])
      const released = await runAsServiceRole((client) =>
        decide(client, { report: report.id, actor: seed.member, action: 'release', claimedAt: claimed.decided_at }),
      )
      expect(released).toMatchObject({ status: 'pending', claim_state: 'none' })
    })

    describe('a claim row left without a posted verifikat by an approval claim that lapsed', () => {
      /** A report whose approval wrote the claim row and stopped, two minutes and more ago. */
      async function stoppedHalfway(): Promise<{ report: Report; orphan: string; lapsedTime: string }> {
        const report = await insertReport()
        await claim(report, seed.member)
        const orphan = await registerClaimFor(report, 'none')
        await lapseClaimWithItsRow(report.id)
        return { report, orphan, lapsedTime: (await claimTimeOf(report.id)) as string }
      }

      it('is removed by the claim that takes the report over, which registers anew and approves', async () => {
        const { report, orphan } = await stoppedHalfway()
        expect(await claimState(report)).toMatchObject({ expense_claim_id: orphan, state: 'incomplete' })
        const retaken = await claim(report, seed.owner)
        expect(retaken).toMatchObject({ status: 'approving', took_over: true, claim_state: 'none' })
        expect(await claimsNaming(report)).toBe(0)

        const claimId = await registerClaimFor(report, 'linked', seed.owner)
        const approved = await runAsServiceRole((client) => decide(client, { report: report.id, actor: seed.owner, action: 'approve' }))
        expect(approved).toMatchObject({ status: 'approved', expense_claim_id: claimId })
        expect(claimId).not.toBe(orphan)
      })

      it('is removed by the approver who left it, taking the report again', async () => {
        const { report } = await stoppedHalfway()
        const retaken = await claim(report, seed.member)
        expect(retaken).toMatchObject({ status: 'approving', took_over: true, claim_state: 'none' })
        expect(await claimsNaming(report)).toBe(0)
      })

      it('is removed by a reject, which rejects the report', async () => {
        const { report } = await stoppedHalfway()
        const rejected = await runAsServiceRole((client) =>
          decide(client, { report: report.id, actor: seed.owner, action: 'reject', note: 'Privat inköp' }),
        )
        expect(rejected).toMatchObject({ status: 'rejected', claim_state: 'none' })
        expect(await claimsNaming(report)).toBe(0)
        expect(await stateOf(report.id)).toMatchObject({ status: 'rejected', decided_by: seed.owner, expense_claim_id: null })
      })

      it('is removed by the release of that very claim, and the report waits again', async () => {
        const { report, lapsedTime } = await stoppedHalfway()
        const released = await runAsServiceRole((client) =>
          decide(client, { report: report.id, actor: seed.member, action: 'release', claimedAt: lapsedTime }),
        )
        expect(released).toMatchObject({ status: 'pending', claim_state: 'none' })
        expect(await claimsNaming(report)).toBe(0)
      })

      it('stays when the step that would remove it is refused, and is never removed by an approve', async () => {
        const { report, orphan, lapsedTime } = await stoppedHalfway()
        const refused = await runAsServiceRole(async (client) => ({
          // Not the holder's release: refused, and with it the removal.
          release: await expectRefused(
            client,
            `SELECT public.decide_employee_expense_report($1, $2, $3, 'release', $4::timestamptz)`,
            [seed.companyId, report.id, seed.owner, lapsedTime],
          ),
          approve: await expectRefused(client, decideSql('approve'), [seed.companyId, report.id, seed.owner]),
          viewer: await expectRefused(client, decideSql('reject'), [seed.companyId, report.id, seed.viewer]),
        }))
        expect(refused.release).toMatch(/EMPLOYEE_EXPENSE_REPORT_IN_PROGRESS/)
        expect(refused.approve).toMatch(/EMPLOYEE_EXPENSE_REPORT_NOT_REGISTERED/)
        expect(refused.viewer).toMatch(/FORBIDDEN/)
        expect(await claimState(report)).toMatchObject({ expense_claim_id: orphan, state: 'incomplete' })
      })

      it('a claim with its posted verifikat is never removed, however old', async () => {
        const report = await insertReport()
        await claim(report, seed.member)
        const claimId = await registerClaimFor(report, 'by_source')
        await lapseClaimWithItsRow(report.id)
        const outcome = await runAsServiceRole(async (client) => ({
          reject: await expectRefused(client, decideSql('reject'), [seed.companyId, report.id, seed.owner]),
          retaken: await decide(client, { report: report.id, actor: seed.owner, action: 'claim' }),
        }))
        expect(outcome.reject).toMatch(/EMPLOYEE_EXPENSE_REPORT_CLAIM_REGISTERED/)
        expect(outcome.retaken).toMatchObject({ took_over: true, claim_state: 'registered' })
        expect(await claimState(report)).toMatchObject({ expense_claim_id: claimId, state: 'registered' })
      })

      it('a row that was paid out before its verifikat was posted is never removed: the report is approved with it', async () => {
        const { report, orphan } = await stoppedHalfway()
        await markClaimPaid(orphan)
        expect(await claimState(report)).toMatchObject({ expense_claim_id: orphan, state: 'used' })
        const outcome = await runAsServiceRole(async (client) => ({
          reject: await expectRefused(client, decideSql('reject'), [seed.companyId, report.id, seed.owner]),
          retaken: await decide(client, { report: report.id, actor: seed.owner, action: 'claim' }),
          approved: await decide(client, { report: report.id, actor: seed.owner, action: 'approve' }),
        }))
        expect(outcome.reject).toMatch(/EMPLOYEE_EXPENSE_REPORT_CLAIM_REGISTERED/)
        expect(outcome.retaken).toMatchObject({ took_over: true, claim_state: 'used' })
        // Approved in the name of the person whose registration it is.
        expect(outcome.approved).toMatchObject({ status: 'approved', expense_claim_id: orphan, decided_by: seed.member })
        expect(await claimsNaming(report)).toBe(1)
      })
    })

    it('names the person whose registration stands as the approver, also when another request finishes the approval', async () => {
      const report = await insertReport()
      await claim(report, seed.member)
      const claimId = await registerClaimFor(report, 'linked', seed.member)
      const finished = await runAsServiceRole((client) => decide(client, { report: report.id, actor: seed.owner, action: 'approve' }))
      // This call made the approval; the member is its approver.
      expect(finished).toMatchObject({ status: 'approved', expense_claim_id: claimId, decided_by: seed.member, approved_now: true })
      const again = await runAsServiceRole((client) => decide(client, { report: report.id, actor: seed.owner, action: 'approve' }))
      expect(again).toMatchObject({ status: 'approved', decided_by: seed.member, approved_now: false })
    })

    it('an approved report names the claim registered from it, and no other', async () => {
      const report = await insertReport()
      await claim(report)
      await registerClaimFor(report, 'linked')
      const elsewhere = await insertReport()
      await claim(elsewhere)
      const otherClaim = await registerClaimFor(elsewhere, 'linked')
      const refused = await runAsServiceRole(async (client) => ({
        // Written past the decision function: the guard still asks for this report's own claim.
        foreign: await expectRefused(
          client,
          `UPDATE public.employee_expense_reports SET status = 'approved', expense_claim_id = $2 WHERE id = $1`,
          [report.id, otherClaim],
        ),
        none: await expectRefused(client, `UPDATE public.employee_expense_reports SET status = 'approved' WHERE id = $1`, [
          report.id,
        ]),
      }))
      expect(refused.foreign).toMatch(/EMPLOYEE_EXPENSE_REPORT_NOT_REGISTERED/)
      expect(refused.none).toMatch(/EMPLOYEE_EXPENSE_REPORT_NOT_REGISTERED/)
      expect((await stateOf(report.id)).status).toBe('approving')
    })
  })

  describe('a claim that took over a lapsed one', () => {
    it('says so, is never released, and carries what a new approval needs', async () => {
      const report = await takenOverReport()
      const outcome = await runAsServiceRole(async (client) => {
        const { rows } = await client.query<{ decided_at: string }>(
          `SELECT decided_at::text AS decided_at FROM public.employee_expense_reports WHERE id = $1`,
          [report.id],
        )
        return expectRefused(
          client,
          `SELECT public.decide_employee_expense_report($1, $2, $3, 'release', $4::timestamptz)`,
          [seed.companyId, report.id, seed.owner, rows[0].decided_at],
        )
      })
      expect(outcome).toMatch(/EMPLOYEE_EXPENSE_REPORT_IN_PROGRESS/)
      expect(await stateOf(report.id)).toMatchObject({ status: 'approving', decided_by: seed.owner })
    })

    it('finds the claim the lapsed approval registered, and approves with it', async () => {
      const report = await insertReport()
      await claim(report, seed.member)
      const claimId = await registerClaimFor(report, 'linked')
      await lapseClaim(report.id)
      const retaken = await claim(report, seed.owner)
      expect(retaken).toMatchObject({ took_over: true, claim_state: 'registered' })
      const approved = await runAsServiceRole((client) => decide(client, { report: report.id, actor: seed.owner, action: 'approve' }))
      expect(approved).toMatchObject({ status: 'approved', expense_claim_id: claimId })
      expect(await claimsNaming(report)).toBe(1)
    })

    it('is rejected once its own claim has lapsed too, unless a registered claim names the report', async () => {
      const report = await takenOverReport()
      const live = await runAsServiceRole((client) => expectRefused(client, decideSql('reject'), [seed.companyId, report.id, seed.member]))
      expect(live).toMatch(/EMPLOYEE_EXPENSE_REPORT_BEING_APPROVED/)
      await lapseClaim(report.id)
      const rejected = await runAsServiceRole((client) => decide(client, { report: report.id, actor: seed.member, action: 'reject' }))
      expect(rejected.status).toBe('rejected')
      expect(await claimsNaming(report)).toBe(0)

      const registered = await takenOverReport()
      await registerClaimFor(registered, 'linked', seed.owner)
      await lapseClaim(registered.id)
      const kept = await runAsServiceRole((client) => expectRefused(client, decideSql('reject'), [seed.companyId, registered.id, seed.member]))
      expect(kept).toMatch(/EMPLOYEE_EXPENSE_REPORT_CLAIM_REGISTERED/)

      // The takeover's own registration stopped half-way: its row goes with the reject.
      const halfway = await takenOverReport()
      await registerClaimFor(halfway, 'none', seed.owner)
      await lapseClaimWithItsRow(halfway.id)
      const gone = await runAsServiceRole((client) => decide(client, { report: halfway.id, actor: seed.member, action: 'reject' }))
      expect(gone.status).toBe('rejected')
      expect(await claimsNaming(halfway)).toBe(0)
    })

    it('a report that was never taken over is rejected too, once its approval claim has lapsed', async () => {
      const report = await insertReport()
      await claim(report, seed.member)
      const live = await runAsServiceRole((client) => expectRefused(client, decideSql('reject'), [seed.companyId, report.id, seed.owner]))
      expect(live).toMatch(/EMPLOYEE_EXPENSE_REPORT_BEING_APPROVED/)
      expect((await stateOf(report.id)).status).toBe('approving')
      await lapseClaim(report.id)
      const rejected = await runAsServiceRole((client) =>
        decide(client, { report: report.id, actor: seed.owner, action: 'reject', note: 'Saknar kvitto' }),
      )
      expect(rejected.status).toBe('rejected')
      expect(await stateOf(report.id)).toMatchObject({ status: 'rejected', decided_by: seed.owner })
    })
  })

  describe('a receipt that is booked already', () => {
    async function linkReceipt(report: Report, entryId: string): Promise<void> {
      await getPool().query(`UPDATE public.document_attachments SET journal_entry_id = $1 WHERE id = $2`, [
        entryId,
        report.documentId,
      ])
    }
    const entry = () => ({ userId: seed.owner, companyId: seed.companyId, fiscalPeriodId: seed.fiscalPeriodId })

    it('is not approved: the report is not even claimed, and can be rejected', async () => {
      const report = await insertReport()
      await linkReceipt(report, await insertPostedJournalEntry(entry()))
      const outcome = await runAsServiceRole(async (client) => ({
        claim: await expectRefused(client, decideSql('claim'), [seed.companyId, report.id, seed.member]),
      }))
      expect(outcome.claim).toMatch(/EMPLOYEE_EXPENSE_REPORT_RECEIPT_BOOKED/)
      expect(await stateOf(report.id)).toMatchObject({ status: 'pending', decided_by: null })
      const rejected = await runAsServiceRole((client) => decide(client, { report: report.id, actor: seed.member, action: 'reject' }))
      expect(rejected.status).toBe('rejected')
    })

    it('nor when the very same bytes are booked already as another document: the same file sent in again', async () => {
      const hash = freshHash()
      // The first time the file was sent in, it was approved and booked.
      const booked = await insertDocument(seed.companyId, seed.employeeUser, hash)
      await getPool().query(`UPDATE public.document_attachments SET journal_entry_id = $1 WHERE id = $2`, [
        await insertPostedJournalEntry(entry()),
        booked,
      ])
      const report = await insertReport({
        employeeId: seed.employeeId,
        loginId: seed.loginId,
        user: seed.employeeUser,
        documentId: await insertDocument(seed.companyId, seed.employeeUser, hash),
      })
      const refused = await runAsServiceRole((client) =>
        expectRefused(client, decideSql('claim'), [seed.companyId, report.id, seed.member]),
      )
      expect(refused).toMatch(/EMPLOYEE_EXPENSE_REPORT_RECEIPT_BOOKED/)
    })

    it('is not taken over either when the booking came while an approval held the report', async () => {
      const report = await insertReport()
      await claim(report, seed.member)
      await linkReceipt(report, await insertPostedJournalEntry(entry()))
      await lapseClaim(report.id)
      const refused = await runAsServiceRole((client) => expectRefused(client, decideSql('claim'), [seed.companyId, report.id, seed.owner]))
      expect(refused).toMatch(/EMPLOYEE_EXPENSE_REPORT_RECEIPT_BOOKED/)
      // Rejecting it is still open.
      const rejected = await runAsServiceRole((client) => decide(client, { report: report.id, actor: seed.owner, action: 'reject' }))
      expect(rejected.status).toBe('rejected')
    })

    it('a verifikat that is not posted is no booking', async () => {
      const report = await insertReport()
      await linkReceipt(report, await insertDraftJournalEntry(entry()))
      expect(await claim(report, seed.member)).toMatchObject({ status: 'approving' })
    })

    it("the verifikat of the report's own claim is no other booking: the approval is taken again and finished", async () => {
      for (const verifikat of ['linked', 'by_source'] as const) {
        const report = await insertReport()
        await claim(report, seed.member)
        const claimId = await registerClaimFor(report, verifikat)
        const { rows } = await getPool().query<{ id: string }>(
          `SELECT je.id FROM public.journal_entries je
             JOIN public.expense_claims c ON c.id = $1
            WHERE je.id = c.journal_entry_id OR (je.source_type = 'expense_claim' AND je.source_id = c.id)`,
          [claimId],
        )
        // As the registration leaves the receipt: the underlag of the claim's verifikat.
        await linkReceipt(report, rows[0].id)
        const again = await claim(report, seed.member)
        expect(again).toMatchObject({ status: 'approving', claim_state: 'registered' })
        const approved = await runAsServiceRole((client) => decide(client, { report: report.id, actor: seed.member, action: 'approve' }))
        expect(approved).toMatchObject({ status: 'approved', expense_claim_id: claimId })
      }
    })
  })

  describe('the references a report holds', () => {
    it('keeps the report when its claim is removed by a member: only the reference is cleared', async () => {
      const report = await insertReport()
      await claim(report)
      const claimId = await registerClaimFor(report, 'linked')
      await runAsServiceRole((client) => decide(client, { report: report.id, actor: seed.member, action: 'approve' }))
      // A member removes the claim on their own session, as the expense page
      // does. The report is read on that same session: it ends rolled back.
      const after = await withUserContext(seed.owner, async (client) => {
        const { rowCount } = await client.query(`DELETE FROM public.expense_claims WHERE id = $1`, [claimId])
        const { rows } = await client.query<{ status: string; expense_claim_id: string | null }>(
          `SELECT status, expense_claim_id FROM public.employee_expense_reports WHERE id = $1`,
          [report.id],
        )
        return { removed: rowCount, report: rows[0] }
      })
      expect(after.removed).toBe(1)
      expect(after.report).toEqual({ status: 'approved', expense_claim_id: null })
    })

    it('a waiting report whose receipt is gone is not approved, and can be rejected', async () => {
      const report = await insertReport()
      await getPool().query(`DELETE FROM public.document_attachments WHERE id = $1`, [report.documentId])
      expect(await stateOf(report.id)).toMatchObject({ status: 'pending', document_id: null })
      const outcome = await runAsServiceRole(async (client) => ({
        claim: await expectRefused(client, decideSql('claim'), [seed.companyId, report.id, seed.member]),
        rejected: (await decide(client, { report: report.id, actor: seed.member, action: 'reject' })).status,
      }))
      expect(outcome.claim).toMatch(/EMPLOYEE_EXPENSE_REPORT_RECEIPT_MISSING/)
      expect(outcome.rejected).toBe('rejected')
    })
  })
})
