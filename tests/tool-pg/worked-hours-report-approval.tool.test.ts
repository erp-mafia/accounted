/**
 * Approving the hours an employee reported for one day
 * (decideWorkedHoursReport, lib/salary/worked-hours-reports.ts), over a real
 * PostgREST and Postgres. The day is merged with what the calendar holds: the
 * reported hours always, the reported shift and note when given, and
 * otherwise the day's own. The approval names only what the report gives in
 * its upsert (upsertWorkedDays keepOmitted), so that merge happens inside
 * the statement: a colleague's edit of the day landing between the
 * approval's read of the day and its write is kept, not overwritten with
 * what the approval read. The write names its claim in a request header, and
 * the database refuses it once a colleague has taken the claim over. What an
 * upsert's column list does on conflict, and that a header reaches the
 * database, are PostgREST's answers; a mock cannot vouch for them.
 */
import { randomUUID } from 'node:crypto'
import type { SupabaseClient } from '@supabase/supabase-js'
import { beforeAll, describe, expect, it } from 'vitest'
import { decideWorkedHoursReport } from '@/lib/salary/worked-hours-reports'
import { insertAuthUser, seedCompany } from '@/tests/pg/fixtures'
import { getPool, runAsServiceRole } from '@/tests/pg/setup'
import { createToolPgClient } from './client'

/**
 * The decision's service client, its one function run on the pg harness's
 * service role: production's auth.role() reads the role PostgREST puts in
 * request.jwt.claims, while this image's reads only request.jwt.claim.role,
 * which PostgREST no longer sets, so a server-only function refuses every
 * call made over PostgREST here. The claim protocol has its own pg-real
 * suite; the day is read and written over PostgREST, on the member client.
 */
const decisionService = {
  rpc: async (fn: string, args: Record<string, unknown>) => {
    if (fn !== 'decide_employee_worked_hours_report') throw new Error(`unexpected function ${fn}`)
    try {
      const data = await runAsServiceRole(async (pg) => {
        const { rows } = await pg.query<{ result: unknown }>(
          `SELECT public.decide_employee_worked_hours_report($1, $2, $3, $4, $5::timestamptz, $6) AS result`,
          [args.p_company_id, args.p_report_id, args.p_actor, args.p_action, args.p_claimed_at, args.p_note],
        )
        return rows[0].result
      })
      return { data, error: null }
    } catch (err) {
      return { data: null, error: { message: (err as Error).message } }
    }
  },
} as unknown as SupabaseClient

