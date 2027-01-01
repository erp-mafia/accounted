/**
 * Tests for GET /api/billing/status.
 *
 * Focus: the isPaying classification. 'trialing' must count as paying since
 * checkout defers the first charge to the trial end (the card is committed),
 * while a company with no subscription stays on the upgrade path.
 *
 * The route relays getCompanyEntitlements (the one definition of "paid"), so
 * these run the real resolver over mocked rows rather than mocking it.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { parseJsonResponse } from '@/tests/helpers'
import type { CompanyRole } from '@/types'

type TableResult = { data: unknown; error?: unknown }
function makeSupabase(byTable: Record<string, TableResult>) {
  const chainFor = (table: string) => {
    const result = byTable[table] ?? { data: null, error: null }
    const chain: unknown = new Proxy(
      {},
      {
        get(_t, prop) {
          if (prop === 'then') {
            return (resolve: (v: unknown) => void) =>
              resolve({ data: result.data ?? null, error: result.error ?? null })
          }
          return () => chain
        },
      },
    )
    return chain
  }
  // getCompanyEntitlements reads its grant rows through this RPC.
  const rpc = (fn: string) => {
    const result = fn === 'company_capability_grant_rows' ? byTable.capability_grants : undefined
    return Promise.resolve({ data: result?.data ?? null, error: result?.error ?? null })
  }
  return { from: (t: string) => chainFor(t), rpc }
}

const requireAuthMock = vi.fn()
vi.mock('@/lib/auth/require-auth', () => ({
  requireAuth: (...args: unknown[]) => requireAuthMock(...args),
}))

// The caller's role, as the resolver reports it beside the company.
let callerRole: CompanyRole | undefined
vi.mock('@/lib/company/context', () => ({
  requireCompanyId: vi.fn(async (_supabase: unknown, _userId: string, facts?: { role?: CompanyRole }) => {
    if (facts && callerRole) facts.role = callerRole
    return '11111111-1111-4111-8111-111111111111'
  }),
}))

vi.mock('@/lib/sandbox/guard', () => ({
  isSandboxCompany: vi.fn().mockResolvedValue(false),
}))

// Service client for the WL-10 team-agreement lookup (end clients cannot read
// the byrå team or its grants under RLS, so the route uses the service role).
let serviceByTable: Record<string, TableResult> = {}
const createServiceClientMock = vi.fn(() => makeSupabase(serviceByTable))
vi.mock('@/lib/supabase/server', () => ({
  createServiceClient: () => createServiceClientMock(),
  createClient: vi.fn(),
}))

// The first charge date asks Stripe whether a trialing subscription is still
// due to be charged: a trial cancelled in the portal stays 'trialing' in our
// row until it lapses without a charge.
const subscriptionsRetrieve = vi.fn()
// A byrå's client is sold the byrå price, read from Stripe.
const pricesRetrieve = vi.fn()
vi.mock('@/lib/stripe/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/stripe/client')>()),
  getStripe: () => ({ subscriptions: { retrieve: subscriptionsRetrieve }, prices: { retrieve: pricesRetrieve } }),
}))

import { GET } from '../status/route'
import { resetByraPriceCache } from '@/lib/byra-billing/price'

interface StatusBody {
  isPaying: boolean
  trialEndsAt: string | null
  isDemo: boolean
  teamAgreement?: { teamName: string }
  byraRequest?: { teamName: string; testEndsAt: string | null; chargeFrom: string | null }
  entitlementState: string
  coverage: { kind: string; coveredUntil: string | null } | null
}

const TRIAL_LIVE = [{ capability_key: 'ai', expires_at: '2099-01-01T00:00:00Z', source: 'trial', team_id: null }]
const TRIAL_LAPSED = [{ capability_key: 'ai', expires_at: '2020-01-01T00:00:00Z', source: 'trial', team_id: null }]

function authAs(byTable: Record<string, TableResult>) {
  requireAuthMock.mockResolvedValue({
    user: { id: 'user-1', is_anonymous: false },
    supabase: makeSupabase(byTable),
    error: null,
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  callerRole = undefined
  serviceByTable = {}
  resetByraPriceCache()
})

describe('GET /api/billing/status', () => {
  it.each([
    ['invoicer', 'INVOICER_ROUTE_NOT_ALLOWED'],
    ['attester', 'ATTESTER_ROUTE_NOT_ALLOWED'],
  ] as const)('refuses a role that opens no billing page (%s), reading nothing for it', async (role, code) => {
    callerRole = role
    authAs({})

    const { status, body } = await parseJsonResponse<{ error: { code: string; details: { code: string } } }>(await GET())

    expect(status).toBe(403)
    expect(body.error).toMatchObject({ code: 'FORBIDDEN', details: { code } })
    expect(createServiceClientMock).not.toHaveBeenCalled()
  })

  it.each(['owner', 'admin', 'member', 'viewer'] as const)('answers for the role %s', async (role) => {
    callerRole = role
    authAs({})
    expect((await parseJsonResponse<StatusBody>(await GET())).status).toBe(200)
  })

  it('treats a trialing subscription as paying (card committed via deferred checkout)', async () => {
    authAs({
      company_subscriptions: { data: { status: 'trialing' } },
      capability_grants: { data: TRIAL_LIVE },
    })

    const { status, body } = await parseJsonResponse<StatusBody>(await GET())

    expect(status).toBe(200)
    expect(body.isPaying).toBe(true)
  })

  it('keeps a card-less product trial on the upgrade path with its expiry', async () => {
    authAs({
      company_subscriptions: { data: null },
      capability_grants: { data: TRIAL_LIVE },
    })

    const { status, body } = await parseJsonResponse<StatusBody>(await GET())

    expect(status).toBe(200)
    expect(body.isPaying).toBe(false)
    expect(body.trialEndsAt).toBe('2099-01-01T00:00:00Z')
  })

  it('treats an active subscription as paying', async () => {
    authAs({
      company_subscriptions: { data: { status: 'active' } },
      capability_grants: { data: null },
    })

    const { body } = await parseJsonResponse<StatusBody>(await GET())
    expect(body.isPaying).toBe(true)
  })

  it('treats a canceled subscription as not paying', async () => {
    authAs({
      company_subscriptions: { data: { status: 'canceled' } },
      capability_grants: { data: null },
    })

    const { body } = await parseJsonResponse<StatusBody>(await GET())
    expect(body.isPaying).toBe(false)
  })
})

// Subscribing during the product trial defers the first charge to the trial
// end: Stripe keeps the subscription 'trialing' with current_period_end on
// that date. The paying card shows it, since the entitlement read stops
// reporting trialEndsAt once the stripe grant exists.
describe('GET /api/billing/status first charge date', () => {
  type FirstChargeBody = StatusBody & { firstChargeAt?: string }
  const STRIPE_LIVE = [{ capability_key: 'ai', expires_at: '2099-01-04T00:00:00Z', source: 'stripe', team_id: null }]
  const TRIALING_ROW = {
    status: 'trialing',
    plan: 'monthly',
    current_period_end: '2099-01-01T09:00:00+00:00',
    stripe_subscription_id: 'sub_test_1',
  }

  beforeEach(() => {
    subscriptionsRetrieve.mockResolvedValue({ status: 'trialing', cancel_at_period_end: false, cancel_at: null })
  })

  it('returns the deferred first charge date for a trialing subscription', async () => {
    authAs({
      company_subscriptions: { data: TRIALING_ROW },
      capability_grants: { data: [...TRIAL_LIVE, ...STRIPE_LIVE] },
    })

    const { status, body } = await parseJsonResponse<FirstChargeBody>(await GET())

    expect(status).toBe(200)
    expect(body.isPaying).toBe(true)
    expect(body.trialEndsAt).toBeNull()
    expect(body.firstChargeAt).toBe('2099-01-01T09:00:00+00:00')
    expect(subscriptionsRetrieve).toHaveBeenCalledWith('sub_test_1')
  })

  it.each([
    ['cancel_at_period_end', { status: 'trialing', cancel_at_period_end: true, cancel_at: 4070941200 }],
    ['cancel_at', { status: 'trialing', cancel_at_period_end: false, cancel_at: 4070941200 }],
  ])('omits it for a trial cancelled in the portal (%s set)', async (_field, live) => {
    subscriptionsRetrieve.mockResolvedValue(live)
    authAs({
      company_subscriptions: { data: TRIALING_ROW },
      capability_grants: { data: STRIPE_LIVE },
    })

    const { body } = await parseJsonResponse<FirstChargeBody>(await GET())

    expect(body.isPaying).toBe(true)
    expect('firstChargeAt' in (body as object)).toBe(false)
  })

  it('omits it when Stripe cannot be asked (fails closed)', async () => {
    subscriptionsRetrieve.mockRejectedValue(new Error('stripe unavailable'))
    authAs({
      company_subscriptions: { data: TRIALING_ROW },
      capability_grants: { data: STRIPE_LIVE },
    })

    const { status, body } = await parseJsonResponse<FirstChargeBody>(await GET())

    expect(status).toBe(200)
    expect(body.isPaying).toBe(true)
    expect('firstChargeAt' in (body as object)).toBe(false)
  })

  it('never asks Stripe for a demo account', async () => {
    requireAuthMock.mockResolvedValue({
      user: { id: 'user-1', is_anonymous: true },
      supabase: makeSupabase({
        company_subscriptions: { data: TRIALING_ROW },
        capability_grants: { data: STRIPE_LIVE },
      }),
      error: null,
    })

    const { body } = await parseJsonResponse<FirstChargeBody>(await GET())

    expect('firstChargeAt' in (body as object)).toBe(false)
    expect(subscriptionsRetrieve).not.toHaveBeenCalled()
  })

  it('omits it for an active subscription (the first charge is behind)', async () => {
    authAs({
      company_subscriptions: {
        data: { status: 'active', plan: 'monthly', current_period_end: '2099-01-01T09:00:00+00:00' },
      },
      capability_grants: { data: STRIPE_LIVE },
    })

    const { body } = await parseJsonResponse<FirstChargeBody>(await GET())

    expect(body.isPaying).toBe(true)
    expect('firstChargeAt' in (body as object)).toBe(false)
    expect(subscriptionsRetrieve).not.toHaveBeenCalled()
  })

  it('omits it for a trialing subscription whose period end has passed', async () => {
    authAs({
      company_subscriptions: {
        data: { ...TRIALING_ROW, current_period_end: '2020-01-01T09:00:00+00:00' },
      },
      capability_grants: { data: STRIPE_LIVE },
    })

    const { body } = await parseJsonResponse<FirstChargeBody>(await GET())

    // Stripe is still read for the subscription's price; the date is not claimed.
    expect(body.isPaying).toBe(true)
    expect('firstChargeAt' in (body as object)).toBe(false)
  })
})

// An active subscription renews at current_period_end unless a cancellation
// is pending, which only Stripe knows: the row keeps 'active' until it lapses.
describe('GET /api/billing/status renewal date', () => {
  type RenewalBody = StatusBody & { firstChargeAt?: string; renewsAt?: string }
  const STRIPE_LIVE = [{ capability_key: 'ai', expires_at: '2099-01-04T00:00:00Z', source: 'stripe', team_id: null }]
  const ACTIVE_ROW = {
    status: 'active',
    plan: 'yearly',
    current_period_end: '2099-03-01T09:00:00+00:00',
    stripe_subscription_id: 'sub_test_2',
  }

  beforeEach(() => {
    subscriptionsRetrieve.mockResolvedValue({ status: 'active', cancel_at_period_end: false, cancel_at: null })
  })

  it('returns the renewal date for an active subscription', async () => {
    authAs({
      company_subscriptions: { data: ACTIVE_ROW },
      capability_grants: { data: STRIPE_LIVE },
    })

    const { status, body } = await parseJsonResponse<RenewalBody>(await GET())

    expect(status).toBe(200)
    expect(body.isPaying).toBe(true)
    expect(body.renewsAt).toBe('2099-03-01T09:00:00+00:00')
    expect('firstChargeAt' in (body as object)).toBe(false)
    expect(subscriptionsRetrieve).toHaveBeenCalledWith('sub_test_2')
  })

  it.each([
    ['cancel_at_period_end', { status: 'active', cancel_at_period_end: true, cancel_at: 4076211600 }],
    ['cancel_at', { status: 'active', cancel_at_period_end: false, cancel_at: 4076211600 }],
    ['a live status other than active', { status: 'past_due', cancel_at_period_end: false, cancel_at: null }],
  ])('omits it when Stripe reports %s', async (_case, live) => {
    subscriptionsRetrieve.mockResolvedValue(live)
    authAs({
      company_subscriptions: { data: ACTIVE_ROW },
      capability_grants: { data: STRIPE_LIVE },
    })

    const { body } = await parseJsonResponse<RenewalBody>(await GET())

    expect(body.isPaying).toBe(true)
    expect('renewsAt' in (body as object)).toBe(false)
  })

  it('omits it when Stripe cannot be asked (fails closed)', async () => {
    subscriptionsRetrieve.mockRejectedValue(new Error('stripe unavailable'))
    authAs({
      company_subscriptions: { data: ACTIVE_ROW },
      capability_grants: { data: STRIPE_LIVE },
    })

    const { status, body } = await parseJsonResponse<RenewalBody>(await GET())

    expect(status).toBe(200)
    expect('renewsAt' in (body as object)).toBe(false)
  })

  it('never returns it for a trialing subscription (that date is the first charge)', async () => {
    subscriptionsRetrieve.mockResolvedValue({ status: 'trialing', cancel_at_period_end: false, cancel_at: null })
    authAs({
      company_subscriptions: { data: { ...ACTIVE_ROW, status: 'trialing' } },
      capability_grants: { data: STRIPE_LIVE },
    })

    const { body } = await parseJsonResponse<RenewalBody>(await GET())

    expect(body.firstChargeAt).toBe('2099-03-01T09:00:00+00:00')
    expect('renewsAt' in (body as object)).toBe(false)
  })
})

// WL-10 billing honesty: a non-paying company under a byrå team with an
// active team-scoped manual grant gets the additive teamAgreement field.
// Byrå billing (lib/byra-billing) is on only where its price is set.
function byraBillingOn() {
  vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test_x')
  vi.stubEnv('STRIPE_PRICE_MONTHLY', 'price_m')
  vi.stubEnv('STRIPE_PRICE_BYRA_COMPANY', 'price_byra')
}
afterEach(() => vi.unstubAllEnvs())

describe('GET /api/billing/status team agreement', () => {
  it('returns teamAgreement for a byrå-covered non-paying company', async () => {
    authAs({
      company_subscriptions: { data: null },
      capability_grants: { data: TRIAL_LAPSED },
    })
    serviceByTable = {
      companies: { data: { team_id: 'team-1' } },
      teams: { data: { name: 'Siffran AB', kind: 'byra' } },
      capability_grants: { data: [{ expires_at: null }] },
    }

    const { status, body } = await parseJsonResponse<StatusBody>(await GET())
    expect(status).toBe(200)
    expect(body.isPaying).toBe(false)
    expect(body.teamAgreement).toEqual({ teamName: 'Siffran AB' })
  })

  it("offers the plan to a client its byrå asked to pay itself, with the byrå's test end", async () => {
    byraBillingOn()
    authAs({
      company_subscriptions: { data: null },
      capability_grants: { data: TRIAL_LAPSED },
    })
    serviceByTable = {
      byra_company_payers: {
        data: { company_id: '11111111-1111-4111-8111-111111111111', team_id: 'team-1', payer: 'company', chosen_by: null, chosen_at: '2026-12-01T00:00:00Z', requested_at: '2026-12-01T00:00:00Z' },
      },
      companies: { data: { team_id: 'team-1' } },
      teams: { data: { name: 'Siffran AB', kind: 'byra' } },
      capability_grants: { data: [{ capability_key: 'ai', expires_at: '2099-01-01T00:00:00.000Z' }] },
    }

    const { status, body } = await parseJsonResponse<StatusBody>(await GET())
    expect(status).toBe(200)
    expect(body.byraRequest).toEqual({ teamName: 'Siffran AB', testEndsAt: '2099-01-01T00:00:00.000Z', chargeFrom: '2099-01-01T00:00:00.000Z' })
    expect(body.teamAgreement).toBeUndefined()
  })

  it('reads no ask where byrå billing is off: the agreement shows as before', async () => {
    authAs({
      company_subscriptions: { data: null },
      capability_grants: { data: TRIAL_LAPSED },
    })
    serviceByTable = {
      byra_company_payers: { data: { company_id: '11111111-1111-4111-8111-111111111111', team_id: 'team-1', payer: 'company', chosen_at: '2026-12-01T00:00:00Z' } },
      companies: { data: { team_id: 'team-1' } },
      teams: { data: { name: 'Siffran AB', kind: 'byra' } },
      capability_grants: { data: [{ capability_key: 'ai', expires_at: '2099-01-01T00:00:00.000Z' }] },
    }

    const { body } = await parseJsonResponse<StatusBody>(await GET())
    expect(body.byraRequest).toBeUndefined()
    expect(body.teamAgreement).toEqual({ teamName: 'Siffran AB' })
  })

  it('shows the company as before when the ask cannot be read', async () => {
    byraBillingOn()
    authAs({
      company_subscriptions: { data: null },
      capability_grants: { data: TRIAL_LAPSED },
    })
    serviceByTable = {
      byra_company_payers: { data: null, error: { message: 'relation does not exist' } },
      companies: { data: { team_id: 'team-1' } },
      teams: { data: { name: 'Siffran AB', kind: 'byra' } },
      capability_grants: { data: [{ expires_at: null }] },
    }

    const { status, body } = await parseJsonResponse<StatusBody>(await GET())
    expect(status).toBe(200)
    expect(body.byraRequest).toBeUndefined()
    expect(body.teamAgreement).toEqual({ teamName: 'Siffran AB' })
  })

  it('accepts a future-dated grant expiry', async () => {
    authAs({
      company_subscriptions: { data: null },
      capability_grants: { data: TRIAL_LAPSED },
    })
    serviceByTable = {
      companies: { data: { team_id: 'team-1' } },
      teams: { data: { name: 'Siffran AB', kind: 'byra' } },
      capability_grants: { data: [{ expires_at: '2099-01-01T00:00:00Z' }] },
    }

    const { body } = await parseJsonResponse<StatusBody>(await GET())
    expect(body.teamAgreement).toEqual({ teamName: 'Siffran AB' })
  })

  it('ignores an expired team grant (grace lapsed: standard paywall)', async () => {
    authAs({
      company_subscriptions: { data: null },
      capability_grants: { data: TRIAL_LAPSED },
    })
    serviceByTable = {
      companies: { data: { team_id: 'team-1' } },
      teams: { data: { name: 'Siffran AB', kind: 'byra' } },
      capability_grants: { data: [{ expires_at: '2020-01-01T00:00:00Z' }] },
    }

    const { body } = await parseJsonResponse<StatusBody>(await GET())
    expect(body.isPaying).toBe(false)
    expect(body.teamAgreement).toBeUndefined()
  })

  it('ignores a personal team even with a manual grant', async () => {
    authAs({
      company_subscriptions: { data: null },
      capability_grants: { data: TRIAL_LAPSED },
    })
    serviceByTable = {
      companies: { data: { team_id: 'team-1' } },
      teams: { data: { name: 'Personal', kind: 'personal' } },
      capability_grants: { data: [{ expires_at: null }] },
    }

    const { body } = await parseJsonResponse<StatusBody>(await GET())
    expect(body.teamAgreement).toBeUndefined()
  })

  it('leaves a teamless company unchanged', async () => {
    authAs({
      company_subscriptions: { data: null },
      capability_grants: { data: TRIAL_LIVE },
    })
    serviceByTable = {
      companies: { data: { team_id: null } },
    }

    const { body } = await parseJsonResponse<StatusBody>(await GET())
    expect(body.isPaying).toBe(false)
    expect(body.trialEndsAt).toBe('2099-01-01T00:00:00Z')
    expect(body.teamAgreement).toBeUndefined()
    expect('teamAgreement' in (body as object)).toBe(false)
  })

  it('never consults the team path for a paying company', async () => {
    authAs({
      company_subscriptions: { data: { status: 'active' } },
      capability_grants: { data: null },
    })

    const { body } = await parseJsonResponse<StatusBody>(await GET())
    expect(body.isPaying).toBe(true)
    expect(body.teamAgreement).toBeUndefined()
    expect(createServiceClientMock).not.toHaveBeenCalled()
  })
})

// One definition of "paid": a company covered by a manual or comp grant has
// paid, so it must never be handed the sell view.
describe('GET /api/billing/status agreement coverage', () => {
  it('returns 401 without a session', async () => {
    requireAuthMock.mockResolvedValue({
      user: null,
      supabase: null,
      error: new Response(JSON.stringify({ error: { code: 'unauthorized' } }), { status: 401 }),
    })
    const res = await GET()
    expect(res.status).toBe(401)
  })

  it('reports agreement coverage with its end date for a manual grant', async () => {
    authAs({
      company_subscriptions: { data: null },
      capability_grants: {
        data: [
          ...TRIAL_LAPSED,
          { capability_key: 'ai', expires_at: '2099-07-10T00:00:00Z', source: 'manual', team_id: null },
        ],
      },
    })
    serviceByTable = { companies: { data: { team_id: null } } }

    const { status, body } = await parseJsonResponse<StatusBody>(await GET())
    expect(status).toBe(200)
    expect(body.isPaying).toBe(false)
    expect(body.entitlementState).toBe('paid')
    expect(body.coverage).toEqual({ kind: 'agreement', coveredUntil: '2099-07-10T00:00:00Z' })
  })

  it('reports an open-ended comp grant without a date', async () => {
    authAs({
      company_subscriptions: { data: null },
      capability_grants: {
        data: [{ capability_key: 'ai', expires_at: null, source: 'comp', team_id: null }],
      },
    })

    const { body } = await parseJsonResponse<StatusBody>(await GET())
    expect(body.coverage).toEqual({ kind: 'agreement', coveredUntil: null })
  })

  it('keeps an expired manual grant on the sell view with the lapsed trial date', async () => {
    authAs({
      company_subscriptions: { data: null },
      capability_grants: {
        data: [
          ...TRIAL_LAPSED,
          { capability_key: 'ai', expires_at: '2021-01-01T00:00:00Z', source: 'manual', team_id: null },
        ],
      },
    })

    const { body } = await parseJsonResponse<StatusBody>(await GET())
    expect(body.isPaying).toBe(false)
    expect(body.coverage).toBeNull()
    expect(body.entitlementState).toBe('trial_expired')
    expect(body.trialEndsAt).toBe('2020-01-01T00:00:00Z')
  })

  it('keeps a lone comp multi_user grant on the sell view', async () => {
    authAs({
      company_subscriptions: { data: null },
      capability_grants: {
        data: [
          ...TRIAL_LAPSED,
          { capability_key: 'multi_user', expires_at: null, source: 'comp', team_id: null },
        ],
      },
    })

    const { body } = await parseJsonResponse<StatusBody>(await GET())
    expect(body.coverage).toBeNull()
    expect(body.entitlementState).toBe('trial_expired')
  })

  it('a Stripe subscription stays subscription coverage even with a manual grant', async () => {
    authAs({
      company_subscriptions: { data: { status: 'active' } },
      capability_grants: {
        data: [
          { capability_key: 'ai', expires_at: '2099-01-01T00:00:00Z', source: 'stripe', team_id: null },
          { capability_key: 'ai', expires_at: null, source: 'manual', team_id: null },
        ],
      },
    })

    const { body } = await parseJsonResponse<StatusBody>(await GET())
    expect(body.isPaying).toBe(true)
    expect(body.coverage).toEqual({ kind: 'subscription', coveredUntil: null })
  })
})

describe('GET /api/billing/status subscription interval', () => {
  it('returns the paying company\'s interval so the plan card shows its price', async () => {
    authAs({
      company_subscriptions: { data: { status: 'active', plan: 'monthly' } },
      capability_grants: { data: null },
    })

    const { body } = await parseJsonResponse<StatusBody & { subscriptionPlan?: string }>(await GET())
    expect(body.isPaying).toBe(true)
    expect(body.subscriptionPlan).toBe('monthly')
  })

  it('omits the interval for a company that is not paying', async () => {
    authAs({
      company_subscriptions: { data: null },
      capability_grants: { data: TRIAL_LIVE },
    })
    serviceByTable = { companies: { data: { team_id: null } } }

    const { body } = await parseJsonResponse<StatusBody & { subscriptionPlan?: string }>(await GET())
    expect('subscriptionPlan' in (body as object)).toBe(false)
  })
})

// The list price went up on 2026-10-22 and every earlier subscription kept its
// Stripe price, so the paying card shows the subscription's own amount.
describe('GET /api/billing/status subscription amount', () => {
  type AmountBody = StatusBody & { subscriptionAmountExVat?: number }
  const ACTIVE_ROW = {
    status: 'active',
    plan: 'yearly',
    current_period_end: '2099-01-01T09:00:00+00:00',
    stripe_subscription_id: 'sub_old_1',
  }
  const priced = (currency: string, unitAmount: number | null) => ({
    status: 'active',
    cancel_at_period_end: false,
    cancel_at: null,
    items: { data: [{ price: { currency, unit_amount: unitAmount } }] },
  })

  it('returns the price the subscription itself carries, not the list price', async () => {
    subscriptionsRetrieve.mockResolvedValue(priced('sek', 199900))
    authAs({ company_subscriptions: { data: ACTIVE_ROW }, capability_grants: { data: null } })

    const { body } = await parseJsonResponse<AmountBody>(await GET())

    expect(body.isPaying).toBe(true)
    expect(body.subscriptionAmountExVat).toBe(1999)
    expect(subscriptionsRetrieve).toHaveBeenCalledWith('sub_old_1')
  })

  it('omits it when Stripe cannot be asked', async () => {
    subscriptionsRetrieve.mockRejectedValue(new Error('stripe unavailable'))
    authAs({ company_subscriptions: { data: ACTIVE_ROW }, capability_grants: { data: null } })

    const { status, body } = await parseJsonResponse<AmountBody>(await GET())

    expect(status).toBe(200)
    expect(body.isPaying).toBe(true)
    expect('subscriptionAmountExVat' in (body as object)).toBe(false)
  })

  it.each([
    ['another currency', priced('eur', 2000)],
    ['no unit amount', priced('sek', null)],
  ])('omits it for a price with %s', async (_case, live) => {
    subscriptionsRetrieve.mockResolvedValue(live)
    authAs({ company_subscriptions: { data: ACTIVE_ROW }, capability_grants: { data: null } })

    const { body } = await parseJsonResponse<AmountBody>(await GET())

    expect('subscriptionAmountExVat' in (body as object)).toBe(false)
  })

  it('never asks Stripe for a company that is not paying', async () => {
    authAs({ company_subscriptions: { data: null }, capability_grants: { data: TRIAL_LIVE } })
    serviceByTable = { companies: { data: { team_id: null } } }

    const { body } = await parseJsonResponse<AmountBody>(await GET())

    expect('subscriptionAmountExVat' in (body as object)).toBe(false)
    expect(subscriptionsRetrieve).not.toHaveBeenCalled()
  })
})

// A byrå's client is sold the byrå price for one company (lib/byra-billing/client-price.ts).
describe('GET /api/billing/status byrå client price', () => {
  type PriceBody = StatusBody & { byraClientPrice?: { plan: string; amountExVat: number } }
  const BYRA_PRICE = {
    id: 'price_byra',
    currency: 'sek',
    billing_scheme: 'per_unit',
    unit_amount: 19900,
    recurring: { interval: 'month', usage_type: 'licensed' },
    tiers_mode: null,
  }
  function byraClientOnTrial(kind = 'byra') {
    authAs({ company_subscriptions: { data: null }, capability_grants: { data: TRIAL_LIVE } })
    serviceByTable = {
      companies: { data: { team_id: 'team-1' } },
      teams: { data: { name: 'Siffran AB', kind } },
      capability_grants: { data: [] },
    }
  }

  it("returns the byrå price and its plan for a byrå's client", async () => {
    byraBillingOn()
    pricesRetrieve.mockResolvedValue(BYRA_PRICE)
    byraClientOnTrial()

    const { status, body } = await parseJsonResponse<PriceBody>(await GET())

    expect(status).toBe(200)
    expect(body.byraClientPrice).toEqual({ plan: 'monthly', amountExVat: 199 })
    expect(pricesRetrieve).toHaveBeenCalledWith('price_byra', { expand: ['tiers'] })
  })

  it('omits it for a company outside a byrå, and where byrå billing is off', async () => {
    byraBillingOn()
    pricesRetrieve.mockResolvedValue(BYRA_PRICE)
    byraClientOnTrial('personal')
    expect('byraClientPrice' in ((await parseJsonResponse<PriceBody>(await GET())).body as object)).toBe(false)

    vi.unstubAllEnvs()
    byraClientOnTrial()
    expect('byraClientPrice' in ((await parseJsonResponse<PriceBody>(await GET())).body as object)).toBe(false)
    expect(pricesRetrieve).not.toHaveBeenCalled()
  })

  it("says the price is unknown, and still shows the page, when Stripe cannot give it: checkout refuses, so nothing is offered at a list price", async () => {
    byraBillingOn()
    pricesRetrieve.mockRejectedValue(new Error('stripe unavailable'))
    byraClientOnTrial()

    const { status, body } = await parseJsonResponse<StatusBody & { byraClientPrice?: unknown }>(await GET())

    expect(status).toBe(200)
    expect(body.byraClientPrice).toBe('unknown')
  })

  it('says the price is unknown when it cannot be read whether the company is a byrå client', async () => {
    byraBillingOn()
    authAs({ company_subscriptions: { data: null }, capability_grants: { data: TRIAL_LIVE } })
    serviceByTable = { companies: { data: null, error: { message: 'timeout' } } }

    const { status, body } = await parseJsonResponse<StatusBody & { byraClientPrice?: unknown }>(await GET())

    expect(status).toBe(200)
    expect(body.byraClientPrice).toBe('unknown')
  })

  it('never asks for a paying company: its card shows what its own subscription costs', async () => {
    byraBillingOn()
    pricesRetrieve.mockResolvedValue(BYRA_PRICE)
    subscriptionsRetrieve.mockResolvedValue({ status: 'active', items: { data: [{ price: { currency: 'sek', unit_amount: 24900 } }] } })
    authAs({
      company_subscriptions: { data: { status: 'active', plan: 'monthly', current_period_end: '2099-01-01T00:00:00Z', stripe_subscription_id: 'sub_1' } },
      capability_grants: { data: null },
    })
    serviceByTable = { companies: { data: { team_id: 'team-1' } }, teams: { data: { name: 'Siffran AB', kind: 'byra' } } }

    const { body } = await parseJsonResponse<PriceBody>(await GET())

    expect(body.isPaying).toBe(true)
    expect('byraClientPrice' in (body as object)).toBe(false)
    expect(pricesRetrieve).not.toHaveBeenCalled()
  })
})
