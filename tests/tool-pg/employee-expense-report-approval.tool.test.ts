/**
 * Approving an expense an employee reported with its receipt
 * (decideEmployeeExpenseReport, lib/expenses/employee-expense-reports.ts),
 * over a real PostgREST and Postgres: the real registration
 * (createExpenseClaim, registerExpenseClaim) writes the claim row, posts its
 * verifikat through the engine and attaches the receipt.
 *
 * The claim row names the report and the approval claim it is registered
 * under in its metadata, and the database takes it only while that very
 * claim is the report's (expense_claims_employee_report_claim_held) and no
 * other claim names the report (expense_claims_one_per_employee_expense_report).
 * That a jsonb key written by supabase-js reaches a trigger and an
 * expression index as the text they compare, and what the registration does
 * with the refusal, are PostgREST's and the real code's answers; a mock
 * cannot vouch for them.
 *
 * The member client is the harness's service-role client: this image cannot
 * carry a person's session over PostgREST (./service-rpc.ts). The claim row
 * written on a member's own session, under RLS, is in the pg-real suite
 * (tests/pg/employee-expense-reports.pg.test.ts), as is the decision
 * protocol itself.
 */
import { randomUUID } from 'node:crypto'
import { beforeAll, describe, expect, it } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { decideEmployeeExpenseReport, type EmployeeExpenseDecision } from '@/lib/expenses/employee-expense-reports'
import { createLogger } from '@/lib/logger'
import type { OperationContext } from '@/lib/operations/types'
import { whenInitialized } from '@/lib/initialized'
import { insertPostedJournalEntry, seedCompany } from '@/tests/pg/fixtures'
import { getPool } from '@/tests/pg/setup'
import { createToolPgClient } from './client'
import { serviceRpcOnPg } from './service-rpc'

/** The two server-only functions the approval calls, each run on the pg harness's service role. */
function decisionService(): SupabaseClient {
  const decide = serviceRpcOnPg('decide_employee_expense_report')
  const state = serviceRpcOnPg('employee_expense_report_claim_state')
  return {
    rpc: (name: string, args: Record<string, unknown>) =>
      (name === 'employee_expense_report_claim_state' ? state : decide).rpc(name, args),
  } as unknown as SupabaseClient
}

