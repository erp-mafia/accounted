import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextResponse } from 'next/server'
import { parseJsonResponse } from '@/tests/helpers'

const service = { tag: 'service' }
const mocks = vi.hoisted(() => ({
  requireAuth: vi.fn(),
  membership: vi.fn(),
  list: vi.fn(),
  request: vi.fn(),
  mail: vi.fn(),
}))
vi.mock('@/lib/auth/require-auth', () => ({ requireAuth: (...a: unknown[]) => mocks.requireAuth(...a) }))
vi.mock('@/lib/clients/fetch-client-overview', () => ({ getByraMembership: (...a: unknown[]) => mocks.membership(...a) }))
vi.mock('@/lib/clients/take-in', () => ({
  listTakeInCandidates: (...a: unknown[]) => mocks.list(...a),
  requestTakeIn: (...a: unknown[]) => mocks.request(...a),
  TAKE_IN_DECLINE_PAUSE_DAYS: 30,
}))
vi.mock('@/lib/email/send-take-in-request', () => ({ sendTakeInRequestMail: (...a: unknown[]) => mocks.mail(...a) }))
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => service }))

import { GET, POST } from '../route'

const COMPANY = '11111111-1111-4111-8111-111111111111'
const sessionSupabase = { tag: 'session' }
const candidate = { companyId: COMPANY, name: 'Kundbolaget AB', orgNumber: '556677-8899', pending: false, declined: false, ownedByYou: false }

