/**
 * The employee's tillägg doors: GET and POST
 * /api/account/employments/[id]/pay-input-reports and DELETE .../[reportId].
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
vi.mock('@/lib/salary/pay-input-reports', () => ({
  listOwnPayInputReports: (...args: unknown[]) => listMock(...args),
  createPayInputReport: (...args: unknown[]) => createMock(...args),
  withdrawPayInputReport: (...args: unknown[]) => withdrawMock(...args),
}))

import { GET, POST } from '../route'
import { DELETE } from '../[reportId]/route'

const LOGIN_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const REPORT_ID = 'ffffffff-ffff-4fff-8fff-ffffffffffff'
const PAY_TYPE_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
const employment = { id: LOGIN_ID, companyId: 'company-1', employeeId: 'emp-1' }
const params = { params: Promise.resolve({ id: LOGIN_ID }) }
const withdrawParams = { params: Promise.resolve({ id: LOGIN_ID, reportId: REPORT_ID }) }
const url = `/api/account/employments/${LOGIN_ID}/pay-input-reports`
const body = { pay_type_id: PAY_TYPE_ID, input_date: '2026-12-07', quantity: 2.5, note: 'Resa till kund' }

const unauthorized = {
  user: null,
  supabase: {},
  error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
}

describe('employee tillägg doors', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    requireAuthMock.mockResolvedValue({ user: { id: 'user-1', email: 'anna@example.se' }, supabase: {} })
    resolveMock.mockResolvedValue({ ok: true, data: employment })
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

  it('answer 404 for a report id that is not an id, and withdraw nothing', async () => {
    const response = await DELETE(createMockRequest(`${url}/x`, { method: 'DELETE' }), {
      params: Promise.resolve({ id: LOGIN_ID, reportId: 'x' }),
    })
    const { status, body: out } = await parseJsonResponse<{ error: { code: string } }>(response)
    expect(status).toBe(404)
    expect(out.error.code).toBe('EMPLOYEE_PAY_INPUT_REPORT_NOT_FOUND')
    expect(withdrawMock).not.toHaveBeenCalled()
  })

  it('return 400 for a report without a pay type, a quantity, a note, or with a date that does not exist', async () => {
    const { pay_type_id: _p, ...withoutPayType } = body
    const { note: _n, ...withoutNote } = body
    for (const bad of [
      withoutPayType,
      withoutNote,
      { ...body, note: '   ' },
      { ...body, note: 'x'.repeat(201) },
      { ...body, input_date: '2026-02-30' },
      { ...body, quantity: 0 },
      { ...body, quantity: -1 },
      { ...body, quantity: 10001 },
      { ...body, quantity: 1.555 },
      { ...body, pay_type_id: 'not-an-id' },
    ]) {
      expect((await POST(createMockRequest(url, { method: 'POST', body: bad }), params)).status).toBe(400)
    }
    expect(createMock).not.toHaveBeenCalled()
  })

  it('list what the person reported and the pay types they may report, pinned to the resolved link', async () => {
    listMock.mockResolvedValue({
      ok: true,
      data: { reports: [{ id: REPORT_ID }], pay_types: [{ id: PAY_TYPE_ID, name: 'Restid', unit_price: 150 }] },
    })
    const { status, body: out } = await parseJsonResponse<{ data: unknown[]; pay_types: unknown[] }>(
      await GET(createMockRequest(url), params),
    )
    expect(status).toBe(200)
    expect(out.data).toHaveLength(1)
    expect(out.pay_types).toEqual([{ id: PAY_TYPE_ID, name: 'Restid', unit_price: 150 }])
    expect(listMock).toHaveBeenCalledWith(service, employment, 'user-1')
  })

  it('report a tillägg as a pending report', async () => {
    createMock.mockResolvedValue({ ok: true, data: { id: REPORT_ID, status: 'pending' } })
    const response = await POST(createMockRequest(url, { method: 'POST', body }), params)
    expect(response.status).toBe(201)
    expect(createMock).toHaveBeenCalledWith(service, employment, 'user-1', body)
  })

  it('pass on a refusal from the service', async () => {
    createMock.mockResolvedValue({ ok: false, code: 'EMPLOYEE_PAY_INPUT_REPORT_PAY_TYPE_CLOSED' })
    const { status, body: out } = await parseJsonResponse<{ error: { code: string } }>(
      await POST(createMockRequest(url, { method: 'POST', body }), params),
    )
    expect(status).toBe(400)
    expect(out.error.code).toBe('EMPLOYEE_PAY_INPUT_REPORT_PAY_TYPE_CLOSED')
  })

  it('withdraw a waiting report, and answer 409 for a handled one', async () => {
    withdrawMock.mockResolvedValueOnce({ ok: true, data: { id: REPORT_ID } })
    const done = await DELETE(createMockRequest(`${url}/${REPORT_ID}`, { method: 'DELETE' }), withdrawParams)
    expect(done.status).toBe(200)
    expect(withdrawMock).toHaveBeenCalledWith(service, employment, 'user-1', REPORT_ID)

    withdrawMock.mockResolvedValueOnce({ ok: false, code: 'EMPLOYEE_PAY_INPUT_REPORT_DECIDED' })
    const decided = await DELETE(createMockRequest(`${url}/${REPORT_ID}`, { method: 'DELETE' }), withdrawParams)
    expect(decided.status).toBe(409)
  })
})
