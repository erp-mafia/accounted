import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextResponse } from 'next/server'
import { createMockRequest, createTableMockSupabase, parseJsonResponse } from '@/tests/helpers'

const session = createTableMockSupabase()
const service = createTableMockSupabase()
const mocks = vi.hoisted(() => ({ requireAuth: vi.fn(), membership: vi.fn() }))
vi.mock('@/lib/auth/require-auth', () => ({ requireAuth: (...a: unknown[]) => mocks.requireAuth(...a) }))
vi.mock('@/lib/clients/fetch-client-overview', () => ({ getByraMembership: (...a: unknown[]) => mocks.membership(...a) }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(() => {
    throw new Error('not used')
  }),
  createServiceClient: vi.fn(() => service.supabase),
}))

import { PUT } from '../route'

const KEY = '11111111-1111-4111-8111-111111111111'
const CLIENT = '22222222-2222-4222-8222-222222222222'
const SET = 'rpc:set_connection_limits'

type ErrorBody = { error: { code: string } }
const body = (over: Record<string, unknown> = {}) => ({ paused: false, levels: { 'bookkeeping.write': 'propose' }, exceptions: [], ...over })
const put = (payload: unknown, keyId = KEY) =>
  PUT(createMockRequest(`/api/byra/access/connections/${keyId}/limits`, { method: 'PUT', body: payload as Record<string, unknown> }), { params: Promise.resolve({ keyId }) })
const saved = () => service.calls.filter((c) => c.table === SET).map((c) => c.args[0])

beforeEach(() => {
  vi.clearAllMocks()
  session.reset()
  service.reset()
  mocks.requireAuth.mockResolvedValue({ user: { id: 'anna' }, supabase: session.supabase, error: null })
  mocks.membership.mockResolvedValue({ teamId: 'team-1', teamName: 'Byrån', role: 'owner' })
  service.setTable('api_keys', { data: { user_id: 'johan', agent_identity_id: 'agent-1' } })
  service.setTable(SET, { data: [] })
  session.setTable('team_members', { data: { user_id: 'johan' } })
  session.setTable('companies', { data: [{ id: CLIENT }] })
})

describe('PUT /api/byra/access/connections/:keyId/limits', () => {
  it('answers 401 without a session', async () => {
    mocks.requireAuth.mockResolvedValue({ user: null, supabase: session.supabase, error: NextResponse.json({ error: 'auth' }, { status: 401 }) })
    expect((await put(body())).status).toBe(401)
    expect(saved()).toEqual([])
  })

  it('answers 403 to a member who does not manage the byrå, before any key is read', async () => {
    mocks.membership.mockResolvedValue({ teamId: 'team-1', teamName: 'Byrån', role: 'member' })
    expect((await put(body())).status).toBe(403)
    expect(service.calls).toEqual([])
  })

  it.each([
    ['a level that widens', body({ levels: { 'bookkeeping.write': 'self' } })],
    ['reading the books, which is a pause', body({ levels: { 'bookkeeping.read': 'never' } })],
    ['proposing to read pay', body({ levels: { 'payroll.read': 'propose' } })],
    ['a permission no agent holds', body({ levels: { settings: 'never' } })],
    ['two exceptions for one client', body({ exceptions: [{ company_id: CLIENT, paused: true, levels: {} }, { company_id: CLIENT, paused: false, levels: {} }] })],
    ['a field it does not know', body({ team_id: 'other' })],
  ])('answers 400 for %s', async (_name, payload) => {
    expect((await put(payload)).status).toBe(400)
    expect(saved()).toEqual([])
  })

  it('answers 400 for a key id that is not a uuid', async () => {
    expect((await put(body(), 'nope')).status).toBe(400)
  })

  it('answers 404 for a revoked or unknown key, and for a connection that acts for someone outside the byrå', async () => {
    service.setTable('api_keys', { data: null })
    expect((await put(body())).status).toBe(404)
    service.setTable('api_keys', { data: { user_id: 'lina', agent_identity_id: 'agent-9' } })
    session.setTable('team_members', { data: null })
    expect((await put(body())).status).toBe(404)
    expect(saved()).toEqual([])
  })

  it('answers 400 for an exception at a company that is not a client of the byrå', async () => {
    session.setTable('companies', { data: [] })
    const { status, body: answer } = await parseJsonResponse<ErrorBody>(await put(body({ exceptions: [{ company_id: CLIENT, paused: true, levels: {} }] })))
    expect(status).toBe(400)
    expect(answer.error.code).toBe('VALIDATION_ERROR')
    expect(saved()).toEqual([])
  })

  it('replaces the whole set on the agent identity, in the name of the one who saved', async () => {
    const { status, body: answer } = await parseJsonResponse<{ data: unknown }>(await put(body({ exceptions: [{ company_id: CLIENT, paused: true, levels: {} }] })))
    expect(status).toBe(200)
    expect(saved()).toEqual([
      {
        p_team_id: 'team-1',
        p_agent_identity_id: 'agent-1',
        p_actor: 'anna',
        p_limits: [
          { company_id: null, paused: false, levels: { 'bookkeeping.write': 'propose' } },
          { company_id: CLIENT, paused: true, levels: {} },
        ],
      },
    ])
    expect(answer.data).toEqual({ paused: false, levels: { 'bookkeeping.write': 'propose' }, exceptions: [{ companyId: CLIENT, paused: true, levels: {} }] })
  })

  it('answers an error when the save fails', async () => {
    service.setTable(SET, { data: null, error: { code: '42501', message: 'CONNECTION_LIMITS_FORBIDDEN' } })
    expect((await put(body())).status).toBeGreaterThanOrEqual(400)
  })
})
