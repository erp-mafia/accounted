import { randomUUID } from 'node:crypto'
import { beforeAll, describe, expect, it } from 'vitest'
import type { PoolClient } from 'pg'
import { getClient, getPool, runAsServiceRole, withUserContext } from './setup'
import { insertAuthUser, insertCompanyMember, seedCompany, setActiveCompany } from './fixtures'

// pg-real coverage for 20261214153917_employee_pay_input_reports: the
// tillägg an employee reports through their own login. Their session reads
// and writes nothing of it (the server does, for them); members read the
// reports of their own company, an invoicer and another company none; a
// report is for a day of the employment and a pay type of the company that
// is switched on and open to employees; only a pay type on the line type
// Övrigt with a price above zero is opened; a report is decided through
// decide_employee_pay_input_report only, never by the person who reported
// it; and the approval's write of the pay input goes through only while its
// claim is the report's.

interface Seed {
  companyId: string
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
  /** Restid: Övrigt, 150 kr, open to employees. */
  payTypeId: string
  /** OB kväll: not open to employees. */
  closedPayTypeId: string
  /** Another company's open pay type. */
  otherPayTypeId: string
}

let seed: Seed
let nextDay = 0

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

function freshDate(): string {
  nextDay += 1
  return new Date(Date.UTC(2026, 10, 1) + nextDay * 86_400_000).toISOString().slice(0, 10)
}

