import { randomUUID } from 'node:crypto'
import { beforeAll, describe, expect, it } from 'vitest'
import type { PoolClient } from 'pg'
import { getPool, runAsServiceRole, withUserContext } from './setup'
import {
  insertAuthUser,
  insertCompanyMember,
  insertPostedJournalEntry,
  seedCompany,
  setActiveCompany,
} from './fixtures'

// pg-real coverage for 20261209233617_employee_worked_hours_reports: the
// hours an employee reports through their own login. Their session reads and
// writes nothing of it (the server does, for them), nor anything else of the
// company; members read the reports of their own company; one report waits
// per employee and day, for a day of the employment; a report is decided
// through decide_employee_worked_hours_report only, as the person deciding,
// never by the person who reported it, with the same claim, takeover and
// reject rules as an absence report's.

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

type Shift = { start: string; end: string; shifts?: Array<{ start_time: string; end_time: string }> } | null

/** 08:00 to 16:00 with half an hour off from 12:00. */
const WITH_BREAK = {
  start: '08:00',
  end: '16:00',
  shifts: [
    { start_time: '08:00:00', end_time: '12:00:00' },
    { start_time: '12:30:00', end_time: '16:00:00' },
  ],
}

const json = (shifts: unknown) => (shifts == null ? null : JSON.stringify(shifts))

async function insertReport(
  workDate: string = freshDate(),
  shift: Shift = { start: '08:00', end: '16:00' },
  by: { employeeId: string; loginId: string; user: string } = {
    employeeId: seed.employeeId,
    loginId: seed.loginId,
    user: seed.employeeUser,
  },
): Promise<{ id: string; workDate: string }> {
  const id = randomUUID()
  await getPool().query(
    `INSERT INTO public.employee_worked_hours_reports
       (id, company_id, employee_id, login_id, requested_by, work_date, hours, start_time, end_time, shifts)
     VALUES ($1, $2, $3, $4, $5, $6, 7.5, $7::time, $8::time, $9::jsonb)`,
    [id, seed.companyId, by.employeeId, by.loginId, by.user, workDate, shift?.start ?? null, shift?.end ?? null, json(shift?.shifts)],
  )
  return { id, workDate }
}

async function insertEmployee(params: {
  companyId: string
  firstName: string
  createdBy: string
  employmentStart?: string
  employmentEnd?: string | null
}): Promise<string> {
  const id = randomUUID()
  await getPool().query(
    `INSERT INTO public.employees
       (id, company_id, user_id, first_name, last_name, personnummer, personnummer_last4, employment_start,
        employment_end, salary_type, hourly_rate, email)
     VALUES ($1, $2, $3, $4, 'Timanställd', $5, '0000', $6, $7, 'hourly', 180, $8)`,
    [
      id,
      params.companyId,
      params.createdBy,
      params.firstName,
      `enc-payload-${id}`,
      params.employmentStart ?? '2026-01-01',
      params.employmentEnd ?? null,
      `${params.firstName.toLowerCase()}-${id}@test.invalid`,
    ],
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
): Promise<{ status: string; decided_at: string; took_over: boolean; hours: number; start_time: string; shifts: unknown }> {
  const { rows } = await client.query<{
    result: { status: string; decided_at: string; took_over: boolean; hours: number; start_time: string; shifts: unknown }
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

async function insertWorkedDay(
  workDate: string,
  hours: number,
  start: string | null,
  end: string | null,
  shifts: unknown = null,
): Promise<string> {
  const { rows } = await getPool().query<{ id: string }>(
    `INSERT INTO public.salary_worked_days (company_id, employee_id, work_date, hours, start_time, end_time, shifts)
     VALUES ($1, $2, $3, $4, $5::time, $6::time, $7::jsonb) RETURNING id`,
    [seed.companyId, seed.employeeId, workDate, hours, start, end, json(shifts)],
  )
  return rows[0].id
}

const rejectSql = `SELECT public.decide_employee_worked_hours_report($1, $2, $3, 'reject')`
const claimSql = `SELECT public.decide_employee_worked_hours_report($1, $2, $3, 'claim')`

/** Every table and view of the public schema with a company_id column. */
async function companyRelations(): Promise<string[]> {
  const { rows } = await getPool().query<{ name: string }>(
    `SELECT c.relname AS name
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public'
        AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
        AND EXISTS (
          SELECT 1 FROM pg_attribute a
           WHERE a.attrelid = c.oid AND a.attname = 'company_id' AND a.attnum > 0 AND NOT a.attisdropped
        )
      ORDER BY 1`,
  )
  return rows.map((r) => r.name)
}

/** The company's rows each relation shows the user's session; -1 where the session may not read it at all. */
async function companyRowsSeenBy(user: string, relations: string[]): Promise<Record<string, number>> {
  return withUserContext(user, async (client) => {
    const seen: Record<string, number> = {}
    for (const name of relations) {
      await client.query('SAVEPOINT sweep')
      try {
        const { rows } = await client.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM public."${name.replace(/"/g, '""')}" WHERE company_id = $1`,
          [seed.companyId],
        )
        seen[name] = rows[0].n
        await client.query('RELEASE SAVEPOINT sweep')
      } catch (err) {
        await client.query('ROLLBACK TO SAVEPOINT sweep')
        if (!/permission denied/i.test((err as Error).message)) throw new Error(`${name}: ${(err as Error).message}`)
        seen[name] = -1
      }
    }
    return seen
  })
}

