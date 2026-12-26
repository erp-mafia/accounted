/**
 * Tests for POST /api/billing/checkout.
 *
 * Exercises the route through the real withRouteContext wrapper, mocking
 * auth/company, the Stripe client, and the service-role Supabase client.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { NextResponse } from 'next/server'
import { createQueuedMockSupabase, createMockRequest, parseJsonResponse } from '@/tests/helpers'

const { supabase: serviceSupabase, enqueue, reset } = createQueuedMockSupabase()
// The user-scoped client: the company identity is read under RLS. Left empty,
// every read resolves to no row and nothing is prefilled.
const {
  supabase: userSupabase,
  enqueue: enqueueUser,
  reset: resetUser,
} = createQueuedMockSupabase()

const requireAuthMock = vi.fn()
vi.mock('@/lib/auth/require-auth', () => ({
  requireAuth: (...args: unknown[]) => requireAuthMock(...args),
}))

vi.mock('@/lib/company/context', () => ({
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
  requireCompanyId: vi.fn().mockResolvedValue('company-1'),
}))

vi.mock('@/lib/supabase/server', () => ({
  createServiceClient: () => serviceSupabase,
}))

// Keep sandboxBlockedResponse real; stub only the DB-backed guardSandbox so the
// route's company_settings read doesn't need a live supabase mock.
const guardSandboxMock = vi.fn()
vi.mock('@/lib/sandbox/guard', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/sandbox/guard')>()
  return { ...actual, guardSandbox: (...args: unknown[]) => guardSandboxMock(...args) }
})

const customersCreate = vi.fn()
const customersUpdate = vi.fn()
const customersRetrieve = vi.fn()
const listTaxIds = vi.fn()
const createTaxId = vi.fn()
const sessionsCreate = vi.fn()
const subscriptionsList = vi.fn()
vi.mock('@/lib/stripe/client', () => ({
  getStripe: () => ({
    customers: { create: customersCreate, update: customersUpdate, retrieve: customersRetrieve, listTaxIds, createTaxId },
    checkout: { sessions: { create: sessionsCreate } },
    subscriptions: { list: subscriptionsList },
  }),
  priceIdForPlan: vi.fn().mockReturnValue('price_123'),
}))

// The byrå's ask to pay (lib/byra-billing) has its own tests; here only how
// it moves the first charge. None by default.
const readByraPayRequestMock = vi.hoisted(() => vi.fn())
const byraBillingOnMock = vi.hoisted(() => vi.fn())
vi.mock('@/lib/byra-billing/actions', () => ({
  readByraPayRequest: (...args: unknown[]) => readByraPayRequestMock(...args),
}))
vi.mock('@/lib/byra-billing/config', () => ({ byraBillingConfigured: () => byraBillingOnMock() }))
// Which price a byrå's client is sold has its own tests
// (lib/byra-billing/__tests__/client-price.test.ts); the list prices by default.
const byraClientPriceMock = vi.hoisted(() => vi.fn())
vi.mock('@/lib/byra-billing/client-price', () => ({
  byraClientPrice: (...args: unknown[]) => byraClientPriceMock(...args),
}))

import { POST } from '../checkout/route'
import { priceIdForPlan } from '@/lib/stripe/client'

const routeParams = { params: Promise.resolve({}) }

// The trusted-origin resolver reads the brands table; pin one registered
// brand host so the return-URL tests exercise the real resolver logic.
const resolveBrandResultByHostMock = vi.hoisted(() => vi.fn())
vi.mock('@/lib/branding/resolve', () => ({
  resolveBrandResultByHost: (...args: unknown[]) => resolveBrandResultByHostMock(...args),
}))

const originalAppUrl = process.env.NEXT_PUBLIC_APP_URL

beforeEach(() => {
  vi.clearAllMocks()
  reset()
  resetUser()
  customersUpdate.mockResolvedValue({})
  customersRetrieve.mockResolvedValue({ address: null })
  listTaxIds.mockResolvedValue({ data: [] })
  createTaxId.mockResolvedValue({})
  subscriptionsList.mockResolvedValue({ data: [] })
  process.env.NEXT_PUBLIC_APP_URL = 'https://app.accounted.test'
  resolveBrandResultByHostMock.mockImplementation(async (host: string) => ({
    brand: host === 'portal.brand.test' ? { domain: host } : null,
    lookupFailed: false,
  }))
  guardSandboxMock.mockResolvedValue(null)
  readByraPayRequestMock.mockResolvedValue(null)
  byraBillingOnMock.mockReturnValue(true)
  byraClientPriceMock.mockResolvedValue('list')
  requireAuthMock.mockResolvedValue({
    user: { id: 'user-1', email: 'u@example.com', is_anonymous: false },
    supabase: userSupabase,
    error: null,
  })
})

afterEach(() => {
  if (originalAppUrl === undefined) delete process.env.NEXT_PUBLIC_APP_URL
  else process.env.NEXT_PUBLIC_APP_URL = originalAppUrl
})

describe('POST /api/billing/checkout', () => {
  it('returns 401 when not authenticated', async () => {
    requireAuthMock.mockResolvedValue({
      user: null,
      supabase: {},
      error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    })

    const req = createMockRequest('/api/billing/checkout', { method: 'POST', body: {} })
    const res = await POST(req, routeParams)
    expect(res.status).toBe(401)
  })

  it('blocks an anonymous (demo) user with 403 and never touches Stripe', async () => {
    requireAuthMock.mockResolvedValue({
      user: { id: 'anon-1', email: null, is_anonymous: true },
      supabase: {},
      error: null,
    })

    const req = createMockRequest('/api/billing/checkout', { method: 'POST', body: {} })
    const { status, body } = await parseJsonResponse<{ sandbox_blocked?: boolean }>(
      await POST(req, routeParams),
    )

    expect(status).toBe(403)
    expect(body.sandbox_blocked).toBe(true)
    expect(customersCreate).not.toHaveBeenCalled()
    expect(sessionsCreate).not.toHaveBeenCalled()
    // The cheap identity check short-circuits before the DB-backed guard.
    expect(guardSandboxMock).not.toHaveBeenCalled()
  })

  it('blocks a sandbox company with 403 and never touches Stripe', async () => {
    const { sandboxBlockedResponse } = await import('@/lib/sandbox/guard')
    guardSandboxMock.mockResolvedValue(sandboxBlockedResponse())

    const req = createMockRequest('/api/billing/checkout', { method: 'POST', body: { plan: 'monthly' } })
    const { status, body } = await parseJsonResponse<{ sandbox_blocked?: boolean }>(
      await POST(req, routeParams),
    )

    expect(status).toBe(403)
    expect(body.sandbox_blocked).toBe(true)
    expect(guardSandboxMock).toHaveBeenCalledWith(expect.anything(), 'company-1')
    expect(customersCreate).not.toHaveBeenCalled()
    expect(sessionsCreate).not.toHaveBeenCalled()
  })

  it('rejects an unknown plan with 400', async () => {
    const req = createMockRequest('/api/billing/checkout', {
      method: 'POST',
      body: { plan: 'weekly' },
    })

    const { status } = await parseJsonResponse(await POST(req, routeParams))

    expect(status).toBe(400)
    expect(sessionsCreate).not.toHaveBeenCalled()
  })

  it('reuses an existing Stripe customer and returns the checkout URL', async () => {
    enqueue({ data: { stripe_customer_id: 'cus_existing' } }) // subscription row
    enqueue({ data: null }) // no trial grant
    sessionsCreate.mockResolvedValue({ url: 'https://stripe.test/session' })

    const req = createMockRequest('/api/billing/checkout', {
      method: 'POST',
      body: { plan: 'yearly' },
    })

    const { status, body } = await parseJsonResponse<{ url: string }>(await POST(req, routeParams))

    expect(status).toBe(200)
    expect(body.url).toBe('https://stripe.test/session')
    expect(customersCreate).not.toHaveBeenCalled()
    expect(sessionsCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        customer: 'cus_existing',
        client_reference_id: 'company-1',
      })
    )
    // No trial grant → billing starts immediately, no Stripe trial.
    expect(sessionsCreate.mock.calls[0][0].subscription_data.trial_end).toBeUndefined()
  })

  // crm#1373: Stripe lets a customer hold any number of subscriptions, so a
  // second checkout started a second subscription that charged alongside the
  // first. One subscription per company, asked of Stripe itself.
  describe('one subscription per company', () => {
    it('refuses (409) a checkout for a company that already pays, and opens no session', async () => {
      enqueue({ data: { stripe_customer_id: 'cus_existing', stripe_subscription_id: 'sub_monthly' } })
      enqueue({ data: null }) // no trial grant
      subscriptionsList.mockResolvedValue({
        data: [{ id: 'sub_monthly', status: 'active', metadata: { company_id: 'company-1' } }],
      })

      const req = createMockRequest('/api/billing/checkout', { method: 'POST', body: { plan: 'yearly' } })
      const { status, body } = await parseJsonResponse<{ error: { code: string; message: string } }>(
        await POST(req, routeParams),
      )

      expect(status).toBe(409)
      expect(body.error.code).toBe('SUBSCRIPTION_EXISTS')
      expect(body.error.message).toContain('Hantera abonnemang')
      expect(subscriptionsList).toHaveBeenCalledWith({ customer: 'cus_existing', limit: 100 })
      expect(sessionsCreate).not.toHaveBeenCalled()
      expect(customersUpdate).not.toHaveBeenCalled()
    })

    it('refuses while the webhook has not mirrored a subscription paid a moment ago', async () => {
      enqueue({ data: { stripe_customer_id: 'cus_existing', stripe_subscription_id: null } })
      enqueue({ data: null }) // no trial grant
      subscriptionsList.mockResolvedValue({
        data: [{ id: 'sub_just_paid', status: 'trialing', metadata: { company_id: 'company-1' } }],
      })

      const req = createMockRequest('/api/billing/checkout', { method: 'POST', body: { plan: 'monthly' } })
      const { status } = await parseJsonResponse(await POST(req, routeParams))

      expect(status).toBe(409)
      expect(sessionsCreate).not.toHaveBeenCalled()
    })

    it('lets a company whose subscription ended subscribe again', async () => {
      enqueue({ data: { stripe_customer_id: 'cus_existing', stripe_subscription_id: 'sub_old' } })
      enqueue({ data: null }) // no trial grant
      subscriptionsList.mockResolvedValue({ data: [] }) // Stripe lists no live subscription
      sessionsCreate.mockResolvedValue({ url: 'https://stripe.test/session' })

      const req = createMockRequest('/api/billing/checkout', { method: 'POST', body: { plan: 'monthly' } })
      const { status } = await parseJsonResponse(await POST(req, routeParams))

      expect(status).toBe(200)
      expect(sessionsCreate).toHaveBeenCalledTimes(1)
    })

    it('lets an owner retry after an unpaid first attempt', async () => {
      enqueue({ data: { stripe_customer_id: 'cus_existing', stripe_subscription_id: 'sub_3ds' } })
      enqueue({ data: null }) // no trial grant
      subscriptionsList.mockResolvedValue({
        data: [{ id: 'sub_3ds', status: 'incomplete', metadata: { company_id: 'company-1' } }],
      })
      sessionsCreate.mockResolvedValue({ url: 'https://stripe.test/session' })

      const req = createMockRequest('/api/billing/checkout', { method: 'POST', body: {} })
      const { status } = await parseJsonResponse(await POST(req, routeParams))

      expect(status).toBe(200)
    })

    it('asks Stripe nothing extra for a company without a customer yet', async () => {
      enqueue({ data: null }) // no subscription row
      enqueue({ data: null }) // no trial grant
      enqueue({ data: null }) // upsert result
      customersCreate.mockResolvedValue({ id: 'cus_new' })
      sessionsCreate.mockResolvedValue({ url: 'https://stripe.test/session' })

      const req = createMockRequest('/api/billing/checkout', { method: 'POST', body: {} })
      const { status } = await parseJsonResponse(await POST(req, routeParams))

      expect(status).toBe(200)
      expect(subscriptionsList).not.toHaveBeenCalled()
    })

    it('fails (500) without a session when the customer lookup errors', async () => {
      enqueue({ data: null, error: { message: 'boom' } }) // subscription row read fails
      enqueue({ data: null }) // no trial grant

      const req = createMockRequest('/api/billing/checkout', { method: 'POST', body: {} })
      const res = await POST(req, routeParams)

      expect(res.status).toBe(500)
      expect(customersCreate).not.toHaveBeenCalled()
      expect(sessionsCreate).not.toHaveBeenCalled()
    })
  })

  it('enables automatic VAT, tax-id collection and address capture on the session', async () => {
    enqueue({ data: { stripe_customer_id: 'cus_existing' } }) // subscription row
    enqueue({ data: null }) // no trial grant
    sessionsCreate.mockResolvedValue({ url: 'https://stripe.test/session' })

    const req = createMockRequest('/api/billing/checkout', { method: 'POST', body: { plan: 'monthly' } })
    await POST(req, routeParams)

    expect(sessionsCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        automatic_tax: { enabled: true },
        tax_id_collection: { enabled: true },
        billing_address_collection: 'required',
        customer_update: { name: 'auto', address: 'auto' },
      }),
    )
  })

  it('creates a Stripe customer when none exists yet', async () => {
    enqueue({ data: null }) // no existing subscription row
    enqueue({ data: null }) // no trial grant
    enqueue({ data: null }) // upsert result
    customersCreate.mockResolvedValue({ id: 'cus_new' })
    sessionsCreate.mockResolvedValue({ url: 'https://stripe.test/session' })

    const req = createMockRequest('/api/billing/checkout', { method: 'POST', body: {} })
    const { status, body } = await parseJsonResponse<{ url: string }>(await POST(req, routeParams))

    expect(status).toBe(200)
    expect(body.url).toBe('https://stripe.test/session')
    expect(customersCreate).toHaveBeenCalledWith(
      expect.objectContaining({ metadata: { company_id: 'company-1' } })
    )
    expect(sessionsCreate).toHaveBeenCalledWith(
      expect.objectContaining({ customer: 'cus_new' })
    )
  })

  it('defers the first charge to the trial end when the trial has >48h left', async () => {
    const trialEnd = new Date(Date.now() + 10 * 24 * 3600 * 1000).toISOString()
    enqueue({ data: { stripe_customer_id: 'cus_existing' } }) // subscription row
    enqueue({ data: { expires_at: trialEnd } }) // active trial grant
    sessionsCreate.mockResolvedValue({ url: 'https://stripe.test/session' })

    const req = createMockRequest('/api/billing/checkout', { method: 'POST', body: {} })
    const { status } = await parseJsonResponse(await POST(req, routeParams))

    expect(status).toBe(200)
    expect(sessionsCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        subscription_data: expect.objectContaining({
          metadata: { company_id: 'company-1' },
          trial_end: Math.floor(new Date(trialEnd).getTime() / 1000),
        }),
      })
    )
  })

  it("defers the first charge to the end of the byrå's test for a client its byrå asked to pay itself", async () => {
    const testEnd = new Date(Date.now() + 20 * 24 * 3600 * 1000).toISOString()
    readByraPayRequestMock.mockResolvedValue({ teamName: 'Byrån AB', chargeFrom: testEnd })
    enqueue({ data: { stripe_customer_id: 'cus_existing' } }) // subscription row
    enqueue({ data: null }) // no trial grant: byrå clients have none
    sessionsCreate.mockResolvedValue({ url: 'https://stripe.test/session' })

    const req = createMockRequest('/api/billing/checkout', { method: 'POST', body: {} })
    const { status } = await parseJsonResponse(await POST(req, routeParams))

    expect(status).toBe(200)
    expect(readByraPayRequestMock).toHaveBeenCalledWith(serviceSupabase, 'company-1')
    expect(sessionsCreate.mock.calls[0][0].subscription_data.trial_end).toBe(Math.floor(new Date(testEnd).getTime() / 1000))
  })

  describe("a byrå's client", () => {
    it('is charged the byrå price whatever plan was picked', async () => {
      byraClientPriceMock.mockResolvedValue({ priceId: 'price_byra', plan: 'monthly', amountExVat: 199 })
      enqueue({ data: { stripe_customer_id: 'cus_existing' } }) // subscription row
      enqueue({ data: null }) // no trial grant
      sessionsCreate.mockResolvedValue({ url: 'https://stripe.test/session' })

      const req = createMockRequest('/api/billing/checkout', { method: 'POST', body: { plan: 'yearly' } })
      const { status } = await parseJsonResponse(await POST(req, routeParams))

      expect(status).toBe(200)
      expect(byraClientPriceMock).toHaveBeenCalledWith(serviceSupabase, expect.any(Function), 'company-1')
      expect(sessionsCreate.mock.calls[0][0].line_items).toEqual([{ price: 'price_byra', quantity: 1 }])
    })

    it('is refused (502, no customer, no session) when the byrå price cannot be read', async () => {
      byraClientPriceMock.mockResolvedValue('unreadable')

      const req = createMockRequest('/api/billing/checkout', { method: 'POST', body: {} })
      const { status, body } = await parseJsonResponse<{ error: { code: string } }>(await POST(req, routeParams))

      expect(status).toBe(502)
      expect(body.error.code).toBe('PRICE_LOOKUP_FAILED')
      expect(customersCreate).not.toHaveBeenCalled()
      expect(sessionsCreate).not.toHaveBeenCalled()
    })

    it('fails closed (500, no session) when it cannot be read whether the company is one', async () => {
      byraClientPriceMock.mockRejectedValue(new Error('companies read failed'))

      const req = createMockRequest('/api/billing/checkout', { method: 'POST', body: {} })
      const res = await POST(req, routeParams)

      expect(res.status).toBe(500)
      expect(sessionsCreate).not.toHaveBeenCalled()
    })
  })

  it('charges the list price of the plan picked for everyone else', async () => {
    vi.mocked(priceIdForPlan).mockReturnValueOnce('price_yearly')
    enqueue({ data: { stripe_customer_id: 'cus_existing' } })
    enqueue({ data: null })
    sessionsCreate.mockResolvedValue({ url: 'https://stripe.test/session' })

    const req = createMockRequest('/api/billing/checkout', { method: 'POST', body: { plan: 'yearly' } })
    await POST(req, routeParams)

    expect(priceIdForPlan).toHaveBeenCalledWith('yearly')
    expect(sessionsCreate.mock.calls[0][0].line_items).toEqual([{ price: 'price_yearly', quantity: 1 }])
  })

  it('asks nothing of byrå billing where it is off', async () => {
    byraBillingOnMock.mockReturnValue(false)
    readByraPayRequestMock.mockRejectedValue(new Error('relation does not exist'))
    enqueue({ data: { stripe_customer_id: 'cus_existing' } })
    enqueue({ data: null })
    sessionsCreate.mockResolvedValue({ url: 'https://stripe.test/session' })

    const req = createMockRequest('/api/billing/checkout', { method: 'POST', body: {} })
    const res = await POST(req, routeParams)
    expect(res.status).toBe(200)
    expect(readByraPayRequestMock).not.toHaveBeenCalled()
  })

  it('fails closed (500, no Stripe session) when the byrå ask cannot be read', async () => {
    readByraPayRequestMock.mockRejectedValue(new Error('byra_company_payers read failed'))
    enqueue({ data: { stripe_customer_id: 'cus_existing' } })
    enqueue({ data: null })

    const req = createMockRequest('/api/billing/checkout', { method: 'POST', body: {} })
    const res = await POST(req, routeParams)
    expect(res.status).toBe(500)
    expect(sessionsCreate).not.toHaveBeenCalled()
  })

  it('bills immediately when the trial is inside the 48h Stripe floor', async () => {
    const trialEnd = new Date(Date.now() + 24 * 3600 * 1000).toISOString()
    enqueue({ data: { stripe_customer_id: 'cus_existing' } }) // subscription row
    enqueue({ data: { expires_at: trialEnd } }) // trial ends tomorrow
    sessionsCreate.mockResolvedValue({ url: 'https://stripe.test/session' })

    const req = createMockRequest('/api/billing/checkout', { method: 'POST', body: {} })
    const { status } = await parseJsonResponse(await POST(req, routeParams))

    expect(status).toBe(200)
    expect(sessionsCreate.mock.calls[0][0].subscription_data.trial_end).toBeUndefined()
  })

  it('bills immediately when the trial has already expired', async () => {
    const trialEnd = new Date(Date.now() - 24 * 3600 * 1000).toISOString()
    enqueue({ data: { stripe_customer_id: 'cus_existing' } }) // subscription row
    enqueue({ data: { expires_at: trialEnd } }) // lapsed trial
    sessionsCreate.mockResolvedValue({ url: 'https://stripe.test/session' })

    const req = createMockRequest('/api/billing/checkout', { method: 'POST', body: {} })
    const { status } = await parseJsonResponse(await POST(req, routeParams))

    expect(status).toBe(200)
    expect(sessionsCreate.mock.calls[0][0].subscription_data.trial_end).toBeUndefined()
  })

  it('fails closed (500, no Stripe session) when the trial lookup errors', async () => {
    enqueue({ data: { stripe_customer_id: 'cus_existing' } }) // subscription row
    enqueue({ data: null, error: { message: 'boom' } }) // trial lookup fails

    const req = createMockRequest('/api/billing/checkout', { method: 'POST', body: {} })
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(
      await POST(req, routeParams),
    )

    expect(status).toBe(500)
    expect(body.error.code).toBe('TRIAL_LOOKUP_FAILED')
    expect(sessionsCreate).not.toHaveBeenCalled()
  })

  describe('return URLs', () => {
    function checkoutFrom(url: string) {
      enqueue({ data: { stripe_customer_id: 'cus_existing' } }) // subscription row
      enqueue({ data: null }) // no trial grant
      sessionsCreate.mockResolvedValue({ url: 'https://stripe.test/session' })
      return POST(createMockRequest(url, { method: 'POST', body: {} }), routeParams)
    }

    it('returns to the canonical app when checkout starts there', async () => {
      const { status } = await parseJsonResponse(
        await checkoutFrom('https://app.accounted.test/api/billing/checkout'),
      )

      expect(status).toBe(200)
      expect(sessionsCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          success_url: 'https://app.accounted.test/settings/billing?success=1',
          cancel_url: 'https://app.accounted.test/settings/billing?canceled=1',
        }),
      )
    })

    it('returns to a registered white-label host when checkout starts there', async () => {

      const { status } = await parseJsonResponse(
        await checkoutFrom('https://portal.brand.test/api/billing/checkout'),
      )

      expect(status).toBe(200)
      expect(sessionsCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          success_url: 'https://portal.brand.test/settings/billing?success=1',
          cancel_url: 'https://portal.brand.test/settings/billing?canceled=1',
        }),
      )
    })

    it('falls back to the canonical app for an unregistered or spoofed host', async () => {

      const { status } = await parseJsonResponse(
        await checkoutFrom('https://portal.brand.test.attacker.test/api/billing/checkout'),
      )

      expect(status).toBe(200)
      expect(sessionsCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          success_url: 'https://app.accounted.test/settings/billing?success=1',
          cancel_url: 'https://app.accounted.test/settings/billing?canceled=1',
        }),
      )
    })
  })

  // Stripe Checkout speaks the app's language, not the browser's.
  describe('locale', () => {
    function checkoutWithCookie(cookie?: string) {
      enqueue({ data: { stripe_customer_id: 'cus_existing' } }) // subscription row
      enqueue({ data: null }) // no trial grant
      sessionsCreate.mockResolvedValue({ url: 'https://stripe.test/session' })
      return POST(
        createMockRequest('/api/billing/checkout', {
          method: 'POST',
          body: { plan: 'monthly' },
          ...(cookie ? { headers: { cookie } } : {}),
        }),
        routeParams,
      )
    }

    it('opens in English when the app is in English', async () => {
      const { status } = await parseJsonResponse(
        await checkoutWithCookie('gnubok-company-id=company-1; gnubok-locale=en'),
      )

      expect(status).toBe(200)
      expect(sessionsCreate).toHaveBeenCalledWith(expect.objectContaining({ locale: 'en' }))
    })

    it('opens in Swedish when the app is in Swedish', async () => {
      await checkoutWithCookie('gnubok-locale=sv')
      expect(sessionsCreate).toHaveBeenCalledWith(expect.objectContaining({ locale: 'sv' }))
    })

    it('falls back to Swedish without a locale cookie or with an unsupported one', async () => {
      await checkoutWithCookie()
      await checkoutWithCookie('gnubok-locale=de')

      expect(sessionsCreate).toHaveBeenNthCalledWith(1, expect.objectContaining({ locale: 'sv' }))
      expect(sessionsCreate).toHaveBeenNthCalledWith(2, expect.objectContaining({ locale: 'sv' }))
    })
  })

  // PH 191: the logged-in company's identity goes onto the Stripe customer, so
  // Checkout does not ask for it again and the receipt carries it.
  describe('company identity prefill', () => {
    const ADDRESS = { line1: 'Storgatan 1', postal_code: '111 22', city: 'Stockholm', country: 'SE' }

    function companyRows(kind: 'ab' | 'ef', stored: Record<string, unknown> = {}) {
      enqueueUser({ data: { email: 'u@example.com' } }) // the payer's profile
      if (kind === 'ab') {
        enqueueUser({ data: { name: 'Bolaget AB', org_number: '5566778899', entity_type: 'aktiebolag' } })
        enqueueUser({
          data: {
            entity_type: 'aktiebolag',
            company_name: 'Bolaget AB',
            org_number: '5566778899',
            address_line1: 'Storgatan 1',
            address_line2: null,
            postal_code: '111 22',
            city: 'Stockholm',
            country: 'SE',
            vat_registered: true,
            vat_number: 'SE556677889901',
            ...stored,
          },
        })
      } else {
        enqueueUser({ data: { name: 'Firma Test', org_number: '198001019994', entity_type: 'enskild_firma' } })
        enqueueUser({
          data: {
            entity_type: 'enskild_firma',
            company_name: 'Firma Test',
            org_number: '198001019994',
            address_line1: 'Storgatan 1',
            address_line2: null,
            postal_code: '111 22',
            city: 'Stockholm',
            country: 'SE',
            vat_registered: false,
            vat_number: null,
            ...stored,
          },
        })
      }
    }

    const NO_ADDRESS = { address_line1: null, postal_code: null, city: null }
    const SWEDEN = { address: { country: 'SE' }, tax: { validate_location: 'immediately' } }

    function checkout() {
      sessionsCreate.mockResolvedValue({ url: 'https://stripe.test/session' })
      return POST(createMockRequest('/api/billing/checkout', { method: 'POST', body: {} }), routeParams)
    }

    it('creates the customer with the payer email, then adds name, address, org number and VAT id of a momsregistrerat AB', async () => {
      enqueue({ data: null }) // no subscription row
      enqueue({ data: null }) // no trial grant
      enqueue({ data: null }) // upsert result
      customersCreate.mockResolvedValue({ id: 'cus_new' })
      companyRows('ab')

      const { status } = await parseJsonResponse(await checkout())

      expect(status).toBe(200)
      expect(customersCreate).toHaveBeenCalledWith({ email: 'u@example.com', metadata: { company_id: 'company-1' } })
      expect(customersUpdate).toHaveBeenCalledWith('cus_new', {
        name: 'Bolaget AB',
        business_name: 'Bolaget AB',
        address: ADDRESS,
        tax: { validate_location: 'immediately' },
        invoice_settings: { custom_fields: [{ name: 'Org.nr', value: '556677-8899' }] },
      })
      // A just-created customer has no tax IDs to look up.
      expect(listTaxIds).not.toHaveBeenCalled()
      expect(createTaxId).toHaveBeenCalledWith(
        'cus_new',
        { type: 'eu_vat', value: 'SE556677889901' },
        { idempotencyKey: 'customer-tax-id:cus_new:SE556677889901' },
      )

      const session = sessionsCreate.mock.calls[0][0]
      expect(session.customer).toBe('cus_new')
      // Nothing to tick or type: no tax ID form, address taken from the customer.
      expect(session.tax_id_collection).toBeUndefined()
      expect(session.billing_address_collection).toBe('auto')
      expect(session.customer_update).toEqual({ name: 'never', address: 'never' })
      expect(session.automatic_tax).toEqual({ enabled: true })
      // Agent feedback 2026-11-02: the page itself shows the prefilled identity.
      expect(session.custom_text).toEqual({
        submit: {
          message:
            'Fakturan ställs ut på Bolaget AB, org.nr 556677-8899, momsreg.nr SE556677889901, Storgatan 1, 111 22 Stockholm. ' +
            'Stämmer något inte? Ändra under Inställningar > Företaget > Företagsuppgifter och starta betalningen igen.',
        },
      })
    })

    it('shows the identity notice in English when the app is in English', async () => {
      enqueue({ data: { stripe_customer_id: 'cus_existing' } }) // subscription row
      enqueue({ data: null }) // no trial grant
      companyRows('ab')
      sessionsCreate.mockResolvedValue({ url: 'https://stripe.test/session' })

      await POST(
        createMockRequest('/api/billing/checkout', {
          method: 'POST',
          body: {},
          headers: { cookie: 'gnubok-locale=en' },
        }),
        routeParams,
      )

      const session = sessionsCreate.mock.calls[0][0]
      expect(session.locale).toBe('en')
      expect(session.custom_text.submit.message).toMatch(/^The invoice is issued to Bolaget AB, org\. no\. 556677-8899, VAT no\. SE556677889901/)
    })

    it('updates a reused customer instead of creating one, and adds the VAT id only when it has none', async () => {
      enqueue({ data: { stripe_customer_id: 'cus_existing' } }) // subscription row
      enqueue({ data: null }) // no trial grant
      companyRows('ab')

      const { status } = await parseJsonResponse(await checkout())

      expect(status).toBe(200)
      expect(customersCreate).not.toHaveBeenCalled()
      expect(customersUpdate).toHaveBeenCalledWith('cus_existing', expect.objectContaining({ name: 'Bolaget AB' }))
      expect(listTaxIds).toHaveBeenCalledWith('cus_existing', { limit: 1 })
      expect(createTaxId).toHaveBeenCalledWith(
        'cus_existing',
        { type: 'eu_vat', value: 'SE556677889901' },
        { idempotencyKey: 'customer-tax-id:cus_existing:SE556677889901' },
      )
      expect(sessionsCreate.mock.calls[0][0].customer).toBe('cus_existing')
    })

    it('keeps a tax ID the reused customer already has', async () => {
      enqueue({ data: { stripe_customer_id: 'cus_existing' } }) // subscription row
      enqueue({ data: null }) // no trial grant
      companyRows('ab')
      listTaxIds.mockResolvedValue({ data: [{ id: 'txi_1', type: 'eu_vat', value: 'SE556677889901' }] })

      await checkout()

      expect(createTaxId).not.toHaveBeenCalled()
      expect(sessionsCreate.mock.calls[0][0].tax_id_collection).toBeUndefined()
    })

    it('adds no tax ID for an enskild firma without a VAT number and still lets Checkout collect one', async () => {
      enqueue({ data: { stripe_customer_id: 'cus_existing' } }) // subscription row
      enqueue({ data: null }) // no trial grant
      companyRows('ef')

      await checkout()

      expect(listTaxIds).not.toHaveBeenCalled()
      expect(createTaxId).not.toHaveBeenCalled()
      // The owner's personnummer never goes on the invoice.
      expect(customersUpdate).toHaveBeenCalledWith('cus_existing', {
        name: 'Firma Test',
        business_name: 'Firma Test',
        address: ADDRESS,
        tax: { validate_location: 'immediately' },
      })
      const session = sessionsCreate.mock.calls[0][0]
      expect(session.tax_id_collection).toEqual({ enabled: true })
      expect(session.billing_address_collection).toBe('auto')
      expect(session.customer_update).toEqual({ name: 'auto', address: 'never' })
    })

    // Stripe Tax decides by the address on the customer. With 'auto' the payer's
    // own address replaced it, and a Swedish VAT number with an address in
    // another EU country is invoiced as reverse charge, without VAT.
    it.each(['ab', 'ef'] as const)(
      'keeps a Swedish company without a stored address in Sweden, whatever address the payer types (%s)',
      async (kind) => {
        enqueue({ data: { stripe_customer_id: 'cus_existing' } }) // subscription row
        enqueue({ data: null }) // no trial grant
        companyRows(kind, NO_ADDRESS)

        const { status } = await parseJsonResponse(await checkout())

        expect(status).toBe(200)
        expect(customersUpdate).toHaveBeenLastCalledWith('cus_existing', SWEDEN)
        const session = sessionsCreate.mock.calls[0][0]
        expect(session.automatic_tax).toEqual({ enabled: true })
        expect(session.customer_update.address).toBe('never')
        expect(session.billing_address_collection).toBe('auto')
        expect(session.custom_text.submit.message).toContain('Företagets adress är inte ifylld.')
      },
    )

    it('lets the payer give the address of a company stored in another country, as before', async () => {
      enqueue({ data: { stripe_customer_id: 'cus_existing' } }) // subscription row
      enqueue({ data: null }) // no trial grant
      companyRows('ab', { ...NO_ADDRESS, country: 'DE' })

      const { status } = await parseJsonResponse(await checkout())

      expect(status).toBe(200)
      expect(customersUpdate.mock.calls.every(([, params]) => !('address' in params))).toBe(true)
      const session = sessionsCreate.mock.calls[0][0]
      expect(session.billing_address_collection).toBe('required')
      expect(session.customer_update.address).toBe('auto')
    })

    it('uses the stored address of a company in another country, as before', async () => {
      enqueue({ data: { stripe_customer_id: 'cus_existing' } }) // subscription row
      enqueue({ data: null }) // no trial grant
      companyRows('ab', { address_line1: 'Musterweg 1', postal_code: '10115', city: 'Berlin', country: 'DE' })

      await checkout()

      expect(customersUpdate).toHaveBeenLastCalledWith(
        'cus_existing',
        expect.objectContaining({ address: { line1: 'Musterweg 1', postal_code: '10115', city: 'Berlin', country: 'DE' } }),
      )
      expect(sessionsCreate.mock.calls[0][0].customer_update.address).toBe('never')
    })

    it('opens Checkout when the Stripe prefill fails, with the customer still in Sweden', async () => {
      enqueue({ data: { stripe_customer_id: 'cus_existing' } }) // subscription row
      enqueue({ data: null }) // no trial grant
      companyRows('ab')
      customersUpdate.mockImplementation(async (_id: string, params: { name?: string }) => {
        if (params.name) throw new Error('customer_tax_location_invalid')
        return {}
      })

      const { status } = await parseJsonResponse(await checkout())

      expect(status).toBe(200)
      expect(createTaxId).not.toHaveBeenCalled()
      expect(customersUpdate).toHaveBeenLastCalledWith('cus_existing', SWEDEN)
      expect(sessionsCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          tax_id_collection: { enabled: true },
          billing_address_collection: 'auto',
          customer_update: { name: 'auto', address: 'never' },
        }),
      )
      // The company details were not written, so none are claimed.
      expect(sessionsCreate.mock.calls[0][0].custom_text).toBeUndefined()
    })

    it('keeps the address when only the tax ID was refused', async () => {
      enqueue({ data: { stripe_customer_id: 'cus_existing' } }) // subscription row
      enqueue({ data: null }) // no trial grant
      companyRows('ab')
      createTaxId.mockRejectedValue(new Error('Invalid value for eu_vat'))

      const { status } = await parseJsonResponse(await checkout())

      expect(status).toBe(200)
      expect(sessionsCreate.mock.calls[0][0].customer_update.address).toBe('never')
    })

    it('opens no Checkout for a Swedish company Stripe could not be told is in Sweden', async () => {
      enqueue({ data: { stripe_customer_id: 'cus_existing' } }) // subscription row
      enqueue({ data: null }) // no trial grant
      companyRows('ab', NO_ADDRESS)
      customersRetrieve.mockRejectedValue(new Error('Stripe is down'))

      const { status, body } = await parseJsonResponse<{ error: { code: string } }>(await checkout())

      expect(status).toBe(502)
      expect(body.error.code).toBe('TAX_LOCATION_UNSETTLED')
      expect(sessionsCreate).not.toHaveBeenCalled()
    })

    it('opens no Checkout when the company could not be read: it may be Swedish', async () => {
      enqueue({ data: { stripe_customer_id: 'cus_existing' } }) // subscription row
      enqueue({ data: null }) // no trial grant
      enqueueUser({ data: { email: 'u@example.com' } }) // the payer's profile
      enqueueUser({ data: null, error: { message: 'boom' } })
      enqueueUser({ data: null })

      const { status, body } = await parseJsonResponse<{ error: { code: string } }>(await checkout())

      expect(status).toBe(502)
      expect(body.error.code).toBe('TAX_LOCATION_UNSETTLED')
      expect(sessionsCreate).not.toHaveBeenCalled()
    })
  })

  // Checkout shows the email the Stripe customer holds and does not let the
  // payer change it, so a customer left by an unfinished checkout must not
  // keep the address the account had then.
  describe("the payer's email", () => {
    function signedInAs(email: string | null) {
      requireAuthMock.mockResolvedValue({
        user: { id: 'user-1', email, is_anonymous: false },
        supabase: userSupabase,
        error: null,
      })
    }

    function checkout() {
      sessionsCreate.mockResolvedValue({ url: 'https://stripe.test/session' })
      return POST(createMockRequest('/api/billing/checkout', { method: 'POST', body: {} }), routeParams)
    }

    it('puts the new address on a reused customer before Checkout opens, after the account changed address', async () => {
      signedInAs('new@example.com')
      enqueue({ data: { stripe_customer_id: 'cus_existing' } }) // left by an unfinished checkout
      enqueue({ data: null }) // no trial grant
      enqueueUser({ data: { email: 'new@example.com' } })

      const { status } = await parseJsonResponse(await checkout())

      expect(status).toBe(200)
      expect(customersCreate).not.toHaveBeenCalled()
      expect(customersUpdate).toHaveBeenCalledWith('cus_existing', { email: 'new@example.com' })
      expect(customersUpdate.mock.invocationCallOrder[0]).toBeLessThan(sessionsCreate.mock.invocationCallOrder[0])
    })

    it('takes the address the account has now when the access token still carries the old one', async () => {
      signedInAs('old@example.com')
      enqueue({ data: { stripe_customer_id: 'cus_existing' } }) // subscription row
      enqueue({ data: null }) // no trial grant
      enqueueUser({ data: { email: 'new@example.com' } })

      await checkout()

      expect(customersUpdate).toHaveBeenCalledWith('cus_existing', { email: 'new@example.com' })
    })

    it('creates the customer under the address the account has now', async () => {
      signedInAs('old@example.com')
      enqueue({ data: null }) // no subscription row
      enqueue({ data: null }) // no trial grant
      enqueue({ data: null }) // upsert result
      customersCreate.mockResolvedValue({ id: 'cus_new' })
      enqueueUser({ data: { email: 'new@example.com' } })

      await checkout()

      expect(customersCreate).toHaveBeenCalledWith({ email: 'new@example.com', metadata: { company_id: 'company-1' } })
      expect(customersUpdate).not.toHaveBeenCalled()
    })

    it('never touches the customer of a company that already pays: its address is changed in the portal', async () => {
      enqueue({ data: { stripe_customer_id: 'cus_existing', stripe_subscription_id: 'sub_1' } }) // subscription row
      enqueue({ data: null }) // no trial grant
      subscriptionsList.mockResolvedValue({ data: [{ id: 'sub_1', status: 'active', metadata: {} }] })

      const { status } = await parseJsonResponse(await checkout())

      expect(status).toBe(409)
      expect(customersUpdate).not.toHaveBeenCalled()
    })

    it('opens Checkout when Stripe refuses the address', async () => {
      enqueue({ data: { stripe_customer_id: 'cus_existing' } }) // subscription row
      enqueue({ data: null }) // no trial grant
      enqueueUser({ data: { email: 'new@example.com' } })
      customersUpdate.mockRejectedValue(new Error('email_invalid'))

      const { status } = await parseJsonResponse(await checkout())

      expect(status).toBe(200)
      expect(sessionsCreate).toHaveBeenCalled()
    })
  })
})
