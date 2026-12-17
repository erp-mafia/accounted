/**
 * /api/salary/employees/[id]/absence-login through the real withRouteContext:
 * 401 without a session, 403 for a viewer, 404 for an employee outside the
 * company, 400 without an email, and the invite, status and revoke paths.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextResponse } from 'next/server'
import { createMockRequest, createQueuedMockSupabase, parseJsonResponse } from '@/tests/helpers'

const { supabase, enqueue, reset, findCall } = createQueuedMockSupabase()

const requireAuthMock = vi.fn()
vi.mock('@/lib/auth/require-auth', () => ({
  requireAuth: (...args: unknown[]) => requireAuthMock(...args),
}))
vi.mock('@/lib/company/context', () => ({
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
  requireCompanyId: vi.fn().mockResolvedValue('company-1'),
}))
const requireWriteMock = vi.fn()
vi.mock('@/lib/auth/require-write', () => ({
  requireWritePermission: (...args: unknown[]) => requireWriteMock(...args),
}))
vi.mock('@/lib/init', () => ({ ensureInitialized: vi.fn() }))
vi.mock('@/lib/modules/package-gate', async (original) => ({
  ...(await original<typeof import('@/lib/modules/package-gate')>()),
  packageStartRefusal: vi.fn(async () => null),
}))
vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => supabase),
  createServiceClient: vi.fn(() => supabase),
}))
const sendMailMock = vi.fn()
vi.mock('@/lib/email/send-employee-login-invite', () => ({
  sendEmployeeLoginInviteMail: (...args: unknown[]) => sendMailMock(...args),
}))

import { DELETE, GET, POST } from '../route'

const EMPLOYEE_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const params = { params: Promise.resolve({ id: EMPLOYEE_ID }) } as never
const url = `/api/salary/employees/${EMPLOYEE_ID}/absence-login`
const employee = { id: EMPLOYEE_ID, email: 'anna@example.se', first_name: 'Anna', last_name: 'Andersson', is_active: true }

describe('/api/salary/employees/[id]/absence-login', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    requireAuthMock.mockResolvedValue({ user: { id: 'user-1' }, supabase })
    requireWriteMock.mockResolvedValue({ ok: true })
    sendMailMock.mockResolvedValue({ inviteUrl: 'https://app.example/anstalld/inbjudan/t', emailSent: true })
  })

  it('returns 401 without a session', async () => {
    requireAuthMock.mockResolvedValue({
      user: null,
      supabase,
      error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    })
    expect((await GET(createMockRequest(url), params)).status).toBe(401)
    expect((await POST(createMockRequest(url, { method: 'POST' }), params)).status).toBe(401)
  })

  it('returns 403 for a viewer, before anything is written or sent', async () => {
    requireWriteMock.mockResolvedValue({
      ok: false,
      response: NextResponse.json({ error: 'Forbidden' }, { status: 403 }),
    })
    expect((await POST(createMockRequest(url, { method: 'POST' }), params)).status).toBe(403)
    expect((await DELETE(createMockRequest(url, { method: 'DELETE' }), params)).status).toBe(403)
    expect(sendMailMock).not.toHaveBeenCalled()
    expect(findCall('employee_logins', 'insert')).toBeUndefined()
  })

  it('returns 404 for an employee outside the company', async () => {
    enqueue({ data: null })
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(
      await GET(createMockRequest(url), params),
    )
    expect(status).toBe(404)
    expect(body.error.code).toBe('EMPLOYEE_NOT_FOUND')
  })

  it('returns 400 when the employee has no email', async () => {
    enqueue({ data: { ...employee, email: null } })
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(
      await POST(createMockRequest(url, { method: 'POST' }), params),
    )
    expect(status).toBe(400)
    expect(body.error.code).toBe('EMPLOYEE_LOGIN_EMAIL_MISSING')
  })

  it('returns 409 for a removed (inactive) employee and sends nothing', async () => {
    enqueue({ data: { ...employee, is_active: false } })
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(
      await POST(createMockRequest(url, { method: 'POST' }), params),
    )
    expect(status).toBe(409)
    expect(body.error.code).toBe('EMPLOYEE_LOGIN_EMPLOYEE_INACTIVE')
    expect(sendMailMock).not.toHaveBeenCalled()
  })

  it('returns 429 for a second mail within ten minutes, and sends nothing', async () => {
    enqueue({ data: employee })
    enqueue({ data: [] }) // no login as a member
    enqueue({ data: { id: 'login-1', accepted_at: null } })
    enqueue({ data: { invite_sent_at: new Date(Date.now() - 60_000).toISOString() } })
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(
      await POST(createMockRequest(url, { method: 'POST' }), params),
    )
    expect(status).toBe(429)
    expect(body.error.code).toBe('EMPLOYEE_LOGIN_INVITE_COOLDOWN')
    expect(sendMailMock).not.toHaveBeenCalled()
  })

  it('of two invites at once, one sends the mail and the other answers 429', async () => {
    const stale = new Date(Date.now() - 60 * 60_000).toISOString()
    // The first renews the waiting invite and mails it.
    enqueue({ data: employee })
    enqueue({ data: [] }) // no login as a member
    enqueue({ data: { id: 'login-1', accepted_at: null } })
    enqueue({ data: { invite_sent_at: stale } })
    enqueue({ data: { id: 'login-1' } }) // conditional update matched
    enqueue({ data: { name: 'Exempel AB' } })
    // The second read the same stale mail time before the first wrote.
    enqueue({ data: employee })
    enqueue({ data: [] }) // no login as a member
    enqueue({ data: { id: 'login-1', accepted_at: null } })
    enqueue({ data: { invite_sent_at: stale } })
    enqueue({ data: null }) // conditional update matched nothing
    enqueue({ data: { invite_sent_at: new Date().toISOString() } })
    const first = await POST(createMockRequest(url, { method: 'POST' }), params)
    const second = await parseJsonResponse<{ error: { code: string } }>(
      await POST(createMockRequest(url, { method: 'POST' }), params),
    )
    expect(first.status).toBe(200)
    expect(second.status).toBe(429)
    expect(second.body.error.code).toBe('EMPLOYEE_LOGIN_INVITE_COOLDOWN')
    expect(sendMailMock).toHaveBeenCalledTimes(1)
  })

  it('invites the employee and returns the link beside the mail outcome', async () => {
    enqueue({ data: employee }) // employee
    enqueue({ data: [] }) // no login as a member
    enqueue({ data: null }) // no live login
    enqueue({ data: null }) // never invited before
    enqueue({ data: { id: 'login-1' } }) // insert
    enqueue({ data: { name: 'Exempel AB' } }) // company name
    const { status, body } = await parseJsonResponse<{
      data: { state: string; email: string; invite_url: string; email_sent: boolean }
    }>(await POST(createMockRequest(url, { method: 'POST' }), params))
    expect(status).toBe(200)
    expect(body.data).toMatchObject({ state: 'invited', email: 'anna@example.se', email_sent: true })
    expect(sendMailMock).toHaveBeenCalledWith(
      expect.objectContaining({ companyId: 'company-1', companyName: 'Exempel AB', email: 'anna@example.se' }),
    )
    expect(findCall('employee_logins', 'insert')?.[0]).toMatchObject({ company_id: 'company-1', invited_by: 'user-1' })
  })

  it('reports the login state', async () => {
    enqueue({ data: employee })
    enqueue({ data: null })
    const { status, body } = await parseJsonResponse<{ data: { state: string } }>(
      await GET(createMockRequest(url), params),
    )
    expect(status).toBe(200)
    expect(body.data.state).toBe('none')
  })

  it('revokes, and answers 404 when there is nothing to revoke', async () => {
    enqueue({ data: { id: 'login-1' } })
    expect((await DELETE(createMockRequest(url, { method: 'DELETE' }), params)).status).toBe(200)
    enqueue({ data: null })
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(
      await DELETE(createMockRequest(url, { method: 'DELETE' }), params),
    )
    expect(status).toBe(404)
    expect(body.error.code).toBe('EMPLOYEE_LOGIN_NOT_FOUND')
  })
})
