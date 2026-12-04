import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextResponse } from 'next/server'
import { parseJsonResponse } from '@/tests/helpers'

const service = { tag: 'service' }
const stripe = { tag: 'stripe' }
const mocks = vi.hoisted(() => ({
  requireAuth: vi.fn(),
  membership: vi.fn(),
  configured: vi.fn(),
  payments: vi.fn(),
  activate: vi.fn(),
  request: vi.fn(),
  stop: vi.fn(),
}))
vi.mock('@/lib/auth/require-auth', () => ({ requireAuth: (...a: unknown[]) => mocks.requireAuth(...a) }))
vi.mock('@/lib/clients/fetch-client-overview', () => ({ getByraMembership: (...a: unknown[]) => mocks.membership(...a) }))
// Choosing needs the byrå price; managing what a byrå pays for needs Stripe only.
vi.mock('@/lib/byra-billing/config', () => ({ byraBillingConfigured: () => mocks.configured(), byraPaymentsPossible: () => mocks.payments() }))
vi.mock('@/lib/byra-billing/actions', () => ({
  activateByraPays: (...a: unknown[]) => mocks.activate(...a),
  requestCompanyPays: (...a: unknown[]) => mocks.request(...a),
  stopByraPays: (...a: unknown[]) => mocks.stop(...a),
}))
vi.mock('@/lib/stripe/client', () => ({ getStripe: () => stripe }))
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => service }))
vi.mock('@/lib/domains/trusted-app-origin', () => ({ resolveRequestAppOrigin: async () => 'https://byran.accounted.se' }))

import { DELETE, POST } from '../route'

const COMPANY = '11111111-1111-4111-8111-111111111111'
const sessionSupabase = { tag: 'session' }
const context = (companyId = COMPANY) => ({ params: Promise.resolve({ companyId }) })

function post(body: unknown): Request {
  return new Request(`https://app.test/api/clients/${COMPANY}/access`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', cookie: 'gnubok-locale=en' },
    body: JSON.stringify(body),
  })
}
const del = () => new Request(`https://app.test/api/clients/${COMPANY}/access`, { method: 'DELETE' })

type ErrorBody = { error: { code: string; message: string } }

beforeEach(() => {
  vi.clearAllMocks()
  mocks.requireAuth.mockResolvedValue({ user: { id: 'user-1', email: 'agare@byran.se', is_anonymous: false }, supabase: sessionSupabase, error: null })
  mocks.membership.mockResolvedValue({ teamId: 'team-1', teamName: 'Byrån', role: 'owner' })
  mocks.configured.mockReturnValue(true)
  mocks.payments.mockReturnValue(true)
  mocks.activate.mockResolvedValue({ ok: true, kind: 'activated' })
  mocks.request.mockResolvedValue({ ok: true, recipients: 2 })
  mocks.stop.mockResolvedValue({ ok: true })
})

