import { randomUUID } from 'node:crypto'
import { beforeAll, describe, expect, it } from 'vitest'
import { getPool, runAsServiceRole, withUserContext } from './setup'
import {
  insertAuthUser,
  insertCompanyMember,
  insertPostedJournalEntry,
  seedCompany,
  setActiveCompany,
} from './fixtures'

// pg-real coverage for 20261217172300_expense_submitters: a person who is
// not employed reports expenses through a login of their own. Members read
// the list, nobody's session writes it; a login and a report are one
// person's, employed or not; such a login makes no payroll report; the claim
// an approval registers names the person who reported it and no employee; and
// the person is sent to their own page for as long as their login lives.

interface Seed {
  companyId: string
  fiscalPeriodId: string
  otherCompanyId: string
  owner: string
  member: string
  viewer: string
  otherOwner: string
  /** The person on the list, with an accepted login. */
  person: Person
  employeeId: string
}

interface Person {
  submitterId: string
  name: string
  loginId: string
  user: string
}

let seed: Seed

/** The message of the refusal. Each statement on a connection of its own, so nothing else is undone. */
async function refused(sql: string, params: unknown[]): Promise<string> {
  try {
    await getPool().query(sql, params)
  } catch (err) {
    return (err as Error).message
  }
  throw new Error(`expected the statement to be refused: ${sql}`)
}

const SUBMITTER_INSERT = `INSERT INTO public.expense_submitters (id, company_id, name, email) VALUES ($1, $2, $3, $4)`

async function insertSubmitter(companyId: string, name: string): Promise<string> {
  const id = randomUUID()
  await getPool().query(SUBMITTER_INSERT, [id, companyId, name, `${id}@test.invalid`])
  return id
}

const LOGIN_INSERT = `INSERT INTO public.employee_logins
    (id, company_id, employee_id, submitter_id, email, user_id, invited_by, accepted_at)
  VALUES ($1, $2, $3, $4, $5, $6, $7, now())`

async function insertPerson(companyId: string, name: string, invitedBy: string, user?: string): Promise<Person> {
  const submitterId = await insertSubmitter(companyId, name)
  const loginId = randomUUID()
  const userId = user ?? (await insertAuthUser())
  await getPool().query(LOGIN_INSERT, [
    loginId, companyId, null, submitterId, `${loginId}@test.invalid`, userId, invitedBy,
  ])
  return { submitterId, name, loginId, user: userId }
}

async function insertEmployee(companyId: string, createdBy: string): Promise<string> {
  const id = randomUUID()
  await getPool().query(
    `INSERT INTO public.employees
       (id, company_id, user_id, first_name, last_name, personnummer, personnummer_last4, employment_start,
        salary_type, hourly_rate, email)
     VALUES ($1, $2, $3, 'Anna', 'Anställd', $4, '0000', '2026-01-01', 'hourly', 180, $5)`,
    [id, companyId, createdBy, `enc-payload-${id}`, `${id}@test.invalid`],
  )
  return id
}

async function insertDocument(companyId: string, uploadedBy: string): Promise<string> {
  const id = randomUUID()
  await getPool().query(
    `INSERT INTO public.document_attachments
       (id, user_id, uploaded_by, company_id, file_name, mime_type, file_size_bytes, storage_path, sha256_hash, upload_source)
     VALUES ($1, $2, $2, $3, 'kvitto.pdf', 'application/pdf', 1024, $4, $5, 'file_upload')`,
    [id, uploadedBy, companyId, `documents/${companyId}/${uploadedBy}/${id}_kvitto.pdf`, randomUUID().replace(/-/g, '').repeat(2)],
  )
  return id
}

interface Report {
  id: string
  documentId: string
}

const REPORT_INSERT = `INSERT INTO public.employee_expense_reports
    (id, company_id, employee_id, submitter_id, login_id, requested_by, expense_date, amount_sek, description, document_id)
  VALUES ($1, $2, $3, $4, $5, $6, '2026-11-02', 349.50, 'Fika till mötet', $7)`

