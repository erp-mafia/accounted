import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextResponse } from 'next/server'
import { createTableMockSupabase, parseJsonResponse } from '@/tests/helpers'

const session = createTableMockSupabase()
const mocks = vi.hoisted(() => ({
  requireAuth: vi.fn(),
  membership: vi.fn(),
}))
vi.mock('@/lib/auth/require-auth', () => ({ requireAuth: (...a: unknown[]) => mocks.requireAuth(...a) }))
vi.mock('@/lib/clients/fetch-client-overview', () => ({ getByraMembership: (...a: unknown[]) => mocks.membership(...a) }))
// Counts only, on the caller's own session.
vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(() => {
    throw new Error('not used')
  }),
  createServiceClient: vi.fn(() => {
    throw new Error('not used')
  }),
}))

import { GET } from '../route'

const KEY = '11111111-1111-4111-8111-111111111111'
const ANNA = '33333333-3333-4333-8333-333333333333'

type ErrorBody = { error: { code: string } }
type DataBody = { data: { calls: number; failed: number; waited: number } }

const call = (keyId = KEY) => GET(new Request(`https://app.test/api/byra/access/connections/${keyId}/calls`), { params: Promise.resolve({ keyId }) })

beforeEach(() => {
  vi.clearAllMocks()
  session.reset()
  mocks.requireAuth.mockResolvedValue({ user: { id: ANNA }, supabase: session.supabase, error: null })
  mocks.membership.mockResolvedValue({ teamId: 'team-1', teamName: 'Byrån', role: 'owner' })
  session.setTable('companies', { data: [{ id: 'c1' }, { id: 'c2' }] })
  // One count per filter: every call, the refused ones, the ones that waited.
  session.setTable('event_log', (chain) => {
    const filters = chain.filter((c) => c.method === 'eq').map((c) => c.args[0])
    if (filters.includes('data->>errorKind')) return { data: null, count: 31 }
    if (filters.includes('data->>isError')) return { data: null, count: 4 }
    return { data: null, count: 1812 }
  })
})

describe('GET /api/byra/access/connections/:keyId/calls', () => {
  it('answers 401 without a session', async () => {
    mocks.requireAuth.mockResolvedValue({ user: null, supabase: session.supabase, error: NextResponse.json({ error: 'auth' }, { status: 401 }) })
    expect((await call()).status).toBe(401)
  })

  it('answers 403 to a member who does not manage the byrå', async () => {
    mocks.membership.mockResolvedValue({ teamId: 'team-1', teamName: 'Byrån', role: 'member' })
    const { status, body } = await parseJsonResponse<ErrorBody>(await call())
    expect(status).toBe(403)
    expect(body.error.code).toBe('FORBIDDEN')
    expect(session.supabase.from).not.toHaveBeenCalled()
  })

  it('answers 400 for a key id that is not a uuid', async () => {
    const { status } = await parseJsonResponse<ErrorBody>(await call('nope'))
    expect(status).toBe(400)
  })

  it('counts the calls, the refusals and the waits of the last day at the team’s clients', async () => {
    const { status, body } = await parseJsonResponse<DataBody>(await call())
    expect(status).toBe(200)
    expect(body.data).toEqual({ calls: 1812, failed: 4, waited: 31 })
    const logReads = session.calls.filter((c) => c.table === 'event_log')
    expect(logReads.filter((c) => c.method === 'in').every((c) => c.args[0] === 'company_id')).toBe(true)
    expect(logReads.some((c) => c.method === 'eq' && c.args[0] === 'data->>actorId' && c.args[1] === KEY)).toBe(true)
  })

  it('counts nothing for a byrå without clients', async () => {
    session.setTable('companies', { data: [] })
    const { body } = await parseJsonResponse<DataBody>(await call())
    expect(body.data).toEqual({ calls: 0, failed: 0, waited: 0 })
    expect(session.calls.some((c) => c.table === 'event_log')).toBe(false)
  })
})
