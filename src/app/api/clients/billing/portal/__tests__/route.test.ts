import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextResponse } from 'next/server'
import { parseJsonResponse } from '@/tests/helpers'

const service = { tag: 'service' }
const mocks = vi.hoisted(() => ({
  requireAuth: vi.fn(),
  membership: vi.fn(),
  configured: vi.fn(),
  readTeamSubscription: vi.fn(),
  createPortalSession: vi.fn(),
}))
vi.mock('@/lib/auth/require-auth', () => ({ requireAuth: (...a: unknown[]) => mocks.requireAuth(...a) }))
vi.mock('@/lib/clients/fetch-client-overview', () => ({ getByraMembership: (...a: unknown[]) => mocks.membership(...a) }))
// Choosing needs the byrå price; managing what a byrå pays for needs Stripe only.
vi.mock('@/lib/byra-billing/config', () => ({ byraBillingConfigured: () => mocks.configured(), byraPaymentsPossible: () => mocks.configured() }))
vi.mock('@/lib/stripe/team-subscription', () => ({ readTeamSubscription: (...a: unknown[]) => mocks.readTeamSubscription(...a) }))
vi.mock('@/lib/stripe/portal-session', () => ({ createPortalSession: (...a: unknown[]) => mocks.createPortalSession(...a) }))
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => service }))
vi.mock('@/lib/domains/trusted-app-origin', () => ({ resolveRequestAppOrigin: async () => 'https://byran.accounted.se' }))

import { POST } from '../route'

const sessionSupabase = { tag: 'session' }
const post = () => new Request('https://app.test/api/clients/billing/portal', { method: 'POST' })

beforeEach(() => {
  vi.clearAllMocks()
  mocks.requireAuth.mockResolvedValue({ user: { id: 'user-1', is_anonymous: false }, supabase: sessionSupabase, error: null })
  mocks.membership.mockResolvedValue({ teamId: 'team-1', teamName: 'Byrån', role: 'admin' })
  mocks.configured.mockReturnValue(true)
  mocks.readTeamSubscription.mockResolvedValue({ team_id: 'team-1', stripe_customer_id: 'cus_team' })
  mocks.createPortalSession.mockResolvedValue({ url: 'https://billing.stripe.test/p' })
})

describe('POST /api/clients/billing/portal', () => {
  it('answers 401 without a session', async () => {
    mocks.requireAuth.mockResolvedValue({ user: null, supabase: sessionSupabase, error: NextResponse.json({ error: 'auth' }, { status: 401 }) })
    expect((await POST(post())).status).toBe(401)
  })

  it('answers 403 to a plain byrå member', async () => {
    mocks.membership.mockResolvedValue({ teamId: 'team-1', teamName: 'Byrån', role: 'member' })
    expect((await POST(post())).status).toBe(403)
    expect(mocks.createPortalSession).not.toHaveBeenCalled()
  })

  it('answers 404 before the byrå has a card', async () => {
    mocks.readTeamSubscription.mockResolvedValue(null)
    expect((await POST(post())).status).toBe(404)
  })

  it("opens the card change for the byrå's customer, back on the Betalning page", async () => {
    const { status, body } = await parseJsonResponse<{ url: string }>(await POST(post()))
    expect(status).toBe(200)
    expect(body.url).toBe('https://billing.stripe.test/p')
    expect(mocks.readTeamSubscription).toHaveBeenCalledWith(service, 'team-1')
    expect(mocks.createPortalSession).toHaveBeenCalledWith(
      expect.objectContaining({
        customer: 'cus_team',
        return_url: 'https://byran.accounted.se/settings/byra-billing?ctx=byra',
        flow_data: {
          type: 'payment_method_update',
          after_completion: { type: 'redirect', redirect: { return_url: 'https://byran.accounted.se/settings/byra-billing?ctx=byra' } },
        },
      }),
    )
  })
})
