import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextResponse } from 'next/server'
import { createMockRequest, createTableMockSupabase, parseJsonResponse } from '@/tests/helpers'

const session = createTableMockSupabase()
const service = createTableMockSupabase()
const mocks = vi.hoisted(() => ({ requireAuth: vi.fn(), membership: vi.fn(), seed: vi.fn() }))
vi.mock('@/lib/auth/require-auth', () => ({ requireAuth: (...a: unknown[]) => mocks.requireAuth(...a) }))
vi.mock('@/lib/clients/fetch-client-overview', () => ({ getByraMembership: (...a: unknown[]) => mocks.membership(...a) }))
vi.mock('@/lib/sandbox/seed/seed-company', () => ({ seedDemoCompany: (...a: unknown[]) => mocks.seed(...a) }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(() => {
    throw new Error('not used')
  }),
  createServiceClient: vi.fn(() => service.supabase),
}))

import { DELETE, POST } from '../route'

const COMPANY = '33333333-3333-4333-8333-333333333333'
const CREATE = 'rpc:create_byra_test_client'
const REMOVE = 'rpc:remove_byra_test_client'

type ErrorBody = { error: { code: string } }
type Created = { data: { company_id: string; name: string; created: boolean } }
const none = { params: Promise.resolve({}) }
const post = () => POST(createMockRequest('/api/byra/test-client', { method: 'POST' }), none as never)
const del = () => DELETE(createMockRequest('/api/byra/test-client', { method: 'DELETE' }), none as never)
const rpcArgs = (name: string) => service.calls.filter((c) => c.table === name).map((c) => c.args[0])

beforeEach(() => {
  vi.clearAllMocks()
  session.reset()
  service.reset()
  mocks.requireAuth.mockResolvedValue({ user: { id: 'anna' }, supabase: session.supabase, error: null })
  mocks.membership.mockResolvedValue({ teamId: 'team-1', teamName: 'Byrån', role: 'admin' })
  mocks.seed.mockResolvedValue(undefined)
  service.setTable(CREATE, { data: { company_id: COMPANY, created: true } })
  service.setTable(REMOVE, { data: true })
  service.setTable('company_settings', { data: [{ company_id: COMPANY, company_name: 'Testklient Demo Konsult' }] })
})

describe('POST /api/byra/test-client', () => {
  it('answers 401 without a session', async () => {
    mocks.requireAuth.mockResolvedValue({ user: null, supabase: session.supabase, error: NextResponse.json({ error: 'auth' }, { status: 401 }) })
    expect((await post()).status).toBe(401)
    expect(service.calls).toEqual([])
  })

  it('answers 403 to someone outside every byrå, and to a member who does not manage it, before anything is made', async () => {
    mocks.membership.mockResolvedValue(null)
    expect((await post()).status).toBe(403)
    mocks.membership.mockResolvedValue({ teamId: 'team-1', teamName: 'Byrån', role: 'member' })
    const { status, body } = await parseJsonResponse<ErrorBody>(await post())
    expect(status).toBe(403)
    expect(body.error.code).toBe('FORBIDDEN')
    expect(service.calls).toEqual([])
    expect(mocks.seed).not.toHaveBeenCalled()
  })

  it('makes the test client for the caller\'s byrå and seeds its books as its owner, under the caller\'s own session', async () => {
    const { status, body } = await parseJsonResponse<Created>(await post())
    expect(status).toBe(201)
    expect(body.data).toEqual({ company_id: COMPANY, name: 'Testklient Demo Konsult', created: true })
    expect(rpcArgs(CREATE)).toEqual([{ p_team_id: 'team-1', p_actor: 'anna', p_name: 'Testklient Demo Konsult' }])
    expect(mocks.seed).toHaveBeenCalledWith(
      expect.objectContaining({ supabase: session.supabase, companyId: COMPANY, userId: 'anna', companyName: 'Testklient Demo Konsult' }),
    )
  })

  it('answers the byrå\'s live test client with 200 and seeds nothing again', async () => {
    service.setTable(CREATE, { data: { company_id: COMPANY, created: false } })
    const { status, body } = await parseJsonResponse<Created>(await post())
    expect(status).toBe(200)
    expect(body.data.created).toBe(false)
    expect(mocks.seed).not.toHaveBeenCalled()
  })

  it('takes a half-seeded company away again and answers 500, so the next press starts clean', async () => {
    mocks.seed.mockRejectedValue(new Error('seed broke'))
    expect((await post()).status).toBe(500)
    expect(rpcArgs(REMOVE)).toEqual([{ p_team_id: 'team-1', p_actor: 'anna', p_company_id: COMPANY }])
  })
})

describe('DELETE /api/byra/test-client', () => {
  it('answers 401 without a session and 403 to a plain member', async () => {
    mocks.requireAuth.mockResolvedValue({ user: null, supabase: session.supabase, error: NextResponse.json({ error: 'auth' }, { status: 401 }) })
    expect((await del()).status).toBe(401)
    mocks.requireAuth.mockResolvedValue({ user: { id: 'anna' }, supabase: session.supabase, error: null })
    mocks.membership.mockResolvedValue({ teamId: 'team-1', teamName: 'Byrån', role: 'member' })
    expect((await del()).status).toBe(403)
    expect(rpcArgs(REMOVE)).toEqual([])
  })

  it('answers 404 when the byrå has no test client', async () => {
    service.setTable('company_settings', { data: [] })
    expect((await del()).status).toBe(404)
    expect(rpcArgs(REMOVE)).toEqual([])
  })

  it('archives the byrå\'s own test client', async () => {
    const { status, body } = await parseJsonResponse<{ data: { company_id: string; removed: boolean } }>(await del())
    expect(status).toBe(200)
    expect(body.data).toEqual({ company_id: COMPANY, removed: true })
    expect(rpcArgs(REMOVE)).toEqual([{ p_team_id: 'team-1', p_actor: 'anna', p_company_id: COMPANY }])
  })
})
