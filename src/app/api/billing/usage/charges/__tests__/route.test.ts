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
const closeMock = vi.hoisted(() => vi.fn())
vi.mock('@/lib/usage/requests', () => ({ closeUsageCharge: (...args: unknown[]) => closeMock(...args) }))

import { requireAuth } from '@/lib/auth/require-auth'
import { DELETE } from '../route'

const user = { id: 'user-1', email: 'anna@bygg.se' }
const turnOff = (query: string) => DELETE(createMockRequest(`/api/billing/usage/charges${query}`, { method: 'DELETE' }), createMockRouteParams({}))

beforeEach(() => {
  vi.clearAllMocks()
  state.db = createTableMockSupabase({})
  vi.mocked(requireAuth).mockResolvedValue({ user: user as never, supabase: state.db.supabase as never, error: null })
  requireWriteMock.mockResolvedValue({ ok: true })
  roleMock.mockResolvedValue({ ok: true, role: 'owner', companyId: 'company-1' })
  closeMock.mockResolvedValue({ ok: true, data: { kind: 'signing', open: false } })
})

describe('DELETE /api/billing/usage/charges', () => {
  it('is 401 without a session and turns nothing off', async () => {
    vi.mocked(requireAuth).mockResolvedValue({ user: null as never, supabase: state.db.supabase as never, error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }) })
    expect((await turnOff('?kind=signing')).status).toBe(401)
    expect(closeMock).not.toHaveBeenCalled()
  })

  it.each(['', '?kind=fax'])('is 400 for "%s"', async (query) => {
    expect((await turnOff(query)).status).toBe(400)
    expect(closeMock).not.toHaveBeenCalled()
  })

  it('turns the charge off as the person who pressed, in the role they have', async () => {
    const { status, body } = await parseJsonResponse(await turnOff('?kind=signing'))
    expect(status).toBe(200)
    expect(body).toEqual({ data: { kind: 'signing', open: false } })
    expect(closeMock).toHaveBeenCalledWith(state.db.supabase, expect.objectContaining({ companyId: 'company-1', userId: 'user-1', role: 'owner' }), 'signing')
  })

  it('is 403 with the reason for somebody who does not decide about it', async () => {
    closeMock.mockResolvedValue({ ok: false, code: 'FORBIDDEN', messageSv: 'Byrån AB betalar och behöver stänga av det.', details: { reason: 'not_decider' } })
    const { status, body } = await parseJsonResponse<{ error: { message: string } }>(await turnOff('?kind=signing'))
    expect(status).toBe(403)
    expect(body.error.message).toBe('Byrån AB betalar och behöver stänga av det.')
  })
})