async function insertReport(by: Person = seed.person): Promise<Report> {
  const id = randomUUID()
  const documentId = await insertDocument(seed.companyId, by.user)
  await getPool().query(REPORT_INSERT, [id, seed.companyId, null, by.submitterId, by.loginId, by.user, documentId])
  return { id, documentId }
}

/** One step of a decision, as the server takes it. Answers the report after it. */
function decide(report: Report, actor: string, action: 'claim' | 'approve' | 'reject') {
  return runAsServiceRole(async (client) => {
    const { rows } = await client.query<{ result: { status: string; employee_id: string | null; expense_claim_id: string | null } }>(
      `SELECT public.decide_employee_expense_report($1, $2, $3, $4) AS result`,
      [seed.companyId, report.id, actor, action],
    )
    return rows[0].result
  })
}

const CLAIM_INSERT = `INSERT INTO public.expense_claims
    (id, company_id, user_id, employee_id, claimant_name, description, expense_date, amount_sek, vat_sek,
     expense_account, liability_account, document_id, metadata)
  VALUES ($1, $2, $3, $4, $5, 'Fika till mötet', '2026-11-02', 349.50, 0, '7690', '2890', $6, $7::jsonb)`

/** The claim row a registration writes for a report it holds. */
async function claimParams(report: Report, claimant: { employeeId: string | null; name: string }): Promise<unknown[]> {
  const { rows } = await getPool().query<{ decided_at: string }>(
    `SELECT decided_at::text AS decided_at FROM public.employee_expense_reports WHERE id = $1`,
    [report.id],
  )
  return [
    randomUUID(),
    seed.companyId,
    seed.member,
    claimant.employeeId,
    claimant.name,
    report.documentId,
    JSON.stringify({
      inbox_item_id: null,
      employee_expense_report_id: report.id,
      employee_expense_report_claimed_at: rows[0].decided_at,
    }),
  ]
}

const hasOwnLogin = (user: string) =>
  withUserContext(user, async (client) => {
    const { rows } = await client.query<{ has: boolean }>(`SELECT public.caller_has_employee_login() AS has`)
    return rows[0].has
  })

beforeAll(async () => {
  const { userId: owner, companyId, fiscalPeriodId } = await seedCompany()
  const { userId: otherOwner, companyId: otherCompanyId } = await seedCompany()
  const member = await insertAuthUser()
  const viewer = await insertAuthUser()
  await insertCompanyMember({ companyId, userId: member, role: 'member' })
  await insertCompanyMember({ companyId, userId: viewer, role: 'viewer' })
  for (const user of [owner, member, viewer]) await setActiveCompany(user, companyId)
  await setActiveCompany(otherOwner, otherCompanyId)
  const person = await insertPerson(companyId, 'Mia Medlem', owner)
  const employeeId = await insertEmployee(companyId, owner)
  seed = { companyId, fiscalPeriodId, otherCompanyId, owner, member, viewer, otherOwner, person, employeeId }
})

