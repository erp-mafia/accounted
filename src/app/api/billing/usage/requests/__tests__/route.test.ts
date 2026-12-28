import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextResponse } from 'next/server'
import { createMockRequest, createMockRouteParams, createTableMockSupabase, parseJsonResponse } from '@/tests/helpers'

const state = vi.hoisted(() => ({ db: null as unknown as ReturnType<typeof import('@/tests/helpers').createTableMockSupabase> }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: () => Promise.resolve(state.db.supabase),
  createServiceClient: () => state.db.supabase,
}))
vi.mock('@/lib/company/context', () => ({
  requireCompanyId: vi.fn().mockResolvedValue('company-1'),
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
}))
vi.mock('@/lib/auth/require-auth', () => ({ requireAuth: vi.fn() }))
const requireWriteMock = vi.fn()
const roleMock = vi.hoisted(() => vi.fn())
vi.mock('@/lib/auth/require-write', () => ({
  requireWritePermission: (...args: unknown[]) => requireWriteMock(...args),
  getCompanyRole: (...args: unknown[]) => roleMock(...args),
}))
const requestMock = vi.hoisted(() => vi.fn())
vi.mock('@/lib/usage/requests', () => ({ requestMoreUsage: (...args: unknown[]) => requestMock(...args) }))

import { requireAuth } from '@/lib/auth/require-auth'
import { POST } from '../route'

const user = { id: 'user-1', email: 'anna@bygg.se' }
type ErrorBody = { error: { code: string } }

const post = (body: unknown) => POST(createMockRequest('/api/billing/usage/requests', { method: 'POST', body }), createMockRouteParams({}))

beforeEach(() => {
  vi.clearAllMocks()
  state.db = createTableMockSupabase({})
  vi.mocked(requireAuth).mockResolvedValue({ user: user as never, supabase: state.db.supabase as never, error: null })
  requireWriteMock.mockResolvedValue({ ok: true })
  roleMock.mockResolvedValue({ ok: true, role: 'owner', companyId: 'company-1' })
  requestMock.mockResolvedValue({ ok: true, created: true, data: { request_id: 'r-1', created_at: '2026-11-14T10:00:00.000Z', opened: true } })
})