async function insertEmployee(companyId: string, firstName: string, createdBy: string, end: string | null = null): Promise<string> {
  const id = randomUUID()
  await getPool().query(
    `INSERT INTO public.employees
       (id, company_id, user_id, first_name, last_name, personnummer, personnummer_last4, employment_start,
        employment_end, salary_type, monthly_salary, email)
     VALUES ($1, $2, $3, $4, 'Anställd', $5, '0000', '2026-01-01', $6, 'monthly', 32000, $7)`,
    [id, companyId, createdBy, firstName, `enc-payload-${id}`, end, `${firstName.toLowerCase()}-${id}@test.invalid`],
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

async function insertPayType(
  companyId: string,
  fields: { code: string; itemType: string; price: number | null; reportable: boolean },
): Promise<string> {
  const { rows } = await getPool().query<{ id: string }>(
    `INSERT INTO public.salary_pay_types (company_id, code, name, item_type, default_unit_price, employee_reportable)
     VALUES ($1, $2, $2, $3, $4, $5) RETURNING id`,
    [companyId, fields.code, fields.itemType, fields.price, fields.reportable],
  )
  return rows[0].id
}

const insertSql = `INSERT INTO public.employee_pay_input_reports
   (id, company_id, employee_id, login_id, requested_by, pay_type_id, input_date, quantity, note)
 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`

async function insertReport(
  overrides: Partial<{ payTypeId: string; inputDate: string; quantity: number; employeeId: string; loginId: string; user: string }> = {},
): Promise<{ id: string; inputDate: string }> {
  const id = randomUUID()
  const inputDate = overrides.inputDate ?? freshDate()
  await getPool().query(insertSql, [
    id,
    seed.companyId,
    overrides.employeeId ?? seed.employeeId,
    overrides.loginId ?? seed.loginId,
    overrides.user ?? seed.employeeUser,
    overrides.payTypeId ?? seed.payTypeId,
    inputDate,
    overrides.quantity ?? 2.5,
    'Resa till kund',
  ])
  return { id, inputDate }
}

async function statusOf(id: string): Promise<{ status: string; decided_by: string | null }> {
  const { rows } = await getPool().query<{ status: string; decided_by: string | null }>(
    `SELECT status, decided_by FROM public.employee_pay_input_reports WHERE id = $1`,
    [id],
  )
  return rows[0]
}

async function decide(
  client: PoolClient,
  args: { report: string; actor: string; action: string; claimedAt?: string | null },
): Promise<{ status: string; decided_at: string; took_over: boolean; quantity: number; pay_type_code: string }> {
  const { rows } = await client.query(
    `SELECT public.decide_employee_pay_input_report($1, $2, $3, $4, $5::timestamptz) AS result`,
    [seed.companyId, args.report, args.actor, args.action, args.claimedAt ?? null],
  )
  return rows[0].result
}

async function lapseClaim(id: string): Promise<void> {
  await getPool().query(
    `UPDATE public.employee_pay_input_reports SET decided_at = decided_at - interval '3 minutes' WHERE id = $1`,
    [id],
  )
}

async function claimTime(id: string): Promise<string> {
  const { rows } = await getPool().query<{ t: string }>(
    `SELECT decided_at::text AS t FROM public.employee_pay_input_reports WHERE id = $1`,
    [id],
  )
  return rows[0].t
}

/** The report's pay input, as an approval writes it, straight into the register. */
async function insertPayInput(report: { id: string; inputDate: string }, quantity = 2.5): Promise<string> {
  const { rows } = await getPool().query<{ id: string }>(
    `INSERT INTO public.salary_pay_inputs (company_id, employee_id, pay_type_id, input_date, quantity, source, external_ref)
     VALUES ($1, $2, $3, $4, $5, 'anstalld', $6) RETURNING id`,
    [seed.companyId, seed.employeeId, seed.payTypeId, report.inputDate, quantity, report.id],
  )
  return rows[0].id
}

async function takenOverReport(): Promise<{ id: string; inputDate: string }> {
  const report = await insertReport()
  await runAsServiceRole((client) => decide(client, { report: report.id, actor: seed.member, action: 'claim' }))
  await lapseClaim(report.id)
  const retaken = await runAsServiceRole((client) => decide(client, { report: report.id, actor: seed.owner, action: 'claim' }))
  expect(retaken.took_over).toBe(true)
  return report
}

const claimSql = `SELECT public.decide_employee_pay_input_report($1, $2, $3, 'claim')`
const rejectSql = `SELECT public.decide_employee_pay_input_report($1, $2, $3, 'reject')`

beforeAll(async () => {
  const { userId: owner, companyId } = await seedCompany()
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
    payTypeId: await insertPayType(companyId, { code: 'RESTID', itemType: 'other', price: 150, reportable: true }),
    closedPayTypeId: await insertPayType(companyId, { code: 'OB1', itemType: 'ob_weekday_evening', price: 38.5, reportable: false }),
    otherPayTypeId: await insertPayType(otherCompanyId, { code: 'RESTID', itemType: 'other', price: 150, reportable: true }),
  }
})

describe('employee pay-input reports (pg)', () => {
  it('opens only a pay type on the line type Övrigt with a price above zero to employees', async () => {
    const refused = await runAsServiceRole(async (client) => ({
      ob: await expectRefused(client, `UPDATE public.salary_pay_types SET employee_reportable = true WHERE id = $1`, [
        seed.closedPayTypeId,
      ]),
      unpriced: await expectRefused(client, `UPDATE public.salary_pay_types SET default_unit_price = NULL WHERE id = $1`, [
        seed.payTypeId,
      ]),
      zero: await expectRefused(client, `UPDATE public.salary_pay_types SET default_unit_price = 0 WHERE id = $1`, [
        seed.payTypeId,
      ]),
      mileage: await expectRefused(
        client,
        `INSERT INTO public.salary_pay_types (company_id, code, name, item_type, default_unit_price, employee_reportable)
         VALUES ($1, 'MIL', 'Mil', 'mileage_taxfree', 25, true)`,
        [seed.companyId],
      ),
    }))
    for (const message of Object.values(refused)) expect(message).toMatch(/salary_pay_types_employee_reportable_check/)
  })

  it('members read the reports of their own company; the employee, an invoicer, another company and anon read none', async () => {
    const report = await insertReport()
    const count = (user: string) =>
      withUserContext(user, async (client) => {
        const { rows } = await client.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM public.employee_pay_input_reports WHERE id = $1`,
          [report.id],
        )
        return rows[0].n
      })
    expect(await count(seed.viewer)).toBe(1)
    expect(await count(seed.member)).toBe(1)
    expect(await count(seed.invoicer)).toBe(0)
    expect(await count(seed.otherOwner)).toBe(0)
    expect(await count(seed.employeeUser)).toBe(0)

    const client = await getClient()
    try {
      await client.query('BEGIN')
      await client.query('SET LOCAL ROLE anon')
      expect(await expectRefused(client, `SELECT 1 FROM public.employee_pay_input_reports`, [])).toMatch(/permission denied/)
    } finally {
      await client.query('ROLLBACK').catch(() => {})
      client.release()
    }
  })

  it('no session writes a report or decides one: not the employee, another company, a member or the owner', async () => {
    const report = await insertReport()
    for (const user of [seed.employeeUser, seed.otherOwner, seed.member, seed.owner]) {
      const messages = await withUserContext(user, async (client) => [
        await expectRefused(client, insertSql, [
          randomUUID(),
          seed.companyId,
          seed.employeeId,
          seed.loginId,
          seed.employeeUser,
          seed.payTypeId,
          freshDate(),
          1,
          'x',
        ]),
        await expectRefused(client, `UPDATE public.employee_pay_input_reports SET status = 'approved' WHERE id = $1`, [report.id]),
        await expectRefused(client, `DELETE FROM public.employee_pay_input_reports WHERE id = $1`, [report.id]),
        await expectRefused(client, claimSql, [seed.companyId, report.id, user]),
        await expectRefused(client, `SELECT public.pay_input_report_registered(r) FROM public.employee_pay_input_reports r LIMIT 1`, []),
      ])
      for (const message of messages) expect(message).toMatch(/permission denied/)
    }
    expect((await statusOf(report.id)).status).toBe('pending')
  })

  it('what the employee reported does not change; a quantity and a note are required within bounds', async () => {
    const report = await insertReport()
    const outcome = await runAsServiceRole(async (client) => {
      const row = (quantity: number, note: string) => [
        randomUUID(),
        seed.companyId,
        seed.employeeId,
        seed.loginId,
        seed.employeeUser,
        seed.payTypeId,
        freshDate(),
        quantity,
        note,
      ]
      return {
        quantity: await expectRefused(client, `UPDATE public.employee_pay_input_reports SET quantity = 9 WHERE id = $1`, [report.id]),
        payType: await expectRefused(client, `UPDATE public.employee_pay_input_reports SET pay_type_id = $2 WHERE id = $1`, [
          report.id,
          seed.closedPayTypeId,
        ]),
        note: await expectRefused(client, `UPDATE public.employee_pay_input_reports SET note = 'Annat' WHERE id = $1`, [report.id]),
        zero: await expectRefused(client, insertSql, row(0, 'x')),
        tooMany: await expectRefused(client, insertSql, row(10001, 'x')),
        blank: await expectRefused(client, insertSql, row(1, '   ')),
        long: await expectRefused(client, insertSql, row(1, 'x'.repeat(201))),
      }
    })
    expect(outcome.quantity).toMatch(/EMPLOYEE_PAY_INPUT_REPORT_IMMUTABLE/)
    expect(outcome.payType).toMatch(/EMPLOYEE_PAY_INPUT_REPORT_IMMUTABLE/)
    expect(outcome.note).toMatch(/EMPLOYEE_PAY_INPUT_REPORT_IMMUTABLE/)
    expect(outcome.zero).toMatch(/quantity_check/)
    expect(outcome.tooMany).toMatch(/quantity_check|numeric field overflow/)
    expect(outcome.blank).toMatch(/note_check/)
    expect(outcome.long).toMatch(/note_check/)
  })

  it('a report is for a day of the employment and an open, switched-on pay type of the company', async () => {
    const leaverUser = await insertAuthUser()
    const leaverId = await insertEmployee(seed.companyId, 'Lars', seed.owner, '2026-06-30')
    const leaverLogin = await insertLogin(seed.companyId, leaverId, leaverUser, seed.owner)
    const offPayType = await insertPayType(seed.companyId, { code: 'JOUR', itemType: 'other', price: 80, reportable: true })
    await getPool().query(`UPDATE public.salary_pay_types SET is_active = false WHERE id = $1`, [offPayType])

    await expect(
      insertReport({ employeeId: leaverId, loginId: leaverLogin, user: leaverUser, inputDate: '2026-07-01' }),
    ).rejects.toThrow(/EMPLOYEE_PAY_INPUT_REPORT_OUTSIDE_EMPLOYMENT/)
    await expect(insertReport({ employeeId: leaverId, loginId: leaverLogin, user: leaverUser, inputDate: '2025-12-31' })).rejects.toThrow(
      /EMPLOYEE_PAY_INPUT_REPORT_OUTSIDE_EMPLOYMENT/,
    )
    const last = await insertReport({ employeeId: leaverId, loginId: leaverLogin, user: leaverUser, inputDate: '2026-06-30' })
    expect((await statusOf(last.id)).status).toBe('pending')

    await expect(insertReport({ payTypeId: seed.closedPayTypeId })).rejects.toThrow(/EMPLOYEE_PAY_INPUT_REPORT_PAY_TYPE_CLOSED/)
    await expect(insertReport({ payTypeId: offPayType })).rejects.toThrow(/EMPLOYEE_PAY_INPUT_REPORT_PAY_TYPE_CLOSED/)
    // Another company's pay type: refused before it is ever read.
    await expect(insertReport({ payTypeId: seed.otherPayTypeId })).rejects.toThrow(
      /EMPLOYEE_PAY_INPUT_REPORT_PAY_TYPE_CLOSED|foreign key/,
    )
  })

  it('approves in two steps around the pay input, as the person deciding, and only once', async () => {
    const report = await insertReport()
    const result = await runAsServiceRole(async (client) => {
      const claimed = await decide(client, { report: report.id, actor: seed.member, action: 'claim' })
      const someoneElse = await expectRefused(
        client,
        `SELECT public.decide_employee_pay_input_report($1, $2, $3, 'approve', $4::timestamptz)`,
        [seed.companyId, report.id, seed.owner, claimed.decided_at],
      )
      const withdrawn = await client.query(
        `UPDATE public.employee_pay_input_reports SET status = 'withdrawn' WHERE id = $1 AND status = 'pending'`,
        [report.id],
      )
      const reject = await expectRefused(client, rejectSql, [seed.companyId, report.id, seed.owner])
      const approved = await decide(client, { report: report.id, actor: seed.member, action: 'approve', claimedAt: claimed.decided_at })
      const again = await expectRefused(client, rejectSql, [seed.companyId, report.id, seed.owner])
      return { claimed, someoneElse, withdrawn: withdrawn.rowCount, reject, approved: approved.status, again }
    })
    expect(result.claimed).toMatchObject({ status: 'approving', took_over: false, quantity: 2.5, pay_type_code: 'RESTID' })
    expect(result.someoneElse).toMatch(/EMPLOYEE_PAY_INPUT_REPORT_IN_PROGRESS/)
    expect(result.withdrawn).toBe(0)
    expect(result.reject).toMatch(/EMPLOYEE_PAY_INPUT_REPORT_IN_PROGRESS/)
    expect(result.approved).toBe('approved')
    expect(result.again).toMatch(/EMPLOYEE_PAY_INPUT_REPORT_DECIDED/)
    expect(await statusOf(report.id)).toMatchObject({ status: 'approved', decided_by: seed.member })
  })

  it('refuses a viewer, an invoicer, the employee, another company, the reporter and a direct caller', async () => {
    const report = await insertReport()
    const own = await insertReport({ employeeId: seed.memberEmployeeId, loginId: seed.memberLoginId, user: seed.member })
    const outcome = await runAsServiceRole(async (client) => [
      await expectRefused(client, claimSql, [seed.companyId, report.id, seed.viewer]),
      await expectRefused(client, claimSql, [seed.companyId, report.id, seed.invoicer]),
      await expectRefused(client, claimSql, [seed.companyId, report.id, seed.employeeUser]),
      await expectRefused(client, claimSql, [seed.otherCompanyId, report.id, seed.otherOwner]),
      await expectRefused(client, claimSql, [seed.companyId, own.id, seed.member]),
      await expectRefused(client, rejectSql, [seed.companyId, own.id, seed.member]),
    ])
    expect(outcome.slice(0, 3).every((m) => /FORBIDDEN/.test(m))).toBe(true)
    expect(outcome[3]).toMatch(/EMPLOYEE_PAY_INPUT_REPORT_NOT_FOUND/)
    expect(outcome[4]).toMatch(/EMPLOYEE_PAY_INPUT_REPORT_OWN/)
    expect(outcome[5]).toMatch(/EMPLOYEE_PAY_INPUT_REPORT_OWN/)
    expect((await statusOf(report.id)).status).toBe('pending')
    await expect(getPool().query(claimSql, [seed.companyId, report.id, seed.member])).rejects.toThrow(/FORBIDDEN/)
  })

  it("the approval's write of the pay input goes through only while its claim is the report's", async () => {
    const report = await insertReport()
    /** The member's own write, as the approval sends it: on their session, naming the claim. Rolled back. */
    const write = (claimedAt: string | null, fields: Partial<{ inputDate: string; source: string; ref: string }> = {}) =>
      withUserContext(seed.member, async (client) => {
        if (claimedAt !== null) {
          await client.query(`SELECT set_config('request.headers', $1, true)`, [
            JSON.stringify({ 'x-accounted-pay-input-claim': `${report.id} ${claimedAt}` }),
          ])
        }
        await client.query('SAVEPOINT w')
        try {
          await client.query(
            `INSERT INTO public.salary_pay_inputs (company_id, employee_id, pay_type_id, input_date, quantity, source, external_ref)
             VALUES ($1, $2, $3, $4, 2.5, $5, $6)
             ON CONFLICT (employee_id, input_date, pay_type_id, source, external_ref) DO UPDATE SET quantity = EXCLUDED.quantity`,
            [
              seed.companyId,
              seed.employeeId,
              seed.payTypeId,
              fields.inputDate ?? report.inputDate,
              fields.source ?? 'anstalld',
              fields.ref ?? report.id,
            ],
          )
          return 'written'
        } catch (err) {
          await client.query('ROLLBACK TO SAVEPOINT w')
          return (err as Error).message
        }
      })

    await runAsServiceRole((client) => decide(client, { report: report.id, actor: seed.member, action: 'claim' }))
    const first = await claimTime(report.id)
    expect(await write(first)).toBe('written')
    // Not the report's row, or not a claim of the report: refused.
    expect(await write(first, { inputDate: freshDate() })).toMatch(/EMPLOYEE_PAY_INPUT_REPORT_CLAIM_LOST/)
    expect(await write(first, { source: 'api' })).toMatch(/EMPLOYEE_PAY_INPUT_REPORT_CLAIM_LOST/)
    expect(await write(first, { ref: 'something-else' })).toMatch(/EMPLOYEE_PAY_INPUT_REPORT_CLAIM_LOST/)
    expect(await write('2026-01-01 00:00:00+00')).toMatch(/EMPLOYEE_PAY_INPUT_REPORT_CLAIM_LOST/)

    // The claim lapses: its write is refused, and still after a colleague takes it over.
    await lapseClaim(report.id)
    const lapsed = await claimTime(report.id)
    expect(await write(lapsed)).toMatch(/EMPLOYEE_PAY_INPUT_REPORT_CLAIM_LOST/)
    const retaken = await runAsServiceRole((client) => decide(client, { report: report.id, actor: seed.owner, action: 'claim' }))
    expect(retaken.took_over).toBe(true)
    expect(await write(lapsed)).toMatch(/EMPLOYEE_PAY_INPUT_REPORT_CLAIM_LOST/)
    expect(await write(await claimTime(report.id))).toBe('written')

    // A write without the header (the API, the file import, the Löneunderlag page) is not touched.
    expect(await write(null, { source: 'api', ref: '' })).toBe('written')
  })

  it('a claim is not released while the pay input is in the register as reported: the report is approved instead', async () => {
    const report = await insertReport()
    const claimed = await runAsServiceRole((client) => decide(client, { report: report.id, actor: seed.member, action: 'claim' }))
    const row = await insertPayInput(report)
    try {
      const refused = await runAsServiceRole((client) =>
        expectRefused(client, `SELECT public.decide_employee_pay_input_report($1, $2, $3, 'release', $4::timestamptz)`, [
          seed.companyId,
          report.id,
          seed.member,
          claimed.decided_at,
        ]),
      )
      expect(refused).toMatch(/EMPLOYEE_PAY_INPUT_REPORT_REGISTERED/)
      expect((await statusOf(report.id)).status).toBe('approving')
    } finally {
      await getPool().query(`DELETE FROM public.salary_pay_inputs WHERE id = $1`, [row])
    }
    // With the row gone, the release lets the report wait again.
    const released = await runAsServiceRole((client) =>
      decide(client, { report: report.id, actor: seed.member, action: 'release', claimedAt: claimed.decided_at }),
    )
    expect(released.status).toBe('pending')
  })

  it('a takeover is never released, and is rejected once lapsed only while its pay input is not in the register as reported', async () => {
    const report = await takenOverReport()
    const notReleased = await runAsServiceRole(async (client) =>
      expectRefused(client, `SELECT public.decide_employee_pay_input_report($1, $2, $3, 'release', $4::timestamptz)`, [
        seed.companyId,
        report.id,
        seed.owner,
        await claimTime(report.id),
      ]),
    )
    expect(notReleased).toMatch(/not released/)

    const live = await runAsServiceRole((client) => expectRefused(client, rejectSql, [seed.companyId, report.id, seed.member]))
    expect(live).toMatch(/EMPLOYEE_PAY_INPUT_REPORT_IN_PROGRESS/)

    await lapseClaim(report.id)
    const row = await insertPayInput(report)
    const registered = await runAsServiceRole((client) => expectRefused(client, rejectSql, [seed.companyId, report.id, seed.member]))
    expect(registered).toMatch(/EMPLOYEE_PAY_INPUT_REPORT_REGISTERED/)

    // With another quantity it is not the report's pay input: the report can be rejected.
    await getPool().query(`UPDATE public.salary_pay_inputs SET quantity = 4 WHERE id = $1`, [row])
    try {
      const rejected = await runAsServiceRole((client) => decide(client, { report: report.id, actor: seed.member, action: 'reject' }))
      expect(rejected).toMatchObject({ status: 'rejected', took_over: true })
    } finally {
      await getPool().query(`DELETE FROM public.salary_pay_inputs WHERE id = $1`, [row])
    }
  })

  it('a waiting report whose date the employment no longer holds is not approved, and can be rejected', async () => {
    const user = await insertAuthUser()
    const employeeId = await insertEmployee(seed.companyId, 'Sara', seed.owner)
    const loginId = await insertLogin(seed.companyId, employeeId, user, seed.owner)
    const report = await insertReport({ employeeId, loginId, user, inputDate: '2026-11-20' })
    await getPool().query(`UPDATE public.employees SET employment_end = '2026-11-15' WHERE id = $1`, [employeeId])

    const refused = await runAsServiceRole((client) => expectRefused(client, claimSql, [seed.companyId, report.id, seed.owner]))
    expect(refused).toMatch(/EMPLOYEE_PAY_INPUT_REPORT_DAY_NOT_EMPLOYED/)
    const rejected = await runAsServiceRole((client) => decide(client, { report: report.id, actor: seed.owner, action: 'reject' }))
    expect(rejected.status).toBe('rejected')
  })
})
