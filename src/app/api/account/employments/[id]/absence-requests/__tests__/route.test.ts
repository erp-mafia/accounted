/**
 * The employee's absence doors: GET and POST
 * /api/account/employments/[id]/absence-requests and DELETE .../[requestId].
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
vi.mock('@/lib/salary/absence-requests', () => ({
  listOwnAbsenceRequests: (...args: unknown[]) => listMock(...args),
  createAbsenceRequest: (...args: unknown[]) => createMock(...args),
  withdrawAbsenceRequest: (...args: unknown[]) => withdrawMock(...args),
}))

import { GET, POST } from '../route'
import { DELETE } from '../[requestId]/route'

const LOGIN_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const REQUEST_ID = 'ffffffff-ffff-4fff-8fff-ffffffffffff'
const employment = { id: LOGIN_ID, companyId: 'company-1', employeeId: 'emp-1' }
const params = { params: Promise.resolve({ id: LOGIN_ID }) }
const withdrawParams = { params: Promise.resolve({ id: LOGIN_ID, requestId: REQUEST_ID }) }
const url = `/api/account/employments/${LOGIN_ID}/absence-requests`
const body = { date_from: '2026-12-07', date_to: '2026-12-08', absence_type: 'sick', note: 'Feber' }

const unauthorized = {
  user: null,
  supabase: {},
  error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
}

describe('employee absence doors', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    requireAuthMock.mockResolvedValue({ user: { id: 'user-1', email: 'anna@example.se' }, supabase: {} })
    resolveMock.mockResolvedValue({ ok: true, data: employment })
  })

  it('return 401 without a session and resolve nothing', async () => {
    requireAuthMock.mockResolvedValue(unauthorized)
    expect((await GET(createMockRequest(url), params)).status).toBe(401)
    expect((await POST(createMockRequest(url, { method: 'POST', body }), params)).status).toBe(401)
    expect((await DELETE(createMockRequest(`${url}/${REQUEST_ID}`, { method: 'DELETE' }), withdrawParams)).status).toBe(401)
    expect(resolveMock).not.toHaveBeenCalled()
  })

  it('answer 404 for an employment of another person, and read or write nothing', async () => {
    resolveMock.mockResolvedValue({ ok: true, data: null })
    const listed = await parseJsonResponse<{ error: { code: string } }>(await GET(createMockRequest(url), params))
    expect(listed.status).toBe(404)
    expect(listed.body.error.code).toBe('EMPLOYMENT_NOT_FOUND')
    expect((await POST(createMockRequest(url, { method: 'POST', body }), params)).status).toBe(404)
    expect((await DELETE(createMockRequest(`${url}/${REQUEST_ID}`, { method: 'DELETE' }), withdrawParams)).status).toBe(404)
    expect(resolveMock).toHaveBeenCalledWith(service, 'user-1', LOGIN_ID)
    expect(listMock).not.toHaveBeenCalled()
    expect(createMock).not.toHaveBeenCalled()
    expect(withdrawMock).not.toHaveBeenCalled()
  })

  it('answer 404 for an id that is not an id at all', async () => {
    const response = await GET(createMockRequest('/api/account/employments/x/absence-requests'), {
      params: Promise.resolve({ id: 'x' }),
    })
    expect(response.status).toBe(404)
    expect(resolveMock).not.toHaveBeenCalled()
  })

  it('return 400 for a report without a valid type or with dates in the wrong order', async () => {
    expect((await POST(createMockRequest(url, { method: 'POST', body: { ...body, absence_type: 'holiday' } }), params)).status).toBe(400)
    expect(
      (await POST(createMockRequest(url, { method: 'POST', body: { ...body, date_from: '2026-12-09' } }), params)).status,
    ).toBe(400)
    expect(createMock).not.toHaveBeenCalled()
  })

  it('answer a refusal worded for the request in place of the registry text', async () => {
    createMock.mockResolvedValue({
      ok: false,
      code: 'EMPLOYEE_ABSENCE_REQUEST_VACATION_HOLIDAY_WEEK',
      messageSv: 'veckan från 2026-12-21 har en helgdag',
      messageEn: 'the week from 2026-12-21 has a public holiday',
    })
    const vacation = { date_from: '2026-12-21', date_to: '2026-12-25', absence_type: 'vacation' }
    const response = await POST(createMockRequest(url, { method: 'POST', body: vacation }), params)
    expect(response.status).toBe(400)
    expect(JSON.stringify(await response.json())).toContain('veckan från 2026-12-21 har en helgdag')
  })

  it('report vacation in whole days: 201 without hours, 400 with hours per day', async () => {
    createMock.mockResolvedValue({ ok: true, data: { id: REQUEST_ID, status: 'pending' } })
    const vacation = { date_from: '2026-07-06', date_to: '2026-07-10', absence_type: 'vacation' }
    const post = (over: Record<string, unknown>) =>
      POST(createMockRequest(url, { method: 'POST', body: { ...vacation, ...over } }), params)

    expect((await post({ hours_per_day: 4 })).status).toBe(400)
    expect(createMock).not.toHaveBeenCalled()
    expect((await post({ hours_per_day: null })).status).toBe(201)
    expect(createMock).toHaveBeenCalledWith(service, employment, 'user-1', { ...vacation, hours_per_day: null })
  })

  it('list what the person reported, pinned to the resolved link and their user id', async () => {
    listMock.mockResolvedValue({ ok: true, data: [{ id: REQUEST_ID }] })
    const { status, body: out } = await parseJsonResponse<{ data: unknown[] }>(await GET(createMockRequest(url), params))
    expect(status).toBe(200)
    expect(out.data).toHaveLength(1)
    expect(listMock).toHaveBeenCalledWith(service, employment, 'user-1')
  })

  it('report absence as a pending request', async () => {
    createMock.mockResolvedValue({ ok: true, data: { id: REQUEST_ID, status: 'pending' } })
    const response = await POST(createMockRequest(url, { method: 'POST', body }), params)
    expect(response.status).toBe(201)
    expect(createMock).toHaveBeenCalledWith(service, employment, 'user-1', {
      date_from: '2026-12-07',
      date_to: '2026-12-08',
      absence_type: 'sick',
      note: 'Feber',
    })
  })

  it('pass on a refusal from the service', async () => {
    createMock.mockResolvedValue({ ok: false, code: 'EMPLOYEE_ABSENCE_CLOSED' })
    const { status, body: out } = await parseJsonResponse<{ error: { code: string } }>(
      await POST(createMockRequest(url, { method: 'POST', body }), params),
    )
    expect(status).toBe(409)
    expect(out.error.code).toBe('EMPLOYEE_ABSENCE_CLOSED')
  })

  it('withdraw a waiting request, and answer 409 for a handled one', async () => {
    withdrawMock.mockResolvedValueOnce({ ok: true, data: { id: REQUEST_ID } })
    const done = await DELETE(createMockRequest(`${url}/${REQUEST_ID}`, { method: 'DELETE' }), withdrawParams)
    expect(done.status).toBe(200)
    expect(withdrawMock).toHaveBeenCalledWith(service, employment, 'user-1', REQUEST_ID)

    withdrawMock.mockResolvedValueOnce({ ok: false, code: 'EMPLOYEE_ABSENCE_REQUEST_DECIDED' })
    const decided = await DELETE(createMockRequest(`${url}/${REQUEST_ID}`, { method: 'DELETE' }), withdrawParams)
    expect(decided.status).toBe(409)
  })
})
