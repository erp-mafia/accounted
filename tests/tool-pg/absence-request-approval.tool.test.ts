/**
 * Approving the absence an employee reported (decideAbsenceRequest,
 * lib/salary/absence-requests.ts), over a real PostgREST and Postgres. The
 * days' write names the approval's claim in a request header, and the
 * database lets it through only while that claim is still the request's: a
 * write that stalled until its claim lapsed, a colleague took the request
 * over and then rejected it writes no day, however late it arrives. That the
 * header reaches the database is PostgREST's answer; a mock cannot vouch for
 * it.
 */
import { randomUUID } from 'node:crypto'
import { beforeAll, describe, expect, it } from 'vitest'
import { decideAbsenceRequest } from '@/lib/salary/absence-requests'
import { insertAuthUser, insertCompanyMember, seedCompany } from '@/tests/pg/fixtures'
import { getPool, runAsServiceRole } from '@/tests/pg/setup'
import { createToolPgClient } from './client'
import { serviceRpcOnPg } from './service-rpc'

describe('approving an absence report over a real PostgREST', () => {
  const service = serviceRpcOnPg('decide_employee_absence_request')
  let companyId: string
  let ownerId: string
  let colleagueId: string
  let employeeId: string
  let employeeUser: string
  let loginId: string

  beforeAll(async () => {
    const seed = await seedCompany()
    companyId = seed.companyId
    ownerId = seed.userId
    colleagueId = await insertAuthUser()
    await insertCompanyMember({ companyId, userId: colleagueId, role: 'member' })
    employeeUser = await insertAuthUser()
    employeeId = randomUUID()
    loginId = randomUUID()
    await getPool().query(
      `INSERT INTO public.employees
         (id, company_id, user_id, first_name, last_name, personnummer, personnummer_last4, employment_start,
          monthly_salary, email)
       VALUES ($1, $2, $3, 'Anna', 'Anställd', $4, '0000', '2026-01-01', 30000, $5)`,
      [employeeId, companyId, ownerId, `enc-payload-${employeeId}`, `anna-${employeeId}@test.invalid`],
    )
    await getPool().query(
      `INSERT INTO public.employee_logins (id, company_id, employee_id, email, user_id, invited_by, accepted_at)
       VALUES ($1, $2, $3, $4, $5, $6, now())`,
      [loginId, companyId, employeeId, `login-${loginId}@test.invalid`, employeeUser, ownerId],
    )
  })

  /** Sick leave the employee reported for a weekday range. */
  async function request(from: string, to: string): Promise<string> {
    const id = randomUUID()
    await getPool().query(
      `INSERT INTO public.employee_absence_requests
         (id, company_id, employee_id, login_id, requested_by, date_from, date_to, absence_type, hours_per_day)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'sick', 8)`,
      [id, companyId, employeeId, loginId, employeeUser, from, to],
    )
    return id
  }

  async function calendarDays(from: string, to: string): Promise<string[]> {
    const { rows } = await getPool().query<{ absence_date: string }>(
      `SELECT absence_date::text FROM public.salary_absence_days
        WHERE employee_id = $1 AND absence_type = 'sick' AND absence_date BETWEEN $2 AND $3
        ORDER BY 1`,
      [employeeId, from, to],
    )
    return rows.map((r) => r.absence_date)
  }

  async function statusOf(id: string): Promise<string> {
    const { rows } = await getPool().query<{ status: string }>(
      `SELECT status FROM public.employee_absence_requests WHERE id = $1`,
      [id],
    )
    return rows[0].status
  }

  /** Two minutes and more since the request's current claim: it has lapsed. */
  async function lapse(id: string): Promise<void> {
    await getPool().query(
      `UPDATE public.employee_absence_requests SET decided_at = decided_at - interval '3 minutes' WHERE id = $1`,
      [id],
    )
  }

  /** A colleague's step on the request, on the service role, as their own decision would take it. */
  async function colleagueStep(id: string, action: 'claim' | 'reject'): Promise<void> {
    await runAsServiceRole((pg) =>
      pg.query(`SELECT public.decide_employee_absence_request($1, $2, $3, $4)`, [companyId, id, colleagueId, action]),
    )
  }

  /** A member session whose write of the days waits until `meanwhile` has run. */
  function stalledUntil(meanwhile: () => Promise<unknown>) {
    const state = { stalled: false }
    const client = createToolPgClient({
      beforeRequest: async (method, url) => {
        if (!state.stalled && method === 'POST' && new URL(url).pathname === '/salary_absence_days') {
          state.stalled = true
          await meanwhile()
        }
      },
    })
    return { client, state }
  }

  const approve = (member: ReturnType<typeof createToolPgClient>, requestId: string) =>
    decideAbsenceRequest(member, service, { companyId, requestId, decision: 'approve', userId: ownerId })

  it('a write that stalled until its request was taken over and rejected writes no day', async () => {
    const requestId = await request('2026-11-02', '2026-11-03')
    // The approval stalls between its claim and its write. Meanwhile the
    // claim lapses and a colleague takes the request over; that claim lapses
    // too, and the colleague rejects the request, none of whose days is in
    // the calendar yet.
    const { client, state } = stalledUntil(async () => {
      await lapse(requestId)
      await colleagueStep(requestId, 'claim')
      await lapse(requestId)
      await colleagueStep(requestId, 'reject')
    })

    const result = await approve(client, requestId)

    expect(state.stalled).toBe(true)
    expect(result).toMatchObject({ ok: false, code: 'EMPLOYEE_ABSENCE_REQUEST_IN_PROGRESS' })
    expect(await statusOf(requestId)).toBe('rejected')
    // A rejected request keeps no day.
    expect(await calendarDays('2026-11-02', '2026-11-03')).toEqual([])
  })

  it('an approval whose claim holds writes the days and approves the request', async () => {
    const requestId = await request('2026-11-09', '2026-11-10')

    const result = await approve(createToolPgClient(), requestId)

    expect(result).toEqual({ ok: true, data: { id: requestId, status: 'approved', days_registered: 2 } })
    expect(await statusOf(requestId)).toBe('approved')
    expect(await calendarDays('2026-11-09', '2026-11-10')).toEqual(['2026-11-09', '2026-11-10'])
  })
})