describe('approving an employee expense report over a real PostgREST', () => {
  const service = decisionService()
  let companyId: string
  let ownerId: string
  let fiscalPeriodId: string
  let employeeId: string
  let employeeUser: string
  let loginId: string

  beforeAll(async () => {
    const seed = await seedCompany()
    companyId = seed.companyId
    ownerId = seed.userId
    fiscalPeriodId = seed.fiscalPeriodId
    const pool = getPool()
    // Books locked through March, and a receipts series of the company's own.
    await pool.query(
      `INSERT INTO public.company_settings (user_id, company_id, company_name, accounting_method, receipt_voucher_series)
       VALUES ($1, $2, 'Utlägg AB', 'accrual', 'K')`,
      [ownerId, companyId],
    )
    await pool.query(`UPDATE public.company_settings SET bookkeeping_locked_through = '2026-03-31' WHERE company_id = $1`, [
      companyId,
    ])
    // The accounts an employee's travel expense posts to are in the chart.
    await pool.query(
      `INSERT INTO public.chart_of_accounts
         (user_id, company_id, account_number, account_name, account_class, account_type, normal_balance)
       VALUES ($1, $2, '5800', 'Resekostnader', 5, 'expense', 'debit'),
              ($1, $2, '2820', 'Kortfristiga skulder till anställda', 2, 'liability', 'credit')`,
      [ownerId, companyId],
    )
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO auth.users (id, email, instance_id)
       VALUES ($1, $2, '00000000-0000-0000-0000-000000000000'::uuid) RETURNING id`,
      [randomUUID(), `employee-${randomUUID()}@test.invalid`],
    )
    employeeUser = rows[0].id
    employeeId = randomUUID()
    loginId = randomUUID()
    await pool.query(
      `INSERT INTO public.employees
         (id, company_id, user_id, first_name, last_name, personnummer, personnummer_last4, employment_start,
          salary_type, hourly_rate, email)
       VALUES ($1, $2, $3, 'Anna', 'Anställd', $4, '0000', '2026-01-01', 'hourly', 180, $5)`,
      [employeeId, companyId, ownerId, `enc-payload-${employeeId}`, `anna-${employeeId}@test.invalid`],
    )
    await pool.query(
      `INSERT INTO public.employee_logins (id, company_id, employee_id, email, user_id, invited_by, accepted_at)
       VALUES ($1, $2, $3, $4, $5, $6, now())`,
      [loginId, companyId, employeeId, `login-${loginId}@test.invalid`, employeeUser, ownerId],
    )
    // The engine announces every draft and commit: load the handlers once, up
    // front, so the first posting is not timed with the module load.
    await whenInitialized()
  }, 180_000)

  /** An expense the employee reported, with its receipt in the archive as the employee's door stores it. */
  async function report(): Promise<{ id: string; documentId: string }> {
    const id = randomUUID()
    const documentId = randomUUID()
    await getPool().query(
      `INSERT INTO public.document_attachments
         (id, user_id, uploaded_by, company_id, file_name, mime_type, file_size_bytes, storage_path, sha256_hash,
          upload_source, doc_type)
       VALUES ($1, $2, $2, $3, 'kvitto.pdf', 'application/pdf', 1024, $4, $5, 'file_upload', 'receipt')`,
      [
        documentId,
        employeeUser,
        companyId,
        `documents/${companyId}/${employeeUser}/${documentId}_kvitto.pdf`,
        randomUUID().replace(/-/g, '').repeat(2),
      ],
    )
    await getPool().query(
      `INSERT INTO public.employee_expense_reports
         (id, company_id, employee_id, login_id, requested_by, expense_date, amount_sek, description, document_id)
       VALUES ($1, $2, $3, $4, $5, '2026-06-10', 349.50, 'Tågbiljett', $6)`,
      [id, companyId, employeeId, loginId, employeeUser, documentId],
    )
    return { id, documentId }
  }

  const approval = (overrides: Partial<Extract<EmployeeExpenseDecision, { decision: 'approve' }>> = {}): EmployeeExpenseDecision => ({
    decision: 'approve',
    description: 'Tågbiljett Stockholm',
    expense_date: '2026-06-10',
    amount: 349.5,
    vat_amount: 0,
    expense_account: '5800',
    ...overrides,
  })

  const decide = (member: SupabaseClient, reportId: string, decision: EmployeeExpenseDecision) =>
    decideEmployeeExpenseReport(
      { supabase: member, companyId, userId: ownerId, log: createLogger('tool-pg') } as OperationContext,
      service,
      { reportId, decision },
    )

  interface StoredReport {
    status: string
    decided_by: string | null
    decision_note: string | null
    expense_claim_id: string | null
  }
  async function stored(reportId: string): Promise<StoredReport> {
    const { rows } = await getPool().query<StoredReport>(
      `SELECT status, decided_by, decision_note, expense_claim_id FROM public.employee_expense_reports WHERE id = $1`,
      [reportId],
    )
    return rows[0]
  }

  interface ClaimRow {
    id: string
    user_id: string
    employee_id: string | null
    claimant_name: string
    amount_sek: number
    liability_account: string
    journal_entry_id: string | null
    claimed_under: string | null
  }
  /** The expense claims that name the report. */
  async function claimsOf(reportId: string): Promise<ClaimRow[]> {
    const { rows } = await getPool().query<ClaimRow>(
      `SELECT id, user_id, employee_id, claimant_name, amount_sek::float8 AS amount_sek, liability_account,
              journal_entry_id, metadata ->> 'employee_expense_report_claimed_at' AS claimed_under
         FROM public.expense_claims
        WHERE company_id = $1 AND metadata ->> 'employee_expense_report_id' = $2`,
      [companyId, reportId],
    )
    return rows
  }

  /** The posted verifikat the company's expense claims have, with their lines. */
  async function postedClaimEntries() {
    const { rows } = await getPool().query<{
      id: string
      source_id: string | null
      voucher_series: string
      entry_date: string
      lines: Array<{ account_number: string; debit: number; credit: number }>
    }>(
      `SELECT je.id, je.source_id, je.voucher_series, je.entry_date::text AS entry_date,
              coalesce((SELECT json_agg(json_build_object('account_number', l.account_number,
                                                          'debit', l.debit_amount::float8,
                                                          'credit', l.credit_amount::float8)
                                        ORDER BY l.account_number)
                          FROM public.journal_entry_lines l WHERE l.journal_entry_id = je.id), '[]') AS lines
         FROM public.journal_entries je
        WHERE je.company_id = $1 AND je.source_type = 'expense_claim' AND je.status = 'posted'`,
      [companyId],
    )
    return rows
  }

  /** A member session that runs `before` once, right before its claim row is sent. */
  function beforeItsClaimRow(before: () => Promise<unknown>) {
    const state = { ran: false }
    const client = createToolPgClient({
      beforeRequest: async (method, url) => {
        if (!state.ran && method === 'POST' && new URL(url).pathname === '/expense_claims') {
          state.ran = true
          await before()
        }
      },
    })
    return { client, state }
  }

  it("registers one claim for the report's employee and receipt, posts its verifikat in the receipts series and approves the report", async () => {
    const { id, documentId } = await report()

    const result = await decide(createToolPgClient(), id, approval({ note: 'Ok' }))

    const [claim, ...others] = await claimsOf(id)
    expect(others).toEqual([])
    // Made by this request: the employee is told once (decided_now).
    expect(result).toEqual({ ok: true, data: { id, status: 'approved', expense_claim_id: claim.id, decided_now: true } })
    expect(await stored(id)).toEqual({ status: 'approved', decided_by: ownerId, decision_note: 'Ok', expense_claim_id: claim.id })
    // The employee is the claimant, owed on the employees' account, whoever approved.
    expect(claim).toMatchObject({
      user_id: ownerId,
      employee_id: employeeId,
      claimant_name: 'Anna Anställd',
      amount_sek: 349.5,
      liability_account: '2820',
    })
    expect(claim.claimed_under).toEqual(expect.any(String))

    const entry = (await postedClaimEntries()).find((e) => e.source_id === claim.id)
    expect(entry).toMatchObject({
      id: claim.journal_entry_id,
      entry_date: '2026-06-10',
      // The receipt is typed as one, so its verifikat takes the company's receipts series.
      voucher_series: 'K',
      lines: [
        { account_number: '2820', debit: 0, credit: 349.5 },
        { account_number: '5800', debit: 349.5, credit: 0 },
      ],
    })
    // The receipt is the verifikat's underlag.
    const { rows } = await getPool().query<{ journal_entry_id: string | null }>(
      `SELECT journal_entry_id FROM public.document_attachments WHERE id = $1`,
      [documentId],
    )
    expect(rows[0].journal_entry_id).toBe(claim.journal_entry_id)
  })

  it('answers an approved report approved again, and registers nothing more', async () => {
    const { id } = await report()
    const first = await decide(createToolPgClient(), id, approval())
    expect(first).toMatchObject({ ok: true, data: { status: 'approved' } })
    const before = (await postedClaimEntries()).length

    const again = await decide(createToolPgClient(), id, approval({ amount: 999 }))

    // The same answer, less the mark of having made the decision: nobody is told twice.
    expect(first).toMatchObject({ data: { decided_now: true } })
    expect(again).toEqual({ ok: true, data: { id, status: 'approved', expense_claim_id: (first as { data: { expense_claim_id: string } }).data.expense_claim_id } })
    expect(await claimsOf(id)).toHaveLength(1)
    expect((await postedClaimEntries()).length).toBe(before)
  })

  it('a claim row whose approval claim a colleague took over before it reached the database is refused, and nothing is posted', async () => {
    const { id } = await report()
    const before = (await postedClaimEntries()).length
    // The approval stalls between its claim and its registration; meanwhile
    // the claim lapses and a colleague takes it over (a new claim time).
    const { client, state } = beforeItsClaimRow(() =>
      getPool().query(
        `UPDATE public.employee_expense_reports
            SET decided_at = decided_at + interval '1 second', taken_over_at = now()
          WHERE id = $1`,
        [id],
      ),
    )

    const result = await decide(client, id, approval())

    expect(state.ran).toBe(true)
    expect(result).toMatchObject({ ok: false, code: 'EMPLOYEE_EXPENSE_REPORT_IN_PROGRESS' })
    expect(await claimsOf(id)).toEqual([])
    expect((await postedClaimEntries()).length).toBe(before)
    expect((await stored(id)).status).toBe('approving')
  })

  it('a second claim row for the same report is refused by the database: one report, one claim', async () => {
    const { id, documentId } = await report()
    const before = (await postedClaimEntries()).length
    const other = randomUUID()
    // Another registration under the same approval claim lands first.
    const { client, state } = beforeItsClaimRow(() =>
      getPool().query(
        `INSERT INTO public.expense_claims
           (id, company_id, user_id, employee_id, claimant_name, description, expense_date, amount_sek, vat_sek,
            expense_account, liability_account, document_id, metadata)
         SELECT $1::uuid, r.company_id, r.decided_by, r.employee_id, 'Anna Anställd', 'Tågbiljett', '2026-06-10'::date,
                349.50, 0, '5800', '2820', $3::uuid,
                jsonb_build_object('inbox_item_id', NULL,
                                   'employee_expense_report_id', r.id::text,
                                   'employee_expense_report_claimed_at', r.decided_at::text)
           FROM public.employee_expense_reports r
          WHERE r.id = $2::uuid`,
        [other, id, documentId],
      ),
    )

    const result = await decide(client, id, approval())

    expect(state.ran).toBe(true)
    expect(result).toMatchObject({ ok: false, code: 'EMPLOYEE_EXPENSE_REPORT_IN_PROGRESS' })
    expect((await claimsOf(id)).map((claim) => claim.id)).toEqual([other])
    expect((await postedClaimEntries()).length).toBe(before)
    // The report stays with the approval that holds it.
    expect((await stored(id)).status).toBe('approving')
  })

  it('a refused registration writes nothing and lets the report wait again; corrected, it is approved at once', async () => {
    const { id } = await report()
    const before = (await postedClaimEntries()).length

    // A date the company's books are locked through.
    const refused = await decide(createToolPgClient(), id, approval({ expense_date: '2026-02-10' }))

    expect(refused).toMatchObject({ ok: false, code: 'PERIOD_LOCKED' })
    expect(await stored(id)).toMatchObject({ status: 'pending', decided_by: null, expense_claim_id: null })
    expect(await claimsOf(id)).toEqual([])
    expect((await postedClaimEntries()).length).toBe(before)

    const corrected = await decide(createToolPgClient(), id, approval())
    expect(corrected).toMatchObject({ ok: true, data: { status: 'approved' } })
    expect(await claimsOf(id)).toHaveLength(1)
  })

  it('a registration whose verifikat is never posted takes its claim row out again, and the report waits', async () => {
    const { id } = await report()
    const before = (await postedClaimEntries()).length
    // The claim row is written; the posting of its verifikat never reaches the database.
    const client = createToolPgClient({
      beforeRequest: async (method, url) => {
        if (method === 'POST' && new URL(url).pathname === '/rpc/commit_journal_entry') throw new Error('connection lost')
      },
    })

    const result = await decide(client, id, approval())

    expect(result.ok).toBe(false)
    expect(await claimsOf(id)).toEqual([])
    expect((await postedClaimEntries()).length).toBe(before)
    expect(await stored(id)).toMatchObject({ status: 'pending', expense_claim_id: null })
  })

  it('rejects a waiting report with its note, and registers nothing', async () => {
    const { id } = await report()
    const before = (await postedClaimEntries()).length

    const result = await decide(createToolPgClient(), id, { decision: 'reject', note: 'Privat inköp' })

    expect(result).toEqual({ ok: true, data: { id, status: 'rejected', expense_claim_id: null, decided_now: true } })
    expect(await stored(id)).toEqual({ status: 'rejected', decided_by: ownerId, decision_note: 'Privat inköp', expense_claim_id: null })
    expect(await claimsOf(id)).toEqual([])
    expect((await postedClaimEntries()).length).toBe(before)
    // A rejected report is not approved afterwards.
    expect(await decide(createToolPgClient(), id, approval())).toMatchObject({ ok: false, code: 'EMPLOYEE_EXPENSE_REPORT_DECIDED' })
  })

  it('does not approve a report whose receipt is the underlag of another posted verifikat already', async () => {
    const { id, documentId } = await report()
    const booked = await insertPostedJournalEntry({ userId: ownerId, companyId, fiscalPeriodId })
    await getPool().query(`UPDATE public.document_attachments SET journal_entry_id = $1 WHERE id = $2`, [booked, documentId])
    const before = (await postedClaimEntries()).length

    const result = await decide(createToolPgClient(), id, approval())

    expect(result).toMatchObject({ ok: false, code: 'EMPLOYEE_EXPENSE_REPORT_RECEIPT_BOOKED' })
    // Not even claimed: the report waits, to be rejected.
    expect(await stored(id)).toMatchObject({ status: 'pending', decided_by: null })
    expect(await claimsOf(id)).toEqual([])
    expect((await postedClaimEntries()).length).toBe(before)
    expect(await decide(createToolPgClient(), id, { decision: 'reject' })).toMatchObject({ ok: true, data: { status: 'rejected' } })
  })
})