describe('approving a worked-hours report over a real PostgREST', () => {
  const service = decisionService
  let companyId: string
  let ownerId: string
  let employeeId: string
  let employeeUser: string
  let loginId: string

  beforeAll(async () => {
    const seed = await seedCompany()
    companyId = seed.companyId
    ownerId = seed.userId
    employeeUser = await insertAuthUser()
    employeeId = randomUUID()
    loginId = randomUUID()
    await getPool().query(
      `INSERT INTO public.employees
         (id, company_id, user_id, first_name, last_name, personnummer, personnummer_last4, employment_start,
          salary_type, hourly_rate, email)
       VALUES ($1, $2, $3, 'Anna', 'Timanställd', $4, '0000', '2026-01-01', 'hourly', 180, $5)`,
      [employeeId, companyId, ownerId, `enc-payload-${employeeId}`, `anna-${employeeId}@test.invalid`],
    )
    await getPool().query(
      `INSERT INTO public.employee_logins (id, company_id, employee_id, email, user_id, invited_by, accepted_at)
       VALUES ($1, $2, $3, $4, $5, $6, now())`,
      [loginId, companyId, employeeId, `login-${loginId}@test.invalid`, employeeUser, ownerId],
    )
  })

  async function report(workDate: string, given: { start?: string; end?: string; note?: string } = {}): Promise<string> {
    const id = randomUUID()
    await getPool().query(
      `INSERT INTO public.employee_worked_hours_reports
         (id, company_id, employee_id, login_id, requested_by, work_date, hours, start_time, end_time, note)
       VALUES ($1, $2, $3, $4, $5, $6, 7.5, $7::time, $8::time, $9)`,
      [id, companyId, employeeId, loginId, employeeUser, workDate, given.start ?? null, given.end ?? null, given.note ?? null],
    )
    return id
  }

  async function calendarDay(workDate: string, values: { start: string; end: string; notes: string }): Promise<void> {
    await getPool().query(
      `INSERT INTO public.salary_worked_days (company_id, employee_id, work_date, hours, start_time, end_time, notes)
       VALUES ($1, $2, $3, 6, $4::time, $5::time, $6)`,
      [companyId, employeeId, workDate, values.start, values.end, values.notes],
    )
  }

  async function storedDay(workDate: string) {
    const { rows } = await getPool().query<{ hours: string; start_time: string | null; end_time: string | null; notes: string | null }>(
      `SELECT hours, start_time::text, end_time::text, notes FROM public.salary_worked_days WHERE employee_id = $1 AND work_date = $2`,
      [employeeId, workDate],
    )
    return rows.map((r) => ({ ...r, hours: Number(r.hours) }))
  }

  /** A member session whose upsert of the day waits until a colleague's edit of the same day has landed. */
  function overtakenBy(edit: () => Promise<unknown>) {
    const state = { edited: false }
    const client = createToolPgClient({
      beforeRequest: async (method, url) => {
        if (!state.edited && method === 'POST' && new URL(url).pathname === '/salary_worked_days') {
          state.edited = true
          await edit()
        }
      },
    })
    return { client, state }
  }

  const approve = (member: ReturnType<typeof createToolPgClient>, reportId: string) =>
    decideWorkedHoursReport(member, service, { companyId, reportId, decision: 'approve', userId: ownerId })

  it("a report without times or note keeps a colleague's edit of the day made between the approval's read and its write", async () => {
    const workDate = '2026-11-03'
    await calendarDay(workDate, { start: '22:00', end: '06:00', notes: 'Nattpass' })
    const reportId = await report(workDate)
    const { client, state } = overtakenBy(() =>
      getPool().query(
        `UPDATE public.salary_worked_days SET start_time = '20:00', end_time = '04:00', notes = 'Flyttat pass'
          WHERE employee_id = $1 AND work_date = $2`,
        [employeeId, workDate],
      ),
    )

    const result = await approve(client, reportId)

    expect(result).toEqual({ ok: true, data: { id: reportId, status: 'approved', days_registered: 1 } })
    expect(state.edited).toBe(true)
    expect(await storedDay(workDate)).toEqual([
      { hours: 7.5, start_time: '20:00:00', end_time: '04:00:00', notes: 'Flyttat pass' },
    ])
  })

  it("a report with a shift and a note writes them over the day's own, and the hours always", async () => {
    const workDate = '2026-11-04'
    await calendarDay(workDate, { start: '22:00', end: '06:00', notes: 'Nattpass' })
    const reportId = await report(workDate, { start: '08:00', end: '16:00', note: 'Inventering' })

    const result = await approve(createToolPgClient(), reportId)

    expect(result).toMatchObject({ ok: true, data: { status: 'approved' } })
    expect(await storedDay(workDate)).toEqual([
      { hours: 7.5, start_time: '08:00:00', end_time: '16:00:00', notes: 'Inventering' },
    ])
  })

  it('a write whose claim a colleague took over before it reached the database writes nothing', async () => {
    const workDate = '2026-11-06'
    await calendarDay(workDate, { start: '22:00', end: '06:00', notes: 'Nattpass' })
    const reportId = await report(workDate, { start: '08:00', end: '16:00' })
    // The approval stalls between its claim and its write; meanwhile the claim
    // lapses and a colleague takes it over (a new claim time).
    const { client, state } = overtakenBy(() =>
      getPool().query(
        `UPDATE public.employee_worked_hours_reports
            SET decided_at = decided_at + interval '1 second', taken_over_at = now()
          WHERE id = $1`,
        [reportId],
      ),
    )

    const result = await approve(client, reportId)

    expect(state.edited).toBe(true)
    expect(result).toMatchObject({ ok: false, code: 'EMPLOYEE_WORKED_HOURS_REPORT_IN_PROGRESS' })
    expect(await storedDay(workDate)).toEqual([{ hours: 6, start_time: '22:00:00', end_time: '06:00:00', notes: 'Nattpass' }])
    const { rows } = await getPool().query<{ status: string }>(
      `SELECT status FROM public.employee_worked_hours_reports WHERE id = $1`,
      [reportId],
    )
    expect(rows).toEqual([{ status: 'approving' }])
  })

  it('a report for a date with no day yet makes one with the reported hours and no shift or note', async () => {
    const workDate = '2026-11-05'
    const reportId = await report(workDate)

    const result = await approve(createToolPgClient(), reportId)

    expect(result).toMatchObject({ ok: true, data: { status: 'approved' } })
    expect(await storedDay(workDate)).toEqual([{ hours: 7.5, start_time: null, end_time: null, notes: null }])
  })
})
