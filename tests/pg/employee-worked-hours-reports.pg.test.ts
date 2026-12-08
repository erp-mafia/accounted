import { randomUUID } from 'node:crypto'
import { beforeAll, describe, expect, it } from 'vitest'
import type { PoolClient } from 'pg'
import { getPool, runAsServiceRole, withUserContext } from './setup'
import { insertAuthUser, insertCompanyMember, seedCompany, setActiveCompany } from './fixtures'

// pg-real coverage for 20261208210000_employee_worked_hours_reports: the
// hours an employee reports through their own login. Their session reads and
// writes nothing of it (the server does, for them); members read the
// reports of their own company; one report waits per employee and day; a
// report is decided through decide_employee_worked_hours_report only, as the
// person deciding, with the same claim, takeover and reject rules as an
// absence report's.

interface Seed {
  companyId: string
  otherCompanyId: string
  owner: string
  member: string
  viewer: string
  otherOwner: string
  employeeUser: string
  employeeId: string
  loginId: string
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

/** A fresh date per report, so the one-waiting-report-per-day index never collides across tests. */
function freshDate(): string {
  nextDay += 1
  const date = new Date(Date.UTC(2026, 10, 1) + nextDay * 86_400_000)
  return date.toISOString().slice(0, 10)
}

type Shift = { start: string; end: string } | null

async function insertReport(
  workDate: string = freshDate(),
  shift: Shift = { start: '08:00', end: '16:00' },
): Promise<{ id: string; workDate: string }> {
  const id = randomUUID()
  await getPool().query(
    `INSERT INTO public.employee_worked_hours_reports
       (id, company_id, employee_id, login_id, requested_by, work_date, hours, start_time, end_time)
     VALUES ($1, $2, $3, $4, $5, $6, 7.5, $7::time, $8::time)`,
    [id, seed.companyId, seed.employeeId, seed.loginId, seed.employeeUser, workDate, shift?.start ?? null, shift?.end ?? null],
  )
  return { id, workDate }
}

async function statusOf(id: string): Promise<{ status: string; decided_by: string | null }> {
  const { rows } = await getPool().query<{ status: string; decided_by: string | null }>(
    `SELECT status, decided_by FROM public.employee_worked_hours_reports WHERE id = $1`,
    [id],
  )
  return rows[0]
}

async function decide(
  client: PoolClient,
  args: { report: string; actor: string; action: string; claimedAt?: string | null },
): Promise<{ status: string; decided_at: string; took_over: boolean; hours: number; start_time: string }> {
  const { rows } = await client.query<{
    result: { status: string; decided_at: string; took_over: boolean; hours: number; start_time: string }
  }>(`SELECT public.decide_employee_worked_hours_report($1, $2, $3, $4, $5::timestamptz) AS result`, [
    seed.companyId,
    args.report,
    args.actor,
    args.action,
    args.claimedAt ?? null,
  ])
  return rows[0].result
}

async function lapseClaim(id: string): Promise<void> {
  await getPool().query(
    `UPDATE public.employee_worked_hours_reports SET decided_at = decided_at - interval '3 minutes' WHERE id = $1`,
    [id],
  )
}

async function takenOverReport(shift?: Shift): Promise<{ id: string; workDate: string }> {
  const report = await insertReport(undefined, shift)
  await runAsServiceRole((client) => decide(client, { report: report.id, actor: seed.member, action: 'claim' }))
  await lapseClaim(report.id)
  const retaken = await runAsServiceRole((client) => decide(client, { report: report.id, actor: seed.owner, action: 'claim' }))
  expect(retaken.took_over).toBe(true)
  return report
}

async function insertWorkedDay(workDate: string, hours: number, start: string | null, end: string | null): Promise<string> {
  const { rows } = await getPool().query<{ id: string }>(
    `INSERT INTO public.salary_worked_days (company_id, employee_id, work_date, hours, start_time, end_time)
     VALUES ($1, $2, $3, $4, $5::time, $6::time) RETURNING id`,
    [seed.companyId, seed.employeeId, workDate, hours, start, end],
  )
  return rows[0].id
}

const rejectSql = `SELECT public.decide_employee_worked_hours_report($1, $2, $3, 'reject')`

beforeAll(async () => {
  const pool = getPool()
  const { userId: owner, companyId } = await seedCompany()
  const { userId: otherOwner, companyId: otherCompanyId } = await seedCompany()
  const member = await insertAuthUser()
  const viewer = await insertAuthUser()
  await insertCompanyMember({ companyId, userId: member, role: 'member' })
  await insertCompanyMember({ companyId, userId: viewer, role: 'viewer' })
  for (const user of [owner, member, viewer]) await setActiveCompany(user, companyId)
  await setActiveCompany(otherOwner, otherCompanyId)

  const employeeUser = await insertAuthUser()
  const employeeId = randomUUID()
  await pool.query(
    `INSERT INTO public.employees
       (id, company_id, user_id, first_name, last_name, personnummer, personnummer_last4, employment_start,
        salary_type, hourly_rate, email)
     VALUES ($1, $2, $3, 'Anna', 'Timanställd', $4, '0000', '2026-01-01', 'hourly', 180, $5)`,
    [employeeId, companyId, owner, `enc-payload-${employeeId}`, `anna-${employeeId}@test.invalid`],
  )
  const loginId = randomUUID()
  await pool.query(
    `INSERT INTO public.employee_logins (id, company_id, employee_id, email, user_id, invited_by, accepted_at)
     VALUES ($1, $2, $3, $4, $5, $6, now())`,
    [loginId, companyId, employeeId, `login-${loginId}@test.invalid`, employeeUser, owner],
  )

  seed = { companyId, otherCompanyId, owner, member, viewer, otherOwner, employeeUser, employeeId, loginId }
})

describe('employee worked-hours reports (pg)', () => {
  it('members read the reports of their own company; the employee and another company read none', async () => {
    const report = await insertReport()
    const count = (user: string) =>
      withUserContext(user, async (client) => {
        const { rows } = await client.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM public.employee_worked_hours_reports WHERE id = $1`,
          [report.id],
        )
        return rows[0].n
      })
    expect(await count(seed.viewer)).toBe(1)
    expect(await count(seed.member)).toBe(1)
    expect(await count(seed.otherOwner)).toBe(0)
    expect(await count(seed.employeeUser)).toBe(0)
  })

  it('no session writes a report or decides one: no INSERT, no UPDATE, no decision function', async () => {
    const report = await insertReport()
    for (const user of [seed.employeeUser, seed.member, seed.owner]) {
      const messages = await withUserContext(user, async (client) => [
        await expectRefused(
          client,
          `INSERT INTO public.employee_worked_hours_reports
             (company_id, employee_id, login_id, requested_by, work_date, hours)
           VALUES ($1, $2, $3, $4, '2026-10-01', 8)`,
          [seed.companyId, seed.employeeId, seed.loginId, seed.employeeUser],
        ),
        await expectRefused(client, `UPDATE public.employee_worked_hours_reports SET status = 'approved' WHERE id = $1`, [
          report.id,
        ]),
        await expectRefused(client, `SELECT public.decide_employee_worked_hours_report($1, $2, $3, 'claim')`, [
          seed.companyId,
          report.id,
          user,
        ]),
      ])
      expect(messages[0]).toMatch(/permission denied/)
      expect(messages[1]).toMatch(/permission denied/)
      expect(messages[2]).toMatch(/permission denied/)
    }
    expect((await statusOf(report.id)).status).toBe('pending')
  })

  it('what the employee reported does not change, and a shift is both times or neither', async () => {
    const report = await insertReport()
    const outcome = await runAsServiceRole(async (client) => ({
      hours: await expectRefused(client, `UPDATE public.employee_worked_hours_reports SET hours = 12 WHERE id = $1`, [
        report.id,
      ]),
      date: await expectRefused(
        client,
        `UPDATE public.employee_worked_hours_reports SET work_date = work_date + 1 WHERE id = $1`,
        [report.id],
      ),
      halfShift: await expectRefused(
        client,
        `INSERT INTO public.employee_worked_hours_reports
           (company_id, employee_id, login_id, requested_by, work_date, hours, start_time)
         VALUES ($1, $2, $3, $4, $5, 8, '08:00')`,
        [seed.companyId, seed.employeeId, seed.loginId, seed.employeeUser, freshDate()],
      ),
      tooMany: await expectRefused(
        client,
        `INSERT INTO public.employee_worked_hours_reports
           (company_id, employee_id, login_id, requested_by, work_date, hours)
         VALUES ($1, $2, $3, $4, $5, 25)`,
        [seed.companyId, seed.employeeId, seed.loginId, seed.employeeUser, freshDate()],
      ),
    }))
    expect(outcome.hours).toMatch(/EMPLOYEE_WORKED_HOURS_REPORT_IMMUTABLE/)
    expect(outcome.date).toMatch(/EMPLOYEE_WORKED_HOURS_REPORT_IMMUTABLE/)
    expect(outcome.halfShift).toMatch(/employee_worked_hours_reports_shift_pair/)
    expect(outcome.tooMany).toMatch(/employee_worked_hours_reports_hours_check/)
  })

  it('one report waits per employee and day; once withdrawn or decided the day takes a new one', async () => {
    const first = await insertReport()
    await expect(insertReport(first.workDate)).rejects.toThrow(/employee_worked_hours_reports_one_open_per_day/)
    await runAsServiceRole((client) =>
      client.query(`UPDATE public.employee_worked_hours_reports SET status = 'withdrawn' WHERE id = $1`, [first.id]),
    )
    const second = await insertReport(first.workDate)
    expect((await statusOf(second.id)).status).toBe('pending')
  })

  it('approves in two steps around the day, as the person deciding, and only once', async () => {
    const report = await insertReport()
    const result = await runAsServiceRole(async (client) => {
      const claimed = await decide(client, { report: report.id, actor: seed.member, action: 'claim' })
      const wrongClaim = await expectRefused(
        client,
        `SELECT public.decide_employee_worked_hours_report($1, $2, $3, 'approve', now())`,
        [seed.companyId, report.id, seed.member],
      )
      const someoneElse = await expectRefused(
        client,
        `SELECT public.decide_employee_worked_hours_report($1, $2, $3, 'approve', $4::timestamptz)`,
        [seed.companyId, report.id, seed.owner, claimed.decided_at],
      )
      // Neither a withdraw nor a reject reaches a report being approved.
      const withdrawn = await client.query(
        `UPDATE public.employee_worked_hours_reports SET status = 'withdrawn' WHERE id = $1 AND status = 'pending'`,
        [report.id],
      )
      const reject = await expectRefused(client, rejectSql, [seed.companyId, report.id, seed.owner])
      const approved = await decide(client, {
        report: report.id,
        actor: seed.member,
        action: 'approve',
        claimedAt: claimed.decided_at,
      })
      const again = await expectRefused(client, rejectSql, [seed.companyId, report.id, seed.owner])
      return { claimed, wrongClaim, someoneElse, withdrawn: withdrawn.rowCount, reject, approved: approved.status, again }
    })
    expect(result.claimed).toMatchObject({ status: 'approving', took_over: false, hours: 7.5, start_time: '08:00:00' })
    expect(result.wrongClaim).toMatch(/EMPLOYEE_WORKED_HOURS_REPORT_IN_PROGRESS/)
    expect(result.someoneElse).toMatch(/EMPLOYEE_WORKED_HOURS_REPORT_IN_PROGRESS/)
    expect(result.withdrawn).toBe(0)
    expect(result.reject).toMatch(/EMPLOYEE_WORKED_HOURS_REPORT_IN_PROGRESS/)
    expect(result.approved).toBe('approved')
    expect(result.again).toMatch(/EMPLOYEE_WORKED_HOURS_REPORT_DECIDED/)
    expect(await statusOf(report.id)).toMatchObject({ status: 'approved', decided_by: seed.member })
  })

  it('a released claim waits again, and a pending report is rejected once', async () => {
    const report = await insertReport()
    const outcome = await runAsServiceRole(async (client) => {
      const claimed = await decide(client, { report: report.id, actor: seed.member, action: 'claim' })
      const released = await decide(client, {
        report: report.id,
        actor: seed.member,
        action: 'release',
        claimedAt: claimed.decided_at,
      })
      const rejected = await decide(client, { report: report.id, actor: seed.owner, action: 'reject' })
      const claimAfter = await expectRefused(
        client,
        `SELECT public.decide_employee_worked_hours_report($1, $2, $3, 'claim')`,
        [seed.companyId, report.id, seed.member],
      )
      return { released: released.status, rejected: rejected.status, claimAfter }
    })
    expect(outcome).toMatchObject({ released: 'pending', rejected: 'rejected' })
    expect(outcome.claimAfter).toMatch(/EMPLOYEE_WORKED_HOURS_REPORT_DECIDED/)
    expect(await statusOf(report.id)).toMatchObject({ status: 'rejected', decided_by: seed.owner })
  })

  it('a claim that takes over a lapsed one says so and is never released', async () => {
    const report = await takenOverReport()
    const outcome = await runAsServiceRole(async (client) => {
      const { rows } = await client.query<{ decided_at: string }>(
        `SELECT decided_at::text AS decided_at FROM public.employee_worked_hours_reports WHERE id = $1`,
        [report.id],
      )
      return expectRefused(
        client,
        `SELECT public.decide_employee_worked_hours_report($1, $2, $3, 'release', $4::timestamptz)`,
        [seed.companyId, report.id, seed.owner, rows[0].decided_at],
      )
    })
    expect(outcome).toMatch(/not released/)
    expect((await statusOf(report.id)).status).toBe('approving')
  })

  it('a taken-over report whose day is not in the calendar as reported is rejected once its claim has lapsed', async () => {
    const report = await takenOverReport()
    // The day is there, but with other hours than reported: not the report's day.
    const other = await insertWorkedDay(report.workDate, 6, '08:00', '14:00')
    try {
      const live = await runAsServiceRole((client) => expectRefused(client, rejectSql, [seed.companyId, report.id, seed.member]))
      expect(live).toMatch(/EMPLOYEE_WORKED_HOURS_REPORT_IN_PROGRESS/)

      await lapseClaim(report.id)
      const rejected = await runAsServiceRole((client) => decide(client, { report: report.id, actor: seed.member, action: 'reject' }))
      expect(rejected).toMatchObject({ status: 'rejected', took_over: true })
      expect(await statusOf(report.id)).toMatchObject({ status: 'rejected', decided_by: seed.member })
    } finally {
      await getPool().query(`DELETE FROM public.salary_worked_days WHERE id = $1`, [other])
    }
  })

  it('a taken-over report whose day is in the calendar as reported is not rejected', async () => {
    const report = await takenOverReport()
    await lapseClaim(report.id)
    const day = await insertWorkedDay(report.workDate, 7.5, '08:00', '16:00')
    try {
      const refused = await runAsServiceRole((client) =>
        expectRefused(client, rejectSql, [seed.companyId, report.id, seed.member]),
      )
      expect(refused).toMatch(/EMPLOYEE_WORKED_HOURS_REPORT_DAY_REGISTERED/)
      expect((await statusOf(report.id)).status).toBe('approving')
    } finally {
      await getPool().query(`DELETE FROM public.salary_worked_days WHERE id = $1`, [day])
    }
  })

  it('a taken-over report without times is not rejected when its hours are on the day, whatever times the day kept', async () => {
    // Approving a report without times keeps the day's stored shift, so the
    // day holds the reported hours under the night shift it already had.
    const report = await takenOverReport(null)
    await lapseClaim(report.id)
    const day = await insertWorkedDay(report.workDate, 7.5, '22:00', '06:00')
    try {
      const refused = await runAsServiceRole((client) =>
        expectRefused(client, rejectSql, [seed.companyId, report.id, seed.member]),
      )
      expect(refused).toMatch(/EMPLOYEE_WORKED_HOURS_REPORT_DAY_REGISTERED/)
      expect((await statusOf(report.id)).status).toBe('approving')
    } finally {
      await getPool().query(`DELETE FROM public.salary_worked_days WHERE id = $1`, [day])
    }
  })

  it('refuses a person who does not write in the company, another company and a direct caller', async () => {
    const report = await insertReport()
    const claimSql = `SELECT public.decide_employee_worked_hours_report($1, $2, $3, 'claim')`
    const outcome = await runAsServiceRole(async (client) => [
      await expectRefused(client, claimSql, [seed.companyId, report.id, seed.viewer]),
      await expectRefused(client, claimSql, [seed.companyId, report.id, seed.employeeUser]),
      await expectRefused(client, claimSql, [seed.otherCompanyId, report.id, seed.otherOwner]),
    ])
    expect(outcome[0]).toMatch(/FORBIDDEN/)
    expect(outcome[1]).toMatch(/FORBIDDEN/)
    expect(outcome[2]).toMatch(/EMPLOYEE_WORKED_HOURS_REPORT_NOT_FOUND/)
    expect((await statusOf(report.id)).status).toBe('pending')

    await expect(getPool().query(claimSql, [seed.companyId, report.id, seed.member])).rejects.toThrow(/FORBIDDEN/)
  })
})