beforeAll(async () => {
  const pool = getPool()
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
  const employeeId = await insertEmployee({ companyId, firstName: 'Anna', createdBy: owner })
  const loginId = await insertLogin(companyId, employeeId, employeeUser, owner)
  const memberEmployeeId = await insertEmployee({ companyId, firstName: 'Mia', createdBy: owner })
  const memberLoginId = await insertLogin(companyId, memberEmployeeId, member, owner)

  // The rest of the company the employee must not reach: the books, a pay
  // run and a document.
  await insertPostedJournalEntry({ userId: owner, companyId, fiscalPeriodId })
  await pool.query(
    `INSERT INTO public.salary_runs (company_id, user_id, period_year, period_month, payment_date)
     VALUES ($1, $2, 2026, 9, '2026-09-25')`,
    [companyId, owner],
  )
  const documentId = randomUUID()
  await pool.query(
    `INSERT INTO public.document_attachments
       (id, user_id, company_id, file_name, mime_type, file_size_bytes, storage_path, sha256_hash, upload_source)
     VALUES ($1, $2, $3, 'kvitto.pdf', 'application/pdf', 1024, $4, $5, 'file_upload')`,
    [documentId, owner, companyId, `documents/${companyId}/${documentId}.pdf`, 'ab'.repeat(32)],
  )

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
  }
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

  it('a report can say when the break was, held to its own start and end, and that does not change either', async () => {
    const report = await insertReport(undefined, WITH_BREAK)
    const { rows } = await getPool().query(`SELECT shifts FROM public.employee_worked_hours_reports WHERE id = $1`, [report.id])
    expect(rows[0].shifts).toEqual(WITH_BREAK.shifts)

    await expect(insertReport(undefined, { ...WITH_BREAK, end: '17:00' })).rejects.toThrow(/employee_worked_hours_reports_shifts_shape/)
    await expect(insertReport(undefined, { ...WITH_BREAK, shifts: WITH_BREAK.shifts.slice(0, 1) })).rejects.toThrow(
      /employee_worked_hours_reports_shifts_shape/,
    )

    const moved = JSON.stringify([
      { start_time: '08:00:00', end_time: '13:00:00' },
      { start_time: '13:30:00', end_time: '16:00:00' },
    ])
    for (const shifts of [moved, null]) {
      const refused = await runAsServiceRole((client) =>
        expectRefused(client, `UPDATE public.employee_worked_hours_reports SET shifts = $2::jsonb WHERE id = $1`, [report.id, shifts]),
      )
      expect(refused).toMatch(/EMPLOYEE_WORKED_HOURS_REPORT_IMMUTABLE/)
    }
  })

  it('a decision answers the shifts, so approving writes the break where it was', async () => {
    const [withBreak, without] = [await insertReport(undefined, WITH_BREAK), await insertReport()]
    const claims = await runAsServiceRole(async (client) => [
      await decide(client, { report: withBreak.id, actor: seed.member, action: 'claim' }),
      await decide(client, { report: without.id, actor: seed.member, action: 'claim' }),
    ])
    expect(claims[0].shifts).toEqual(WITH_BREAK.shifts)
    expect(claims[1].shifts).toBeNull()
  })

  it('a day is in the calendar as reported only with the same break', async () => {
    // Reported with a break, registered without: another day, so the report can still be rejected.
    const report = await takenOverReport(WITH_BREAK)
    await lapseClaim(report.id)
    const reject = () => runAsServiceRole((client) => expectRefused(client, rejectSql, [seed.companyId, report.id, seed.member]))
    const day = await insertWorkedDay(report.workDate, 7.5, '08:00', '16:00', WITH_BREAK.shifts)
    try {
      expect(await reject()).toMatch(/EMPLOYEE_WORKED_HOURS_REPORT_DAY_REGISTERED/)
      await getPool().query(`UPDATE public.salary_worked_days SET shifts = NULL WHERE id = $1`, [day])
      const rejected = await runAsServiceRole((client) => decide(client, { report: report.id, actor: seed.member, action: 'reject' }))
      expect(rejected.status).toBe('rejected')
    } finally {
      await getPool().query(`DELETE FROM public.salary_worked_days WHERE id = $1`, [day])
    }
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

  it("the approval's write of the day goes through only while its claim is the report's", async () => {
    const report = await insertReport()
    const claimTime = async () =>
      (
        await getPool().query<{ t: string }>(
          `SELECT decided_at::text AS t FROM public.employee_worked_hours_reports WHERE id = $1`,
          [report.id],
        )
      ).rows[0].t
    /**
     * The member's own write of a day, as the approval sends it: on their
     * session, with the claim header PostgREST hands over as request.headers.
     * Rolled back either way.
     */
    const write = (claimedAt: string | null, workDate = report.workDate) =>
      withUserContext(seed.member, async (client) => {
        if (claimedAt !== null) {
          await client.query(`SELECT set_config('request.headers', $1, true)`, [
            JSON.stringify({ 'x-accounted-worked-hours-claim': `${report.id} ${claimedAt}` }),
          ])
        }
        await client.query('SAVEPOINT w')
        try {
          await client.query(
            `INSERT INTO public.salary_worked_days (company_id, employee_id, work_date, hours)
             VALUES ($1, $2, $3, 7.5)
             ON CONFLICT (employee_id, work_date) DO UPDATE SET hours = EXCLUDED.hours`,
            [seed.companyId, seed.employeeId, workDate],
          )
          return 'written'
        } catch (err) {
          await client.query('ROLLBACK TO SAVEPOINT w')
          return (err as Error).message
        }
      })

    await runAsServiceRole((client) => decide(client, { report: report.id, actor: seed.member, action: 'claim' }))
    const first = await claimTime()
    expect(await write(first)).toBe('written')
    // Not the report's day, and not a claim of the report: refused.
    expect(await write(first, freshDate())).toMatch(/EMPLOYEE_WORKED_HOURS_REPORT_CLAIM_LOST/)
    expect(await write('2026-01-01 00:00:00+00')).toMatch(/EMPLOYEE_WORKED_HOURS_REPORT_CLAIM_LOST/)

    // The claim lapses: its write, however late, is refused, and still after a colleague takes it over.
    await lapseClaim(report.id)
    const lapsed = await claimTime()
    expect(await write(lapsed)).toMatch(/EMPLOYEE_WORKED_HOURS_REPORT_CLAIM_LOST/)
    const retaken = await runAsServiceRole((client) => decide(client, { report: report.id, actor: seed.owner, action: 'claim' }))
    expect(retaken.took_over).toBe(true)
    expect(await write(lapsed)).toMatch(/EMPLOYEE_WORKED_HOURS_REPORT_CLAIM_LOST/)
    const second = await claimTime()
    expect(await write(second)).toBe('written')

    // The takeover lapses too and the report is rejected (its day is not in the calendar): no claim writes it any more.
    await lapseClaim(report.id)
    const lapsedAgain = await claimTime()
    const rejected = await runAsServiceRole((client) => decide(client, { report: report.id, actor: seed.member, action: 'reject' }))
    expect(rejected.status).toBe('rejected')
    expect(await write(lapsedAgain)).toMatch(/EMPLOYEE_WORKED_HOURS_REPORT_CLAIM_LOST/)

    // A write without the header, the calendar's own, is not touched, even
    // when the request's headers do not parse.
    expect(await write(null)).toBe('written')
    const unparsed = await withUserContext(seed.member, async (client) => {
      await client.query(`SELECT set_config('request.headers', 'not json', true)`)
      await client.query(
        `INSERT INTO public.salary_worked_days (company_id, employee_id, work_date, hours) VALUES ($1, $2, $3, 4)`,
        [seed.companyId, seed.employeeId, freshDate()],
      )
      return 'written'
    })
    expect(unparsed).toBe('written')
  })

  it('a claim is not released while the reported day is in the calendar: the report is approved instead', async () => {
    const report = await insertReport()
    const claimed = await runAsServiceRole((client) => decide(client, { report: report.id, actor: seed.member, action: 'claim' }))
    // A write of this claim that was still under way when the server read the calendar.
    const day = await insertWorkedDay(report.workDate, 7.5, '08:00', '16:00')
    try {
      const refused = await runAsServiceRole((client) =>
        expectRefused(
          client,
          `SELECT public.decide_employee_worked_hours_report($1, $2, $3, 'release', $4::timestamptz)`,
          [seed.companyId, report.id, seed.member, claimed.decided_at],
        ),
      )
      expect(refused).toMatch(/EMPLOYEE_WORKED_HOURS_REPORT_DAY_REGISTERED/)
      expect((await statusOf(report.id)).status).toBe('approving')
      const approved = await runAsServiceRole((client) =>
        decide(client, { report: report.id, actor: seed.member, action: 'approve', claimedAt: claimed.decided_at }),
      )
      expect(approved.status).toBe('approved')
    } finally {
      await getPool().query(`DELETE FROM public.salary_worked_days WHERE id = $1`, [day])
    }
  })

  it('the employee reads nothing in any table or view of the company, and no membership check names the company', async () => {
    // The employee's own payroll rows are there too: a report and an approved day.
    await insertReport()
    const day = await insertWorkedDay(freshDate(), 8, null, null)
    await getPool().query(
      `INSERT INTO storage.buckets (id, name, public) VALUES ('documents', 'documents', false) ON CONFLICT (id) DO NOTHING`,
    )
    // Real Supabase grants this; the bare image may not, and a missing grant would prove nothing.
    await getPool().query(`GRANT SELECT ON storage.objects TO authenticated`).catch(() => {})
    const objectName = `documents/${seed.companyId}/${seed.owner}/1700000000000_kvitto.pdf`
    await getPool().query(`INSERT INTO storage.objects (bucket_id, name) VALUES ('documents', $1)`, [objectName])
    try {
      const relations = await companyRelations()
      expect(relations.length).toBeGreaterThan(100)

      // A member sees the seeded payroll, books and documents, so the zeros below are real.
      const member = await companyRowsSeenBy(seed.owner, relations)
      for (const table of [
        'employees',
        'employee_logins',
        'employee_worked_hours_reports',
        'salary_worked_days',
        'salary_runs',
        'journal_entries',
        'document_attachments',
        'company_members',
        'fiscal_periods',
      ]) {
        expect(member[table], table).toBeGreaterThan(0)
      }

      const employee = await companyRowsSeenBy(seed.employeeUser, relations)
      expect(Object.entries(employee).filter(([, n]) => n > 0)).toEqual([])

      const outside = await withUserContext(seed.employeeUser, async (client) => {
        const { rows } = await client.query<{
          company: number
          objects: number
          active: string | null
          companies: number
          can_write: boolean
          can_write_company: boolean
          has_login: boolean
        }>(
          `SELECT (SELECT count(*)::int FROM public.companies WHERE id = $1) AS company,
                  (SELECT count(*)::int FROM storage.objects WHERE name = $2) AS objects,
                  public.current_active_company_id() AS active,
                  (SELECT count(*)::int FROM public.user_company_ids()) AS companies,
                  public.current_user_can_write() AS can_write,
                  public.caller_can_write_company($1) AS can_write_company,
                  public.caller_has_employee_login() AS has_login`,
          [seed.companyId, objectName],
        )
        return rows[0]
      })
      expect(outside).toEqual({
        company: 0,
        objects: 0,
        active: null,
        companies: 0,
        can_write: false,
        can_write_company: false,
        // The one thing the login gives: the middleware sends them to /anstalld.
        has_login: true,
      })
    } finally {
      await getPool().query(`DELETE FROM storage.objects WHERE bucket_id = 'documents' AND name = $1`, [objectName])
      await getPool().query(`DELETE FROM public.salary_worked_days WHERE id = $1`, [day])
    }
  })

  it('a writer of the company who reported hours through their own employee login decides none of them', async () => {
    const report = await insertReport(undefined, undefined, {
      employeeId: seed.memberEmployeeId,
      loginId: seed.memberLoginId,
      user: seed.member,
    })
    const refused = await runAsServiceRole(async (client) => ({
      claim: await expectRefused(client, claimSql, [seed.companyId, report.id, seed.member]),
      reject: await expectRefused(client, rejectSql, [seed.companyId, report.id, seed.member]),
    }))
    expect(refused.claim).toMatch(/EMPLOYEE_WORKED_HOURS_REPORT_OWN/)
    expect(refused.reject).toMatch(/EMPLOYEE_WORKED_HOURS_REPORT_OWN/)
    expect(await statusOf(report.id)).toMatchObject({ status: 'pending', decided_by: null })

    // Another writer of the company decides it.
    const claimed = await runAsServiceRole((client) => decide(client, { report: report.id, actor: seed.owner, action: 'claim' }))
    expect(claimed.status).toBe('approving')
  })

  it('an invoicer reads no report and decides none', async () => {
    const report = await insertReport()
    const seen = await withUserContext(seed.invoicer, async (client) => {
      const { rows } = await client.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM public.employee_worked_hours_reports WHERE company_id = $1`,
        [seed.companyId],
      )
      return rows[0].n
    })
    expect(seen).toBe(0)
    const refused = await runAsServiceRole((client) => expectRefused(client, claimSql, [seed.companyId, report.id, seed.invoicer]))
    expect(refused).toMatch(/FORBIDDEN/)
  })

  it('a waiting report whose day the employment no longer holds is not approved, and can be rejected', async () => {
    const user = await insertAuthUser()
    const employeeId = await insertEmployee({ companyId: seed.companyId, firstName: 'Sara', createdBy: seed.owner })
    const loginId = await insertLogin(seed.companyId, employeeId, user, seed.owner)
    const report = await insertReport('2026-11-20', null, { employeeId, loginId, user })
    // The employer enters an end date before the reported day, after it was reported.
    await getPool().query(`UPDATE public.employees SET employment_end = '2026-11-15' WHERE id = $1`, [employeeId])

    const refused = await runAsServiceRole((client) => expectRefused(client, claimSql, [seed.companyId, report.id, seed.owner]))
    expect(refused).toMatch(/EMPLOYEE_WORKED_HOURS_REPORT_DAY_NOT_EMPLOYED/)
    expect((await statusOf(report.id)).status).toBe('pending')

    const rejected = await runAsServiceRole((client) => decide(client, { report: report.id, actor: seed.owner, action: 'reject' }))
    expect(rejected.status).toBe('rejected')
  })

  it('a report is for a day of the employment; an employee made inactive loses the login and the reports stay', async () => {
    const leaverUser = await insertAuthUser()
    const leaverId = await insertEmployee({
      companyId: seed.companyId,
      firstName: 'Lars',
      createdBy: seed.owner,
      employmentStart: '2026-03-01',
      employmentEnd: '2026-06-30',
    })
    const leaverLogin = await insertLogin(seed.companyId, leaverId, leaverUser, seed.owner)
    const insert = (workDate: string) =>
      runAsServiceRole((client) =>
        client.query(
          `INSERT INTO public.employee_worked_hours_reports
             (company_id, employee_id, login_id, requested_by, work_date, hours)
           VALUES ($1, $2, $3, $4, $5, 8) RETURNING id`,
          [seed.companyId, leaverId, leaverLogin, leaverUser, workDate],
        ),
      )
    await expect(insert('2026-02-28')).rejects.toThrow(/EMPLOYEE_WORKED_HOURS_REPORT_OUTSIDE_EMPLOYMENT/)
    await expect(insert('2026-07-01')).rejects.toThrow(/EMPLOYEE_WORKED_HOURS_REPORT_OUTSIDE_EMPLOYMENT/)
    const first = await insert('2026-03-01')
    const last = await insert('2026-06-30')
    const ids = [first.rows[0].id, last.rows[0].id]

    await getPool().query(`UPDATE public.employees SET is_active = false WHERE id = $1`, [leaverId])
    const { rows: logins } = await getPool().query<{ revoked: boolean }>(
      `SELECT revoked_at IS NOT NULL AS revoked FROM public.employee_logins WHERE id = $1`,
      [leaverLogin],
    )
    expect(logins).toEqual([{ revoked: true }])
    const hasLogin = await withUserContext(leaverUser, async (client) => {
      const { rows } = await client.query<{ ok: boolean }>(`SELECT public.caller_has_employee_login() AS ok`)
      return rows[0].ok
    })
    expect(hasLogin).toBe(false)
    const { rows: kept } = await getPool().query<{ status: string }>(
      `SELECT status FROM public.employee_worked_hours_reports WHERE id = ANY($1::uuid[])`,
      [ids],
    )
    expect(kept).toEqual([{ status: 'pending' }, { status: 'pending' }])
  })
})
