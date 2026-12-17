/**
 * /api/expense-claims/submitters and /[id] through the real withRouteContext:
 * 401 without a session, 403 for a viewer, 400 for a bad body, 404 for a
 * person who is not on the list, and the list, invite, resend and remove
 * paths.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextResponse } from 'next/server'
import { createMockRequest, createTableMockSupabase, parseJsonResponse } from '@/tests/helpers'

const session = createTableMockSupabase()
const service = createTableMockSupabase()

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
const packageMock = vi.hoisted(() => vi.fn())
vi.mock('@/lib/modules/package-gate', async (original) => ({
  ...(await original<typeof import('@/lib/modules/package-gate')>()),
  packageStartRefusal: (...args: unknown[]) => packageMock(...args),
}))
vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => session.supabase),
  createServiceClient: vi.fn(() => service.supabase),
}))
const sendMailMock = vi.fn()
vi.mock('@/lib/email/send-employee-login-invite', () => ({
  sendEmployeeLoginInviteMail: (...args: unknown[]) => sendMailMock(...args),
}))

import { GET, POST } from '../route'
import { DELETE, POST as RESEND } from '../[id]/route'

const PERSON_ID = '99999999-9999-4999-8999-999999999999'
const LOGIN_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const url = '/api/expense-claims/submitters'
const noParams = { params: Promise.resolve({}) } as never
const params = (id = PERSON_ID) => ({ params: Promise.resolve({ id }) }) as never
const addRequest = (body: unknown) => createMockRequest(url, { method: 'POST', body })
const person = { name: 'Mia Medlem', email: 'mia@example.se' }
type Refusal = { error: { code: string } }

describe('/api/expense-claims/submitters', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    session.reset()
    service.reset()
    requireAuthMock.mockResolvedValue({ user: { id: 'user-1' }, supabase: session.supabase })
    requireWriteMock.mockResolvedValue({ ok: true })
    packageMock.mockResolvedValue(null)
    sendMailMock.mockResolvedValue({ inviteUrl: 'https://app.example/anstalld/inbjudan/t', emailSent: true })
    service.setTable('companies', { data: { entity_type: 'ideell_forening', name: 'Byalaget' } })
  })

  it('returns 401 without a session', async () => {
    requireAuthMock.mockResolvedValue({
      user: null,
      supabase: session.supabase,
      error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    })
    expect((await GET(createMockRequest(url), noParams)).status).toBe(401)
    expect((await POST(addRequest(person), noParams)).status).toBe(401)
    expect((await RESEND(createMockRequest(`${url}/${PERSON_ID}`, { method: 'POST' }), params())).status).toBe(401)
    expect((await DELETE(createMockRequest(`${url}/${PERSON_ID}`, { method: 'DELETE' }), params())).status).toBe(401)
    expect(service.tables()).toEqual([])
  })

  it('returns 403 for a viewer, before anything is written or sent', async () => {
    requireWriteMock.mockResolvedValue({ ok: false, response: NextResponse.json({ error: 'Forbidden' }, { status: 403 }) })
    expect((await POST(addRequest(person), noParams)).status).toBe(403)
    expect((await RESEND(createMockRequest(`${url}/${PERSON_ID}`, { method: 'POST' }), params())).status).toBe(403)
    expect((await DELETE(createMockRequest(`${url}/${PERSON_ID}`, { method: 'DELETE' }), params())).status).toBe(403)
    expect(service.tables()).toEqual([])
    expect(sendMailMock).not.toHaveBeenCalled()
  })

  it('returns 400 for a missing name or an address that is none', async () => {
    for (const body of [{ ...person, name: '  ' }, { ...person, email: 'mia' }, { email: person.email }, {}]) {
      expect((await POST(addRequest(body), noParams)).status).toBe(400)
    }
    expect(service.tables()).toEqual([])
  })

  it('lists the people on the list, read on the member session', async () => {
    session.setTable('expense_submitters', { data: [{ id: PERSON_ID, ...person }] })
    session.setTable('employee_logins', { data: [] })
    const { status, body } = await parseJsonResponse<{ data: unknown[] }>(await GET(createMockRequest(url), noParams))
    expect(status).toBe(200)
    expect(body.data).toEqual([{ id: PERSON_ID, ...person, state: 'none' }])
    expect(service.tables()).toEqual([])
  })

  it('adds a person and mails them the invite of someone who only reports expenses', async () => {
    service.setTable('expense_submitters', [{ data: null }, { data: { id: PERSON_ID } }])
    service.setTable('employee_logins', [{ data: null }, { data: null }, { data: { id: LOGIN_ID } }])
    const { status, body } = await parseJsonResponse<{ data: unknown }>(await POST(addRequest(person), noParams))
    expect(status).toBe(200)
    expect(body.data).toEqual({
      email: 'mia@example.se',
      invite_url: 'https://app.example/anstalld/inbjudan/t',
      email_sent: true,
    })
    expect(sendMailMock).toHaveBeenCalledTimes(1)
    expect(sendMailMock).toHaveBeenCalledWith(
      expect.objectContaining({ companyId: 'company-1', companyName: 'Byalaget', email: 'mia@example.se', expensesOnly: true }),
    )
  })

  it('returns 409 for a company with owners', async () => {
    service.setTable('companies', { data: { entity_type: 'aktiebolag', name: 'Exempel AB' } })
    const { status, body } = await parseJsonResponse<Refusal>(await POST(addRequest(person), noParams))
    expect(status).toBe(409)
    expect(body.error.code).toBe('EXPENSE_SUBMITTERS_NOT_OFFERED')
    expect(sendMailMock).not.toHaveBeenCalled()
  })

  it('returns 409 while Utlägg is switched off for the company, before anything is read', async () => {
    packageMock.mockResolvedValue({ code: 'PACKAGE_OFF', details: { package: 'expenses' } })
    expect((await POST(addRequest(person), noParams)).status).toBe(409)
    expect(packageMock).toHaveBeenCalledWith(expect.anything(), 'company-1', 'expenses')
    expect(service.tables()).toEqual([])
    expect(sendMailMock).not.toHaveBeenCalled()
  })

  it('returns 404 for a person who is not on the list, and for an id that is none', async () => {
    service.setTable('expense_submitters', { data: null })
    for (const id of [PERSON_ID, 'new']) {
      const resent = await parseJsonResponse<Refusal>(
        await RESEND(createMockRequest(`${url}/${id}`, { method: 'POST' }), params(id)),
      )
      const removed = await parseJsonResponse<Refusal>(
        await DELETE(createMockRequest(`${url}/${id}`, { method: 'DELETE' }), params(id)),
      )
      for (const { status, body } of [resent, removed]) {
        expect(status).toBe(404)
        expect(body.error.code).toBe('EXPENSE_SUBMITTER_NOT_FOUND')
      }
    }
    expect(sendMailMock).not.toHaveBeenCalled()
  })

  it('sends a waiting invite again, and removes a person', async () => {
    service.setTable('expense_submitters', { data: { id: PERSON_ID, email: person.email } })
    service.setTable('employee_logins', [{ data: null }, { data: null }, { data: { id: LOGIN_ID } }])
    expect((await RESEND(createMockRequest(`${url}/${PERSON_ID}`, { method: 'POST' }), params())).status).toBe(200)
    expect(sendMailMock).toHaveBeenCalledTimes(1)

    service.setTable('employee_logins', { data: { id: LOGIN_ID } })
    const { status, body } = await parseJsonResponse<{ data: { id: string } }>(
      await DELETE(createMockRequest(`${url}/${PERSON_ID}`, { method: 'DELETE' }), params()),
    )
    expect(status).toBe(200)
    expect(body.data).toEqual({ id: PERSON_ID })
  })
})