describe('expense submitters (pg)', () => {
  it('members of the company read the list; the person on it and another company read none', async () => {
    const count = (user: string) =>
      withUserContext(user, async (client) => {
        const { rows } = await client.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM public.expense_submitters WHERE id = $1`,
          [seed.person.submitterId],
        )
        return rows[0].n
      })
    expect(await count(seed.owner)).toBe(1)
    expect(await count(seed.member)).toBe(1)
    expect(await count(seed.viewer)).toBe(1)
    expect(await count(seed.person.user)).toBe(0)
    expect(await count(seed.otherOwner)).toBe(0)
  })

  it("nobody's session writes the list, and an anonymous one does not read it", async () => {
    for (const [sql, params] of [
      [SUBMITTER_INSERT, [randomUUID(), seed.companyId, 'Olle Ny', 'olle@test.invalid']],
      [`UPDATE public.expense_submitters SET name = 'Någon Annan' WHERE id = $1`, [seed.person.submitterId]],
      [`DELETE FROM public.expense_submitters WHERE id = $1`, [seed.person.submitterId]],
    ] as const) {
      await expect(withUserContext(seed.owner, (client) => client.query(sql, [...params]))).rejects.toThrow(/permission denied/)
    }
    const { rows } = await getPool().query<{ anon: boolean }>(
      `SELECT has_table_privilege('anon', 'public.expense_submitters', 'SELECT') AS anon`,
    )
    expect(rows[0].anon).toBe(false)
  })

  it('two people on the list never share a name or an address; a removed one gives up the name, not the address', async () => {
    const id = await insertSubmitter(seed.companyId, 'Sven Svensson')
    const add = (name: string, email: string) => [randomUUID(), seed.companyId, name, email]
    expect(await refused(SUBMITTER_INSERT, add('sven svensson', 'annan@test.invalid'))).toContain(
      'expense_submitters_one_listed_per_name',
    )
    expect(await refused(SUBMITTER_INSERT, add('Sven S', `${id}@test.invalid`))).toContain('expense_submitters_company_email_key')
    // The same name in another company is another person.
    await insertSubmitter(seed.otherCompanyId, 'Sven Svensson')

    await getPool().query(`UPDATE public.expense_submitters SET removed_at = now() WHERE id = $1`, [id])
    await getPool().query(SUBMITTER_INSERT, add('Sven Svensson', `ny-${id}@test.invalid`))
    expect(await refused(SUBMITTER_INSERT, add('Sven S', `${id}@test.invalid`))).toContain('expense_submitters_company_email_key')
  })

  it('a login is one person\'s, employed or not, in their own company, and one at a time', async () => {
    const login = (employeeId: string | null, submitterId: string | null, companyId = seed.companyId) => [
      randomUUID(), companyId, employeeId, submitterId, 'login@test.invalid', null, seed.owner,
    ]
    const invite = LOGIN_INSERT.replace('now()', 'NULL')
    expect(await refused(invite, login(null, null))).toContain('employee_logins_one_person')
    expect(await refused(invite, login(seed.employeeId, seed.person.submitterId))).toContain('employee_logins_one_person')
    const uninvited = await insertSubmitter(seed.companyId, 'Ulla Utan')
    expect(await refused(invite, login(null, uninvited, seed.otherCompanyId))).toContain('employee_logins_submitter_id_fkey')
    expect(await refused(invite, login(null, seed.person.submitterId))).toContain('employee_logins_one_live_per_submitter')
  })

  it("a report is the login's own person's", async () => {
    const other = await insertPerson(seed.companyId, 'Nils Medlem', seed.owner)
    const documentId = await insertDocument(seed.companyId, seed.person.user)
    const report = (employeeId: string | null, submitterId: string | null) => [
      randomUUID(), seed.companyId, employeeId, submitterId, seed.person.loginId, seed.person.user, documentId,
    ]
    expect(await refused(REPORT_INSERT, report(null, null))).toContain('employee_expense_reports_one_person')
    expect(await refused(REPORT_INSERT, report(null, other.submitterId))).toContain('employee_expense_reports_login_submitter_fkey')
    // An employee's report is not made through it either.
    await expect(getPool().query(REPORT_INSERT, report(seed.employeeId, null))).rejects.toThrow(/foreign key/)

    const made = await insertReport()
    await expect(
      getPool().query(`UPDATE public.employee_expense_reports SET submitter_id = $1 WHERE id = $2`, [other.submitterId, made.id]),
    ).rejects.toThrow()
  })

  it('the login makes no payroll report: absence, worked hours and pay additions need an employee', async () => {
    for (const table of ['employee_absence_requests', 'employee_worked_hours_reports', 'employee_pay_input_reports']) {
      const { rows } = await getPool().query<{ nullable: string; bound: boolean }>(
        `SELECT c.is_nullable AS nullable,
                EXISTS (SELECT 1 FROM pg_constraint k
                         WHERE k.conrelid = ('public.' || $1)::regclass
                           AND k.contype = 'f'
                           AND k.confrelid = 'public.employee_logins'::regclass
                           AND pg_get_constraintdef(k.oid) LIKE '%(login_id, employee_id, company_id)%') AS bound
           FROM information_schema.columns c
          WHERE c.table_schema = 'public' AND c.table_name = $1 AND c.column_name = 'employee_id'`,
        [table],
      )
      expect(rows[0], table).toEqual({ nullable: 'NO', bound: true })
    }
  })

  it('approved, the report becomes one claim owed to the person by name, and no one else', async () => {
    const report = await insertReport()
    const held = await decide(report, seed.member, 'claim')
    expect(held.status).toBe('approving')
    expect(held.employee_id).toBeNull()

    const lost = 'EMPLOYEE_EXPENSE_REPORT_CLAIM_LOST'
    expect(await refused(CLAIM_INSERT, await claimParams(report, { employeeId: null, name: 'Någon Annan' }))).toContain(lost)
    expect(
      await refused(CLAIM_INSERT, await claimParams(report, { employeeId: seed.employeeId, name: seed.person.name })),
    ).toContain(lost)

    const params = await claimParams(report, { employeeId: null, name: seed.person.name })
    await getPool().query(CLAIM_INSERT, params)
    const entryId = await insertPostedJournalEntry({
      userId: seed.member,
      companyId: seed.companyId,
      fiscalPeriodId: seed.fiscalPeriodId,
    })
    await getPool().query(`UPDATE public.expense_claims SET journal_entry_id = $1 WHERE id = $2`, [entryId, params[0]])

    const approved = await decide(report, seed.member, 'approve')
    expect(approved.status).toBe('approved')
    expect(approved.expense_claim_id).toBe(params[0])
  })

  it("an employee's report is still owed to the employee only", async () => {
    const user = await insertAuthUser()
    const loginId = randomUUID()
    await getPool().query(LOGIN_INSERT, [
      loginId, seed.companyId, seed.employeeId, null, `${loginId}@test.invalid`, user, seed.owner,
    ])
    const report: Report = { id: randomUUID(), documentId: await insertDocument(seed.companyId, user) }
    await getPool().query(REPORT_INSERT, [
      report.id, seed.companyId, seed.employeeId, null, loginId, user, report.documentId,
    ])
    await decide(report, seed.member, 'claim')
    expect(await refused(CLAIM_INSERT, await claimParams(report, { employeeId: null, name: 'Anna Anställd' }))).toContain(
      'EMPLOYEE_EXPENSE_REPORT_CLAIM_LOST',
    )
    await getPool().query(CLAIM_INSERT, await claimParams(report, { employeeId: seed.employeeId, name: 'Anna Anställd' }))
  })

  it('the person who reported an expense does not decide it, also when they are a member of the company', async () => {
    const own = await insertPerson(seed.companyId, 'Kim Kassör', seed.owner, seed.member)
    const report = await insertReport(own)
    await expect(decide(report, seed.member, 'claim')).rejects.toThrow()
    await expect(decide(report, seed.member, 'reject')).rejects.toThrow()
    expect((await decide(report, seed.owner, 'reject')).status).toBe('rejected')
  })

  it('a live login sends the person to their own page; revoked, or the person removed, it does not', async () => {
    const person = await insertPerson(seed.companyId, 'Lo Medlem', seed.owner)
    expect(await hasOwnLogin(person.user)).toBe(true)

    await getPool().query(`UPDATE public.expense_submitters SET removed_at = now() WHERE id = $1`, [person.submitterId])
    expect(await hasOwnLogin(person.user)).toBe(false)
    await getPool().query(`UPDATE public.expense_submitters SET removed_at = NULL WHERE id = $1`, [person.submitterId])
    expect(await hasOwnLogin(person.user)).toBe(true)

    await getPool().query(`UPDATE public.employee_logins SET revoked_at = now(), revoked_by = $2 WHERE id = $1`, [
      person.loginId,
      seed.owner,
    ])
    expect(await hasOwnLogin(person.user)).toBe(false)
    expect(await hasOwnLogin(seed.owner)).toBe(false)
  })
})
