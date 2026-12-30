/**
 * The employee's worked-hours doors: GET and POST
 * /api/account/employments/[id]/worked-hours and DELETE .../[reportId].
 * Every call resolves the employment from the signed-in user id first: an id
 * that is another person's (or another company's) answers 404 and reaches
 * nothing; what follows is pinned to the resolved link and the same user.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextResponse } from 'next/server'
import { createMockRequest, parseJsonResponse } from '@/tests/helpers'

const service = { tag: 'service-client' }
const requireAuthMock = vi.fn()
vi.mock('@/lib/auth/require-auth', () => ({
  requireAuth: (...args: unknown[]) => requireAuthMock(...args),
}))
vi.mock('@/lib/supabase/server', () => ({
  createServiceClient: vi.fn(() => service),
}))
const resolveMock = vi.fn()
vi.mock('@/lib/salary/employee-logins', () => ({
  resolveEmploymentForUser: (...args: unknown[]) => resolveMock(...args),
}))
const listMock = vi.fn()
const createMock = vi.fn()
const withdrawMock = vi.fn()
const premiumRulesMock = vi.fn()
vi.mock('@/lib/salary/worked-hours-reports', () => ({
  listOwnWorkedHoursReports: (...args: unknown[]) => listMock(...args),
  createWorkedHoursReport: (...args: unknown[]) => createMock(...args),
  withdrawWorkedHoursReport: (...args: unknown[]) => withdrawMock(...args),
  ownPremiumRules: (...args: unknown[]) => premiumRulesMock(...args),
}))

import { GET, POST } from '../route'
import { DELETE } from '../[reportId]/route'

const LOGIN_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const REPORT_ID = 'ffffffff-ffff-4fff-8fff-ffffffffffff'
const employment = { id: LOGIN_ID, companyId: 'company-1', employeeId: 'emp-1' }
const params = { params: Promise.resolve({ id: LOGIN_ID }) }
const withdrawParams = { params: Promise.resolve({ id: LOGIN_ID, reportId: REPORT_ID }) }
const url = `/api/account/employments/${LOGIN_ID}/worked-hours`
const body = { work_date: '2026-12-07', hours: 7.5, start_time: '08:00', end_time: '16:00', note: 'Inventering' }

const unauthorized = {
  user: null,
  supabase: {},
  error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
}

describe('employee worked-hours doors', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    requireAuthMock.mockResolvedValue({ user: { id: 'user-1', email: 'anna@example.se' }, supabase: {} })
    resolveMock.mockResolvedValue({ ok: true, data: employment })
    premiumRulesMock.mockResolvedValue([])
  })

  it('return 401 without a session and resolve nothing', async () => {
    requireAuthMock.mockResolvedValue(unauthorized)
    expect((await GET(createMockRequest(url), params)).status).toBe(401)
    expect((await POST(createMockRequest(url, { method: 'POST', body }), params)).status).toBe(401)
    expect((await DELETE(createMockRequest(`${url}/${REPORT_ID}`, { method: 'DELETE' }), withdrawParams)).status).toBe(401)
    expect(resolveMock).not.toHaveBeenCalled()
  })

  it('answer 404 for an employment of another person, and read or write nothing', async () => {
    resolveMock.mockResolvedValue({ ok: true, data: null })
    const listed = await parseJsonResponse<{ error: { code: string } }>(await GET(createMockRequest(url), params))
    expect(listed.status).toBe(404)
    expect(listed.body.error.code).toBe('EMPLOYMENT_NOT_FOUND')
    expect((await POST(createMockRequest(url, { method: 'POST', body }), params)).status).toBe(404)
    expect((await DELETE(createMockRequest(`${url}/${REPORT_ID}`, { method: 'DELETE' }), withdrawParams)).status).toBe(404)
    expect(resolveMock).toHaveBeenCalledWith(service, 'user-1', LOGIN_ID)
    expect(listMock).not.toHaveBeenCalled()
    expect(createMock).not.toHaveBeenCalled()
    expect(withdrawMock).not.toHaveBeenCalled()
  })

  it('answer 404 for an id that is not an id at all', async () => {
    const response = await GET(createMockRequest('/api/account/employments/x/worked-hours'), {
      params: Promise.resolve({ id: 'x' }),
    })
    expect(response.status).toBe(404)
    expect(resolveMock).not.toHaveBeenCalled()
  })

  it('return 400 for a report without hours, with hours past 24, a bad time, half a shift or a day that does not exist', async () => {
    const { hours: _omitted, ...withoutHours } = body
    for (const bad of [
      withoutHours,
      { ...body, work_date: '2026-02-30' },
      { ...body, hours: 0 },
      { ...body, hours: 24.5 },
      { ...body, start_time: '25:00' },
      { ...body, end_time: null },
      // The second shift starts before the first is over.
      { work_date: '2026-12-07', hours: 7.5, shifts: [{ start_time: '08:00', end_time: '12:00' }, { start_time: '11:30', end_time: '16:00' }] },
      { work_date: '2026-12-07', hours: 7.5, shifts: [{ start_time: 'x', end_time: '12:00' }, { start_time: '12:30', end_time: '16:00' }] },
    ]) {
      expect((await POST(createMockRequest(url, { method: 'POST', body: bad }), params)).status).toBe(400)
    }
    expect(createMock).not.toHaveBeenCalled()
  })

  it('list what the person reported, pinned to the resolved link and their user id', async () => {
    listMock.mockResolvedValue({ ok: true, data: [{ id: REPORT_ID }] })
    const { status, body: out } = await parseJsonResponse<{ data: unknown[] }>(await GET(createMockRequest(url), params))
    expect(status).toBe(200)
    expect(out.data).toHaveLength(1)
    expect(listMock).toHaveBeenCalledWith(service, employment, 'user-1')
  })

  it('list the premium rules that pay the person, which say when the page asks about a break', async () => {
    listMock.mockResolvedValue({ ok: true, data: [] })
    premiumRulesMock.mockResolvedValue([{ id: 'rule-1', sek_per_hour: 50 }])
    const { body: out } = await parseJsonResponse<{ premium_rules: unknown[] }>(await GET(createMockRequest(url), params))
    expect(out.premium_rules).toEqual([{ id: 'rule-1', sek_per_hour: 50 }])
    expect(premiumRulesMock).toHaveBeenCalledWith(service, employment)
  })

  it('report the hours of a day as a pending report', async () => {
    createMock.mockResolvedValue({ ok: true, data: { id: REPORT_ID, status: 'pending' } })
    const response = await POST(createMockRequest(url, { method: 'POST', body }), params)
    expect(response.status).toBe(201)
    expect(createMock).toHaveBeenCalledWith(service, employment, 'user-1', body)
  })

  it('take a day with a break as its two shifts', async () => {
    createMock.mockResolvedValue({ ok: true, data: { id: REPORT_ID, status: 'pending' } })
    const shifts = [{ start_time: '08:00', end_time: '12:00' }, { start_time: '12:30', end_time: '16:00' }]
    const day = { work_date: '2026-12-07', hours: 7.5, shifts, note: null }
    expect((await POST(createMockRequest(url, { method: 'POST', body: day }), params)).status).toBe(201)
    expect(createMock).toHaveBeenCalledWith(service, employment, 'user-1', day)
  })

  it('pass on a refusal from the service', async () => {
    createMock.mockResolvedValue({ ok: false, code: 'EMPLOYEE_WORKED_HOURS_REPORT_DUPLICATE' })
    const { status, body: out } = await parseJsonResponse<{ error: { code: string } }>(
      await POST(createMockRequest(url, { method: 'POST', body }), params),
    )
    expect(status).toBe(409)
    expect(out.error.code).toBe('EMPLOYEE_WORKED_HOURS_REPORT_DUPLICATE')
  })

  it('withdraw a waiting report, and answer 409 for a handled one', async () => {
    withdrawMock.mockResolvedValueOnce({ ok: true, data: { id: REPORT_ID } })
    const done = await DELETE(createMockRequest(`${url}/${REPORT_ID}`, { method: 'DELETE' }), withdrawParams)
    expect(done.status).toBe(200)
    expect(withdrawMock).toHaveBeenCalledWith(service, employment, 'user-1', REPORT_ID)

    withdrawMock.mockResolvedValueOnce({ ok: false, code: 'EMPLOYEE_WORKED_HOURS_REPORT_DECIDED' })
    const decided = await DELETE(createMockRequest(`${url}/${REPORT_ID}`, { method: 'DELETE' }), withdrawParams)
    expect(decided.status).toBe(409)
  })
})