describe('POST /api/billing/usage/requests', () => {
  it('is 401 without a session and asks for nothing', async () => {
    vi.mocked(requireAuth).mockResolvedValue({ user: null as never, supabase: state.db.supabase as never, error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }) })
    expect((await post({ kind: 'signing' })).status).toBe(401)
    expect(requestMock).not.toHaveBeenCalled()
  })

  it.each([
    ['no kind', {}],
    ['an unknown kind', { kind: 'fax' }],
    ['a message that is too long', { kind: 'signing', message: 'x'.repeat(2001) }],
    ['a stated price that is not whole öre', { kind: 'signing', unit_price_ore: 10.5 }],
    ['a stated price below nothing', { kind: 'signing', unit_price_ore: -1 }],
    ['bank payments, which open through their own request', { kind: 'bank_payment' }],
    ['a kind with no charge to open', { kind: 'billo_send' }],
    ['documents read by AI, always included', { kind: 'ai_document' }],
  ])('is 400 for %s', async (_name, body) => {
    expect((await post(body)).status).toBe(400)
    expect(requestMock).not.toHaveBeenCalled()
  })

  it('is 201 with the charge opened: the service hears who pressed, in which role, and the price the screen stated', async () => {
    const { status, body } = await parseJsonResponse(await post({ kind: 'bank_account', unit_price_ore: 2000 }))
    expect(status).toBe(201)
    expect(body).toEqual({ data: { request_id: 'r-1', created_at: '2026-11-14T10:00:00.000Z', opened: true } })
    expect(requestMock).toHaveBeenCalledWith(
      state.db.supabase,
      expect.objectContaining({ companyId: 'company-1', userId: 'user-1', email: 'anna@bygg.se', role: 'owner' }),
      { kind: 'bank_account', message: null, unitPriceOre: 2000 },
    )
    // The role is read for the resolved company, the way the owner-only routes read it.
    expect(roleMock).toHaveBeenCalledWith(state.db.supabase, 'user-1', expect.objectContaining({ companyId: 'company-1' }))
  })

  it.each(['admin', 'member'] as const)('passes the role of an %s on: who opens is the service\'s rule, not the door\'s', async (role) => {
    roleMock.mockResolvedValue({ ok: true, role, companyId: 'company-1' })
    expect((await post({ kind: 'signing', unit_price_ore: 1000 })).status).toBe(201)
    expect(requestMock.mock.calls[0]![1]).toMatchObject({ role })
  })

  it('is 201 with the request stored for a member who asks, with the message and no price', async () => {
    roleMock.mockResolvedValue({ ok: true, role: 'member', companyId: 'company-1' })
    requestMock.mockResolvedValue({ ok: true, created: true, data: { request_id: 'r-2', created_at: '2026-11-14T10:00:00.000Z', opened: false } })
    const { status, body } = await parseJsonResponse(await post({ kind: 'bank_account', message: '  Tre konton till  ' }))
    expect(status).toBe(201)
    expect(body).toEqual({ data: { request_id: 'r-2', created_at: '2026-11-14T10:00:00.000Z', opened: false } })
    expect(requestMock).toHaveBeenCalledWith(
      state.db.supabase,
      expect.objectContaining({ role: 'member' }),
      { kind: 'bank_account', message: 'Tre konton till', unitPriceOre: null },
    )
  })

  it('is 400 with today\'s price when the stated price is not it, for the screen to state and ask again', async () => {
    requestMock.mockResolvedValue({ ok: false, code: 'VALIDATION_ERROR', details: { field: 'unit_price_ore', reason: 'price_changed', unit_price_ore: 300 } })
    const { status, body } = await parseJsonResponse<{ error: { code: string; details: Record<string, unknown> } }>(await post({ kind: 'kivra_send', unit_price_ore: 200 }))
    expect(status).toBe(400)
    expect(body.error.code).toBe('VALIDATION_ERROR')
    expect(body.error.details).toMatchObject({ reason: 'price_changed', unit_price_ore: 300 })
  })

  it('refuses a caller whose role cannot be read, and asks for nothing', async () => {
    roleMock.mockResolvedValue({ ok: false, response: NextResponse.json({ error: 'Du har ingen roll i det här företaget.' }, { status: 403 }) })
    expect((await post({ kind: 'signing', unit_price_ore: 1000 })).status).toBe(403)
    expect(requestMock).not.toHaveBeenCalled()
  })

  it('is 200 with nothing written when the charge is open already', async () => {
    requestMock.mockResolvedValue({ ok: true, data: { request_id: null, created_at: '2026-11-02T08:00:00.000Z', opened: true } })
    const { status, body } = await parseJsonResponse(await post({ kind: 'signing' }))
    expect(status).toBe(200)
    expect(body).toEqual({ data: { request_id: null, created_at: '2026-11-02T08:00:00.000Z', opened: true } })
  })

  it('is 400 when the kind has no price to open for the company', async () => {
    requestMock.mockResolvedValue({ ok: false, code: 'VALIDATION_ERROR', details: { field: 'kind', reason: 'not_requestable' } })
    const { status, body } = await parseJsonResponse<ErrorBody>(await post({ kind: 'signing' }))
    expect(status).toBe(400)
    expect(body.error.code).toBe('VALIDATION_ERROR')
  })

  it('is 409 USAGE_REQUEST_OPEN while an unanswered request is younger than a day', async () => {
    requestMock.mockResolvedValue({ ok: false, code: 'USAGE_REQUEST_OPEN', details: { requested_at: '2026-11-14T08:00:00.000Z' } })
    const { status, body } = await parseJsonResponse<ErrorBody>(await post({ kind: 'signing' }))
    expect(status).toBe(409)
    expect(body.error.code).toBe('USAGE_REQUEST_OPEN')
  })

  it('is refused for a session that may not write', async () => {
    requireWriteMock.mockResolvedValue({ ok: false, response: NextResponse.json({ error: 'Forbidden' }, { status: 403 }) })
    expect((await post({ kind: 'signing' })).status).toBe(403)
    expect(requestMock).not.toHaveBeenCalled()
  })
})
