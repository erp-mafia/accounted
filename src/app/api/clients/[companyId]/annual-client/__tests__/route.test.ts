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
// The route writes on the caller's own session; the service role must never be reached.
vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(() => {
    throw new Error('not used')
  }),
  createServiceClient: vi.fn(() => {
    throw new Error('not used')
  }),
}))

import { PUT } from '../route'

const CLIENT = '11111111-1111-4111-8111-111111111111'

type ErrorBody = { error: { code: string } }
type DataBody = { data: { company_id: string; annual: boolean } }

function request(body: unknown): Request {
  return new Request(`https://app.test/api/clients/${CLIENT}/annual-client`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
}

const params = (companyId: string = CLIENT) => ({ params: Promise.resolve({ companyId }) })

/** The read and the update both hit companies; answer each by its chain. */
function companies(read: unknown, update: unknown) {
  session.setTable('companies', (chain) => (chain.some((c) => c.method === 'update') ? { data: update } : { data: read }))
}

beforeEach(() => {
  vi.clearAllMocks()
  session.reset()
  mocks.requireAuth.mockResolvedValue({ user: { id: 'user-1', email: 'byra@example.com' }, supabase: session.supabase, error: null })
  mocks.membership.mockResolvedValue({ teamId: 'team-1', teamName: 'Byrån', role: 'admin' })
  companies({ id: CLIENT }, { id: CLIENT, byra_annual_client: true })
})

describe('PUT /api/clients/:companyId/annual-client', () => {
  it('answers 401 without a session', async () => {
    mocks.requireAuth.mockResolvedValue({ user: null, supabase: session.supabase, error: NextResponse.json({ error: 'auth' }, { status: 401 }) })
    expect((await PUT(request({ annual: true }), params())).status).toBe(401)
    expect(session.supabase.from).not.toHaveBeenCalled()
  })

  it('is for the owners and admins of a byrå: 403 for everyone else, with nothing written', async () => {
    for (const membership of [null, { teamId: 'team-1', teamName: 'Byrån', role: 'member' }]) {
      mocks.membership.mockResolvedValue(membership)
      const { status, body } = await parseJsonResponse<ErrorBody>(await PUT(request({ annual: true }), params()))
      expect(status).toBe(403)
      expect(body.error.code).toBe('FORBIDDEN')
    }
    expect(session.payloads('companies', 'update')).toEqual([])
  })

  it('refuses a body that is not a yes or no', async () => {
    for (const body of [{}, { annual: null }, { annual: 'annual' }, { annual: 1 }]) {
      expect((await PUT(request(body), params())).status, JSON.stringify(body)).toBe(400)
    }
    expect(session.payloads('companies', 'update')).toEqual([])
  })

  it("answers 404 for an id that is no uuid and for a company that is not the team's live client", async () => {
    expect((await PUT(request({ annual: true }), params('nope'))).status).toBe(404)

    companies(null, null)
    expect((await PUT(request({ annual: true }), params())).status).toBe(404)
    expect(session.findCalls('companies', 'eq')).toContainEqual(['team_id', 'team-1'])
    expect(session.payloads('companies', 'update')).toEqual([])
  })

  it('answers 403 when the update reaches no row (no admin role in the client)', async () => {
    companies({ id: CLIENT }, null)
    expect((await PUT(request({ annual: true }), params())).status).toBe(403)
  })

  it('marks the client, and takes the mark back', async () => {
    const marked = await parseJsonResponse<DataBody>(await PUT(request({ annual: true }), params()))
    expect(marked).toMatchObject({ status: 200, body: { data: { company_id: CLIENT, annual: true } } })

    companies({ id: CLIENT }, { id: CLIENT, byra_annual_client: false })
    const cleared = await parseJsonResponse<DataBody>(await PUT(request({ annual: false }), params()))
    expect(cleared).toMatchObject({ status: 200, body: { data: { company_id: CLIENT, annual: false } } })
    expect(session.payloads('companies', 'update')).toEqual([{ byra_annual_client: true }, { byra_annual_client: false }])
  })
})
