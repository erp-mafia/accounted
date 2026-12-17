import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextResponse } from 'next/server'
import { createTableMockSupabase, parseJsonResponse } from '@/tests/helpers'

const session = createTableMockSupabase()
const service = createTableMockSupabase()
const mocks = vi.hoisted(() => ({
  requireAuth: vi.fn(),
  membership: vi.fn(),
  load: vi.fn(),
  send: vi.fn(),
}))
vi.mock('@/lib/auth/require-auth', () => ({ requireAuth: (...a: unknown[]) => mocks.requireAuth(...a) }))
vi.mock('@/lib/clients/fetch-client-overview', () => ({ getByraMembership: (...a: unknown[]) => mocks.membership(...a) }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(() => {
    throw new Error('not used')
  }),
  createServiceClient: vi.fn(() => service.supabase),
}))
vi.mock('@/lib/clients/connect-link/send', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/clients/connect-link/send')>()
  return {
    SendClientLinkSchema: actual.SendClientLinkSchema,
    loadClientLinkDialog: (...a: unknown[]) => mocks.load(...a),
    sendClientLink: (...a: unknown[]) => mocks.send(...a),
  }
})

import { GET, POST } from '../route'

const CLIENT = '11111111-1111-4111-8111-111111111111'
type ErrorBody = { error: { code: string } }

const params = (companyId: string = CLIENT) => ({ params: Promise.resolve({ companyId }) })

function post(body: unknown): Request {
  return new Request(`https://app.test/api/clients/${CLIENT}/connect-link`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  session.reset()
  service.reset()
  mocks.requireAuth.mockResolvedValue({ user: { id: 'user-1' }, supabase: session.supabase, error: null })
  mocks.membership.mockResolvedValue({ teamId: 'team-1', teamName: 'Byrån AB', role: 'member' })
  session.setTable('companies', { data: { id: CLIENT } })
})

describe('GET /api/clients/:companyId/connect-link', () => {
  it('answers 401 without a session', async () => {
    mocks.requireAuth.mockResolvedValue({ error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }) })
    const res = await GET(new Request('https://app.test'), params())
    expect(res.status).toBe(401)
    expect(mocks.load).not.toHaveBeenCalled()
  })

  it('answers 403 outside a byrå team', async () => {
    mocks.membership.mockResolvedValue(null)
    const res = await GET(new Request('https://app.test'), params())
    expect(res.status).toBe(403)
  })

  it('answers 404 for a company that is not a live client of the team, and for a malformed id', async () => {
    session.setTable('companies', { data: null })
    expect((await GET(new Request('https://app.test'), params())).status).toBe(404)
    expect((await GET(new Request('https://app.test'), params('not-a-uuid'))).status).toBe(404)
    expect(mocks.load).not.toHaveBeenCalled()
  })

  it('answers the dialog view for a client', async () => {
    mocks.load.mockResolvedValue({ steps: [], defaults: ['bank'], latest: null, suggested_email: null })
    const res = await GET(new Request('https://app.test'), params())
    expect(res.status).toBe(200)
    const body = (await parseJsonResponse<{ data: { defaults: string[] } }>(res)).body
    expect(body.data.defaults).toEqual(['bank'])
    expect(mocks.load).toHaveBeenCalledWith(session.supabase, service.supabase, { teamId: 'team-1', companyId: CLIENT, userId: 'user-1' })
  })
})

describe('POST /api/clients/:companyId/connect-link', () => {
  it('answers 400 for an address that is not one, or a step that does not exist', async () => {
    expect((await POST(post({ email: 'nope' }), params())).status).toBe(400)
    expect((await POST(post({ email: 'anna@example.se', steps: ['fortnox'] }), params())).status).toBe(400)
    expect(mocks.send).not.toHaveBeenCalled()
  })

  it('sends the link with the address lowercased and answers 201 with the URL', async () => {
    mocks.send.mockResolvedValue({ ok: true, data: { url: 'https://app.test/anslut/x', expires_at: '2027-01-15T10:00:00Z', email_sent: true, steps: ['bank'] } })
    const res = await POST(post({ email: ' Anna@Example.se ', steps: ['bank'], note: '  Hej Anna  ' }), params())
    expect(res.status).toBe(201)
    const body = (await parseJsonResponse<{ data: { url: string; email_sent: boolean } }>(res)).body
    expect(body.data).toMatchObject({ url: 'https://app.test/anslut/x', email_sent: true })
    expect(mocks.send).toHaveBeenCalledWith(
      session.supabase,
      service.supabase,
      { teamId: 'team-1', companyId: CLIENT, userId: 'user-1' },
      { email: 'anna@example.se', steps: ['bank'], note: 'Hej Anna' },
      expect.anything(),
    )
  })

  it('answers the refusal when there is nothing to ask for', async () => {
    mocks.send.mockResolvedValue({ ok: false, code: 'CLIENT_LINK_NOTHING_TO_ASK' })
    const res = await POST(post({ email: 'anna@example.se' }), params())
    expect(res.status).toBe(409)
    expect(((await parseJsonResponse<ErrorBody>(res)).body).error.code).toBe('CLIENT_LINK_NOTHING_TO_ASK')
  })
})