describe('POST /api/clients/:companyId/access', () => {
  it('answers 401 without a session', async () => {
    mocks.requireAuth.mockResolvedValue({ user: null, supabase: sessionSupabase, error: NextResponse.json({ error: 'auth' }, { status: 401 }) })
    expect((await POST(post({ payer: 'byra' }), context())).status).toBe(401)
    expect(mocks.activate).not.toHaveBeenCalled()
  })

  it("answers 403 to a byrå member who is not the byrå's owner or admin, and outside every byrå", async () => {
    mocks.membership.mockResolvedValue({ teamId: 'team-1', teamName: 'Byrån', role: 'member' })
    const { status, body } = await parseJsonResponse<ErrorBody>(await POST(post({ payer: 'byra' }), context()))
    expect(status).toBe(403)
    expect(body.error.code).toBe('FORBIDDEN')
    mocks.membership.mockResolvedValue(null)
    expect((await POST(post({ payer: 'byra' }), context())).status).toBe(403)
    expect(mocks.activate).not.toHaveBeenCalled()
  })

  it('answers 403 to an anonymous demo user', async () => {
    mocks.requireAuth.mockResolvedValue({ user: { id: 'anon', is_anonymous: true }, supabase: sessionSupabase, error: null })
    expect((await POST(post({ payer: 'byra' }), context())).status).toBe(403)
  })

  it('answers 409 where byrå billing is off', async () => {
    mocks.configured.mockReturnValue(false)
    const { status, body } = await parseJsonResponse<ErrorBody>(await POST(post({ payer: 'byra' }), context()))
    expect(status).toBe(409)
    expect(body.error.code).toBe('CONFLICT')
    expect(mocks.activate).not.toHaveBeenCalled()
  })

  it('answers 400 without a valid payer', async () => {
    expect((await POST(post({}), context())).status).toBe(400)
    expect((await POST(post({ payer: 'someone' }), context())).status).toBe(400)
  })

  it('answers 404 for a company id that is not a uuid, or not the byrå client', async () => {
    expect((await POST(post({ payer: 'byra' }), context('nope'))).status).toBe(404)
    mocks.activate.mockResolvedValue({ ok: false, reason: 'not_client' })
    expect((await POST(post({ payer: 'byra' }), context())).status).toBe(404)
  })

  it('activates on the byrå subscription for the caller and the byrå', async () => {
    const { status, body } = await parseJsonResponse<{ data: { kind: string } }>(await POST(post({ payer: 'byra' }), context()))
    expect(status).toBe(200)
    expect(body.data).toEqual({ kind: 'activated' })
    expect(mocks.activate).toHaveBeenCalledWith(service, stripe, {
      teamId: 'team-1',
      teamName: 'Byrån',
      companyId: COMPANY,
      userId: 'user-1',
      userEmail: 'agare@byran.se',
      appOrigin: 'https://byran.accounted.se',
      locale: 'en',
    })
  })

  it('hands back the Checkout URL for the first company', async () => {
    mocks.activate.mockResolvedValue({ ok: true, kind: 'checkout', url: 'https://checkout.stripe.test/s' })
    const { body } = await parseJsonResponse<{ data: { kind: string; url: string } }>(await POST(post({ payer: 'byra' }), context()))
    expect(body.data).toEqual({ kind: 'checkout', url: 'https://checkout.stripe.test/s' })
  })

  it('answers 409 while another change to the byrå payment is under way', async () => {
    mocks.activate.mockResolvedValue({ ok: false, reason: 'busy' })
    expect((await POST(post({ payer: 'byra' }), context())).status).toBe(409)
    mocks.stop.mockResolvedValue({ ok: false, reason: 'busy' })
    expect((await DELETE(del(), context())).status).toBe(409)
  })

  it('answers 409 for a company that pays its own subscription', async () => {
    mocks.activate.mockResolvedValue({ ok: false, reason: 'company_pays' })
    const { status, body } = await parseJsonResponse<ErrorBody>(await POST(post({ payer: 'byra' }), context()))
    expect(status).toBe(409)
    expect(body.error.message).toMatch(/eget abonnemang/)
    mocks.request.mockResolvedValue({ ok: false, reason: 'company_pays' })
    expect((await POST(post({ payer: 'company' }), context())).status).toBe(409)
  })

  it('answers 409 for a byrå whose agreement already covers every client', async () => {
    mocks.activate.mockResolvedValue({ ok: false, reason: 'agreement' })
    expect((await POST(post({ payer: 'byra' }), context())).status).toBe(409)
    mocks.request.mockResolvedValue({ ok: false, reason: 'agreement' })
    expect((await POST(post({ payer: 'company' }), context())).status).toBe(409)
  })

  it('answers 409 while the byrå payment is due', async () => {
    mocks.activate.mockResolvedValue({ ok: false, reason: 'payment_due' })
    const { status, body } = await parseJsonResponse<ErrorBody>(await POST(post({ payer: 'byra' }), context()))
    expect(status).toBe(409)
    expect(body.error.message).toMatch(/betalning/i)
  })

  it('asks the company to pay itself', async () => {
    const { status, body } = await parseJsonResponse<{ data: unknown }>(await POST(post({ payer: 'company' }), context()))
    expect(status).toBe(200)
    expect(body.data).toEqual({ kind: 'requested', recipients: 2 })
    expect(mocks.request).toHaveBeenCalledWith(service, expect.objectContaining({ teamId: 'team-1', teamName: 'Byrån', companyId: COMPANY, userId: 'user-1' }))
  })

  it('answers 429 with the date of the next reminder', async () => {
    mocks.request.mockResolvedValue({ ok: false, reason: 'recently_requested', nextAt: '2026-12-10T08:00:00.000Z' })
    const response = await POST(post({ payer: 'company' }), context())
    const { status, body } = await parseJsonResponse<ErrorBody & { error: { details?: { next_at?: string } } }>(response)
    expect(status).toBe(429)
    expect(body.error.code).toBe('RATE_LIMITED')
    expect(body.error.details?.next_at).toBe('2026-12-10T08:00:00.000Z')
  })

  it('answers 409 for a company with nobody to mail and one the byrå pays for, 503 when the mail failed', async () => {
    mocks.request.mockResolvedValue({ ok: false, reason: 'no_recipient' })
    expect((await POST(post({ payer: 'company' }), context())).status).toBe(409)
    mocks.request.mockResolvedValue({ ok: false, reason: 'already_byra' })
    expect((await POST(post({ payer: 'company' }), context())).status).toBe(409)
    mocks.request.mockResolvedValue({ ok: false, reason: 'mail_failed' })
    expect((await POST(post({ payer: 'company' }), context())).status).toBe(503)
  })

  it('answers 500 when Stripe throws', async () => {
    mocks.activate.mockRejectedValue(new Error('stripe down'))
    expect((await POST(post({ payer: 'byra' }), context())).status).toBe(500)
  })
})

describe('DELETE /api/clients/:companyId/access', () => {
  it('answers 401 without a session and 403 to a plain member', async () => {
    mocks.requireAuth.mockResolvedValue({ user: null, supabase: sessionSupabase, error: NextResponse.json({ error: 'auth' }, { status: 401 }) })
    expect((await DELETE(del(), context())).status).toBe(401)
    mocks.requireAuth.mockResolvedValue({ user: { id: 'user-1', is_anonymous: false }, supabase: sessionSupabase, error: null })
    mocks.membership.mockResolvedValue({ teamId: 'team-1', teamName: 'Byrån', role: 'member' })
    expect((await DELETE(del(), context())).status).toBe(403)
    expect(mocks.stop).not.toHaveBeenCalled()
  })

  it('answers 404 for a company the byrå does not pay for', async () => {
    mocks.stop.mockResolvedValue({ ok: false, reason: 'not_paid_by_byra' })
    expect((await DELETE(del(), context())).status).toBe(404)
  })

  it('still stops a company the byrå pays for after the byrå price is taken away, but chooses for none', async () => {
    mocks.configured.mockReturnValue(false)
    expect((await DELETE(del(), context())).status).toBe(200)
    expect((await POST(post({ payer: 'byra' }), context())).status).toBe(409)
    mocks.payments.mockReturnValue(false)
    expect((await DELETE(del(), context())).status).toBe(409)
  })

  it('stops paying for the company', async () => {
    const { status, body } = await parseJsonResponse<{ data: unknown }>(await DELETE(del(), context()))
    expect(status).toBe(200)
    expect(body.data).toEqual({ kind: 'stopped' })
    expect(mocks.stop).toHaveBeenCalledWith(service, stripe, { teamId: 'team-1', companyId: COMPANY })
  })
})
