import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextResponse } from 'next/server'
import { createTableMockSupabase, parseJsonResponse } from '@/tests/helpers'

const session = createTableMockSupabase()
const mocks = vi.hoisted(() => ({ requireAuth: vi.fn(), membership: vi.fn(), run: vi.fn(), limit: vi.fn() }))
vi.mock('@/lib/auth/require-auth', () => ({ requireAuth: (...a: unknown[]) => mocks.requireAuth(...a) }))
vi.mock('@/lib/clients/fetch-client-overview', () => ({ getByraMembership: (...a: unknown[]) => mocks.membership(...a) }))
vi.mock('@/lib/auth/rate-limit-http', () => ({ checkRateLimit: (...a: unknown[]) => mocks.limit(...a) }))
vi.mock('@/lib/clients/register-check', () => ({ runRegisterCheck: (...a: unknown[]) => mocks.run(...a) }))
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: vi.fn(() => 'service') }))

import { POST } from '../route'

const CLIENT = '11111111-1111-4111-8111-111111111111'
const post = (companyId = CLIENT) =>
  POST(new Request(`https://app.test/api/clients/${companyId}/kyc/register-check`, { method: 'POST' }), { params: Promise.resolve({ companyId }) })
type ErrorBody = { error: { code: string } }

beforeEach(() => {
  vi.clearAllMocks()
  session.reset()
  mocks.requireAuth.mockResolvedValue({ user: { id: 'user-1' }, supabase: session.supabase, error: null })
  mocks.membership.mockResolvedValue({ teamId: 'team-1', teamName: 'Byrån', role: 'member' })
  session.setTable('companies', { data: { id: CLIENT } })
  session.setTable('rpc:byra_task_clients', { data: [{ team_id: 'team-1', company_id: CLIENT }] })
  mocks.run.mockResolvedValue({ status: 'checked', check: { id: 'check-1' } })
  mocks.limit.mockResolvedValue({ ok: true })
})

describe('POST /api/clients/:companyId/kyc/register-check', () => {
  it('answers 401 without a session and 403 outside every byrå team', async () => {
    mocks.requireAuth.mockResolvedValueOnce({ user: null, supabase: session.supabase, error: NextResponse.json({ error: 'auth' }, { status: 401 }) })
    expect((await post()).status).toBe(401)
    mocks.membership.mockResolvedValueOnce(null)
    expect((await post()).status).toBe(403)
    expect(mocks.run).not.toHaveBeenCalled()
  })

  it("answers 404 for a malformed id and for a company that is not one of the team's live clients", async () => {
    expect((await post('nope')).status).toBe(404)
    session.setTable('companies', { data: null })
    expect((await post()).status).toBe(404)
    expect(mocks.run).not.toHaveBeenCalled()
  })

  it('answers 403 to a viewer of the client, and spends no read', async () => {
    session.setTable('rpc:byra_task_clients', { data: [] })
    const { status, body } = await parseJsonResponse<ErrorBody>(await post())
    expect([status, body.error.code]).toEqual([403, 'FORBIDDEN'])
    expect(mocks.run).not.toHaveBeenCalled()
  })

  it('answers the check, made as the caller for their team', async () => {
    const { status, body } = await parseJsonResponse<{ data: unknown }>(await post())
    expect(status).toBe(200)
    expect(body.data).toEqual({ status: 'checked', check: { id: 'check-1' } })
    expect(mocks.run).toHaveBeenCalledWith(session.supabase, 'service', { teamId: 'team-1', companyId: CLIENT }, 'user-1')
  })

  it('answers that the byrå has used its reads, with when new ones come', async () => {
    const limit = { status: 'limit_reached', allowance: 10, can_earn: true, frees_on: '2026-12-22' }
    mocks.run.mockResolvedValue(limit)
    const { status, body } = await parseJsonResponse<{ data: unknown }>(await post())
    expect([status, body.data]).toEqual([200, limit])
  })

  it('stops after two asks about one client in a day, counted for the team, and spends no read (429)', async () => {
    mocks.limit.mockResolvedValue({ ok: false })
    const { status, body } = await parseJsonResponse<ErrorBody>(await post())
    expect([status, body.error.code]).toEqual([429, 'RATE_LIMITED'])
    expect(mocks.limit).toHaveBeenCalledWith({ prefix: 'kyc:register-check', identifier: `team-1:${CLIENT}`, maxRequests: 2, windowMs: 86_400_000 })
    expect(mocks.run).not.toHaveBeenCalled()
  })

  it('answers 503 when the registers give no answer, or the table is not there yet', async () => {
    mocks.run.mockResolvedValueOnce({ status: 'unavailable', reason: 'timeout' })
    expect((await post()).status).toBe(503)
    mocks.run.mockRejectedValueOnce({ code: 'PGRST205', message: 'no table' })
    const { status, body } = await parseJsonResponse<ErrorBody>(await post())
    expect([status, body.error.code]).toEqual([503, 'TRANSIENT_ERROR'])
  })
})