function post(body: unknown): Request {
  return new Request('https://app.test/api/clients/take-in', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
}

type ErrorBody = { error: { code: string; message: string } }

beforeEach(() => {
  vi.clearAllMocks()
  mocks.requireAuth.mockResolvedValue({ user: { id: 'user-1' }, supabase: sessionSupabase, error: null })
  mocks.membership.mockResolvedValue({ teamId: 'team-1', teamName: 'Byrån', role: 'admin', teamRole: 'admin' })
  mocks.list.mockResolvedValue([candidate])
  mocks.request.mockResolvedValue({ ok: true, created: true, moved: false, candidate: { ...candidate, pending: true } })
  mocks.mail.mockResolvedValue({ emailSent: true })
})

describe('GET /api/clients/take-in', () => {
  it('answers 401 without a session', async () => {
    mocks.requireAuth.mockResolvedValue({ user: null, supabase: sessionSupabase, error: NextResponse.json({ error: 'auth' }, { status: 401 }) })
    expect((await GET()).status).toBe(401)
    expect(mocks.list).not.toHaveBeenCalled()
  })

  it("answers 403 to a byrå member who is not the byrå's owner or admin", async () => {
    mocks.membership.mockResolvedValue({ teamId: 'team-1', teamName: 'Byrån', role: 'member', teamRole: 'member' })
    const { status, body } = await parseJsonResponse<ErrorBody>(await GET())
    expect(status).toBe(403)
    expect(body.error.code).toBe('FORBIDDEN')
  })

  it('lists them for an admin limited to chosen clients too: a new client is theirs to bring in', async () => {
    mocks.membership.mockResolvedValue({ teamId: 'team-1', teamName: 'Byrån', role: 'member', teamRole: 'admin' })
    expect((await GET()).status).toBe(200)
  })

  it('answers 403 outside every byrå team', async () => {
    mocks.membership.mockResolvedValue(null)
    expect((await GET()).status).toBe(403)
  })

  it("lists the caller's candidates for the caller's byrå", async () => {
    const { status, body } = await parseJsonResponse<{ data: { companies: unknown[] } }>(await GET())
    expect(status).toBe(200)
    expect(body.data.companies).toEqual([candidate])
    expect(mocks.membership).toHaveBeenCalledWith(sessionSupabase, 'user-1')
    expect(mocks.list).toHaveBeenCalledWith(service, { userId: 'user-1', teamId: 'team-1' })
  })
})

describe('POST /api/clients/take-in', () => {
  it('answers 401 without a session', async () => {
    mocks.requireAuth.mockResolvedValue({ user: null, supabase: sessionSupabase, error: NextResponse.json({ error: 'auth' }, { status: 401 }) })
    expect((await POST(post({ company_id: COMPANY }))).status).toBe(401)
    expect(mocks.request).not.toHaveBeenCalled()
  })

  it('answers 403 to a plain byrå member', async () => {
    mocks.membership.mockResolvedValue({ teamId: 'team-1', teamName: 'Byrån', role: 'member', teamRole: 'member' })
    expect((await POST(post({ company_id: COMPANY }))).status).toBe(403)
    expect(mocks.request).not.toHaveBeenCalled()
  })

  it('answers 400 without a company id', async () => {
    expect((await POST(post({}))).status).toBe(400)
    expect((await POST(post({ company_id: 'nope' }))).status).toBe(400)
    expect(mocks.request).not.toHaveBeenCalled()
  })

  it('answers 404 for a company that is not among the candidates', async () => {
    mocks.request.mockResolvedValue({ ok: false, reason: 'not_found' })
    const { status, body } = await parseJsonResponse<ErrorBody>(await POST(post({ company_id: COMPANY })))
    expect(status).toBe(404)
    expect(body.error.code).toBe('NOT_FOUND')
    expect(mocks.mail).not.toHaveBeenCalled()
  })

  it('answers 409 while another byrå waits on the owner', async () => {
    mocks.request.mockResolvedValue({ ok: false, reason: 'pending_elsewhere' })
    const { status, body } = await parseJsonResponse<ErrorBody>(await POST(post({ company_id: COMPANY })))
    expect(status).toBe(409)
    expect(body.error.code).toBe('CONFLICT')
    expect(mocks.mail).not.toHaveBeenCalled()
  })

  it('answers 409 while the pause after the owner said no runs', async () => {
    mocks.request.mockResolvedValue({ ok: false, reason: 'declined' })
    const { status, body } = await parseJsonResponse<ErrorBody>(await POST(post({ company_id: COMPANY })))
    expect(status).toBe(409)
    expect(body.error.message).toContain('30 dagar')
    expect(mocks.mail).not.toHaveBeenCalled()
  })

  it("asks and mails the company's owners once", async () => {
    const { status, body } = await parseJsonResponse<{ data: { created: boolean; email_sent: boolean } }>(await POST(post({ company_id: COMPANY })))
    expect(status).toBe(200)
    expect(body.data).toMatchObject({ created: true, email_sent: true })
    expect(mocks.request).toHaveBeenCalledWith(service, { userId: 'user-1', teamId: 'team-1', companyId: COMPANY })
    expect(mocks.mail).toHaveBeenCalledWith(
      service,
      expect.objectContaining({ companyId: COMPANY, companyName: 'Kundbolaget AB', byraName: 'Byrån', requesterId: 'user-1' }),
    )
  })

  it('answers 409 when the move of a company the caller owns is refused', async () => {
    mocks.request.mockResolvedValue({ ok: false, reason: 'refused', message: 'already a byrå client' })
    const { status, body } = await parseJsonResponse<ErrorBody>(await POST(post({ company_id: COMPANY })))
    expect(status).toBe(409)
    expect(body.error.message).toContain('ladda om')
    expect(mocks.mail).not.toHaveBeenCalled()
  })

  it('moves a company the caller owns at once and mails nobody', async () => {
    mocks.request.mockResolvedValue({ ok: true, created: false, moved: true, candidate: { ...candidate, ownedByYou: true } })
    const { status, body } = await parseJsonResponse<{ data: { created: boolean; moved: boolean; email_sent: boolean } }>(await POST(post({ company_id: COMPANY })))
    expect(status).toBe(200)
    expect(body.data).toMatchObject({ created: false, moved: true, email_sent: false })
    expect(mocks.mail).not.toHaveBeenCalled()
  })

  it('mails nobody when the ask was already open', async () => {
    mocks.request.mockResolvedValue({ ok: true, created: false, moved: false, candidate: { ...candidate, pending: true } })
    const { status, body } = await parseJsonResponse<{ data: { created: boolean; email_sent: boolean } }>(await POST(post({ company_id: COMPANY })))
    expect(status).toBe(200)
    expect(body.data).toMatchObject({ created: false, email_sent: false })
    expect(mocks.mail).not.toHaveBeenCalled()
  })
})
