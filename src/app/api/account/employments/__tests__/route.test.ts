/**
 * The employee's own doors: GET /api/account/employments and
 * POST /api/account/employments/accept. Company-less (requireAuth), on the
 * service client, keyed by the signed-in user id only.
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
const listMock = vi.fn()
const acceptMock = vi.fn()
vi.mock('@/lib/salary/employee-logins', () => ({
  listEmploymentsForUser: (...args: unknown[]) => listMock(...args),
  acceptEmployeeLogin: (...args: unknown[]) => acceptMock(...args),
}))
const expensesOfferedMock = vi.fn()
vi.mock('@/lib/expenses/employee-expense-reports', () => ({
  employeeExpensesOffered: (...args: unknown[]) => expensesOfferedMock(...args),
}))

import { GET } from '../route'
import { POST as ACCEPT } from '../accept/route'

const unauthorized = {
  user: null,
  supabase: {},
  error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
}
const accept = (body: unknown) => createMockRequest('/api/account/employments/accept', { method: 'POST', body })
const TOKEN = 'gnubok_inv_0123456789abcdefghijklmnop'

describe('GET /api/account/employments', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    requireAuthMock.mockResolvedValue({ user: { id: 'user-1', email: 'anna@example.se' }, supabase: {} })
    expensesOfferedMock.mockResolvedValue(true)
  })

  it('returns 401 without a session', async () => {
    requireAuthMock.mockResolvedValue(unauthorized)
    expect((await GET()).status).toBe(401)
    expect(listMock).not.toHaveBeenCalled()
    expect(expensesOfferedMock).not.toHaveBeenCalled()
  })

  it('says for each employer whether the page offers expenses there, asked for that link and the signed-in person', async () => {
    listMock.mockResolvedValue({
      ok: true,
      data: [
        { id: 'login-1', company_id: 'company-1', kind: 'employee', person_id: 'emp-1', company_name: 'Exempel AB' },
        { id: 'login-2', company_id: 'company-2', kind: 'member', person_id: 'person-2', company_name: 'Exempelföreningen' },
      ],
    })
    expensesOfferedMock.mockImplementation(async (_service: unknown, link: { companyId: string }) => link.companyId === 'company-1')
    const { status, body } = await parseJsonResponse<{ data: Array<{ id: string; expenses: boolean }> }>(await GET())
    expect(status).toBe(200)
    expect(body.data.map((row) => [row.id, row.expenses])).toEqual([
      ['login-1', true],
      ['login-2', false],
    ])
    expect(expensesOfferedMock).toHaveBeenCalledWith(service, { companyId: 'company-1', employeeId: 'emp-1' }, 'user-1')
    expect(expensesOfferedMock).toHaveBeenCalledWith(service, { companyId: 'company-2', submitterId: 'person-2' }, 'user-1')
  })

  it('lists the employers of the signed-in person, keyed by their own user id', async () => {
    listMock.mockResolvedValue({ ok: true, data: [{ id: 'login-1', company_name: 'Exempel AB' }] })
    const { status, body } = await parseJsonResponse<{ data: unknown[] }>(await GET())
    expect(status).toBe(200)
    expect(body.data).toHaveLength(1)
    expect(listMock).toHaveBeenCalledWith(service, 'user-1')
  })
})

describe('POST /api/account/employments/accept', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    requireAuthMock.mockResolvedValue({ user: { id: 'user-1', email: 'anna@example.se' }, supabase: {} })
  })

  it('returns 401 without a session', async () => {
    requireAuthMock.mockResolvedValue(unauthorized)
    expect((await ACCEPT(accept({ token: TOKEN }))).status).toBe(401)
    expect(acceptMock).not.toHaveBeenCalled()
  })

  it('returns 400 without a token', async () => {
    expect((await ACCEPT(accept({}))).status).toBe(400)
    expect(acceptMock).not.toHaveBeenCalled()
  })

  it('returns 403 for an account with another email', async () => {
    acceptMock.mockResolvedValue({ ok: false, code: 'EMPLOYEE_LOGIN_WRONG_EMAIL' })
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(await ACCEPT(accept({ token: TOKEN })))
    expect(status).toBe(403)
    expect(body.error.code).toBe('EMPLOYEE_LOGIN_WRONG_EMAIL')
  })

  it('returns 404 for an unknown or used token', async () => {
    acceptMock.mockResolvedValue({ ok: false, code: 'EMPLOYEE_LOGIN_INVITE_INVALID' })
    expect((await ACCEPT(accept({ token: TOKEN }))).status).toBe(404)
  })

  it('accepts as the signed-in account, with its own id and email', async () => {
    acceptMock.mockResolvedValue({ ok: true, data: { loginId: 'login-1', companyId: 'company-1' } })
    const { status, body } = await parseJsonResponse<{ data: { id: string } }>(await ACCEPT(accept({ token: TOKEN })))
    expect(status).toBe(200)
    expect(body.data).toEqual({ id: 'login-1' })
    expect(acceptMock).toHaveBeenCalledWith(service, { token: TOKEN, userId: 'user-1', userEmail: 'anna@example.se' })
  })
})
