import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

vi.unmock('@/lib/bookkeeping/ledger-coverage')

// Force the capability gate to run (no dev bypass) but stub requireCapability
// so entitlement is controlled per test. Mirrors the enable-banking suite.
vi.mock('@/lib/entitlements/has-capability', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/entitlements/has-capability')>()
  return { ...actual, requireCapability: vi.fn().mockResolvedValue(null) }
})

// Never let a unit test reach the Stripe API: deauthorize is mocked, the pure
// env-derived helpers (buildAuthorizeUrl, isStripeConnectConfigured) stay real.
vi.mock('../lib/connect', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/connect')>()
  return { ...actual, deauthorizeAccount: vi.fn().mockResolvedValue(undefined) }
})

// The balance-transaction sync has its own suite; here it only needs to be
// callable, and the service client it runs on must be observable.
vi.mock('../lib/transaction-sync', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/transaction-sync')>()
  return { ...actual, syncStripeBalanceTransactions: vi.fn() }
})
vi.mock('@/lib/auth/api-keys', () => ({
  createServiceClientNoCookies: vi.fn(() => ({ service: true })),
}))

// Only this host resolves in the brands table: a registered white-label domain.
vi.mock('@/lib/branding/resolve', () => ({
  resolveBrandResultByHost: vi.fn(async (host: string) => ({
    brand: host === 'books.partner.example' ? { domain: host } : null,
    lookupFailed: false,
  })),
}))

import { stripeExtension } from '../index'
import { requireCapability, capabilityBlockedResponse } from '@/lib/entitlements/has-capability'
import { CAPABILITY } from '@/lib/entitlements/keys'
import { deauthorizeAccount } from '../lib/connect'
import { syncStripeBalanceTransactions } from '../lib/transaction-sync'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { MANUAL_SYNC_BUDGET_MS } from '@/lib/feed-sync/connector-routes'
import type { ExtensionContext } from '@/lib/extensions/types'

function findRoute(method: string, path: string) {
  const route = stripeExtension.apiRoutes?.find((r) => r.method === method && r.path === path)
  expect(route, `${method} ${path} must be registered`).toBeDefined()
  return route!
}

function makeRequest(method: string, body?: unknown): Request {
  return new Request('https://test.local/api/extensions/ext/stripe/x', {
    method,
    headers: { 'Content-Type': 'application/json' },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  })
}

function makeContext(supabase: unknown): ExtensionContext {
  return {
    userId: 'user-1',
    companyId: 'company-1',
    extensionId: 'stripe',
    requestId: 'req_test',
    supabase,
    emit: vi.fn().mockResolvedValue(undefined),
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    settings: {
      get: vi.fn().mockResolvedValue(null),
      set: vi.fn().mockResolvedValue(undefined),
      clear: vi.fn().mockResolvedValue(undefined),
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any
}

const USER = { id: 'user-1', is_anonymous: false }

/**
 * The next service client the route creates, answering `results` in order:
 * the shared feed routes look the connection up on the service role.
 */
function serviceReturning(...results: Array<{ data?: unknown; error?: unknown }>) {
  const service = createQueuedMockSupabase()
  for (const result of results) service.enqueue(result)
  vi.mocked(createServiceClientNoCookies).mockReturnValueOnce(service.supabase as never)
  return service
}

describe('stripe extension routes', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(requireCapability).mockResolvedValue(null)
    vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test_123')
    vi.stubEnv('STRIPE_CONNECT_CLIENT_ID', 'ca_test_123')
    vi.stubEnv('NEXT_PUBLIC_APP_URL', 'http://localhost:3000')
  })

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  describe('POST /connect', () => {

    it('blocks anonymous (sandbox) users before any external call', async () => {
      const { supabase } = createQueuedMockSupabase()
      // The dispatcher marks an anonymous (sandbox) session on the context.
      const res = await findRoute('POST', '/connect').handler(
        makeRequest('POST', {}),
        { ...makeContext(supabase), isAnonymous: true },
      )
      expect(res.status).toBe(403)
      const body = await res.json()
      expect(body.sandbox_blocked).toBe(true)
    })

    it('blocks sandbox companies', async () => {
      const { supabase, enqueue } = createQueuedMockSupabase()
      supabase.auth.getUser.mockResolvedValue({ data: { user: USER }, error: null })
      enqueue({ data: { is_sandbox: true } }) // company_settings
      const res = await findRoute('POST', '/connect').handler(
        makeRequest('POST', {}),
        makeContext(supabase),
      )
      expect(res.status).toBe(403)
      const body = await res.json()
      expect(body.sandbox_blocked).toBe(true)
    })

    it('returns 403 capability_blocked when not entitled', async () => {
      const { supabase, enqueue } = createQueuedMockSupabase()
      supabase.auth.getUser.mockResolvedValue({ data: { user: USER }, error: null })
      enqueue({ data: { is_sandbox: false } })
      vi.mocked(requireCapability).mockResolvedValue(
        capabilityBlockedResponse(CAPABILITY.stripe_payments),
      )
      const res = await findRoute('POST', '/connect').handler(
        makeRequest('POST', {}),
        makeContext(supabase),
      )
      expect(res.status).toBe(403)
      const body = await res.json()
      expect(body.capability_blocked).toBe(true)
      expect(body.capability).toBe(CAPABILITY.stripe_payments)
    })

    it('returns 503 when Connect is not configured', async () => {
      vi.stubEnv('STRIPE_CONNECT_CLIENT_ID', '')
      const { supabase, enqueue } = createQueuedMockSupabase()
      supabase.auth.getUser.mockResolvedValue({ data: { user: USER }, error: null })
      enqueue({ data: { is_sandbox: false } })
      const res = await findRoute('POST', '/connect').handler(
        makeRequest('POST', {}),
        makeContext(supabase),
      )
      expect(res.status).toBe(503)
    })

    it('starts a further Stripe account beside an active one: a company may connect several', async () => {
      const { supabase, enqueue } = createQueuedMockSupabase()
      supabase.auth.getUser.mockResolvedValue({ data: { user: USER }, error: null })
      enqueue({ data: { is_sandbox: false } })
      enqueue({
        data: [{ id: 'conn-1', status: 'active', created_at: new Date().toISOString() }],
      })
      enqueue({ data: { id: 'conn-new' } }) // insert
      const res = await findRoute('POST', '/connect').handler(
        makeRequest('POST', {}),
        makeContext(supabase),
      )
      expect(res.status).toBe(200)
      expect(((await res.json()) as { url: string }).url).toContain('connect.stripe.com')
    })

    it('returns 409 when a fresh pending connection exists (double-click guard)', async () => {
      const { supabase, enqueue } = createQueuedMockSupabase()
      supabase.auth.getUser.mockResolvedValue({ data: { user: USER }, error: null })
      enqueue({ data: { is_sandbox: false } })
      enqueue({
        data: [{ id: 'conn-1', status: 'pending', created_at: new Date().toISOString() }],
      })
      const res = await findRoute('POST', '/connect').handler(
        makeRequest('POST', {}),
        makeContext(supabase),
      )
      expect(res.status).toBe(409)
    })

    it('stages a pending connection and returns the Stripe authorize URL', async () => {
      const { supabase, enqueue } = createQueuedMockSupabase()
      supabase.auth.getUser.mockResolvedValue({ data: { user: USER }, error: null })
      enqueue({ data: { is_sandbox: false } })
      enqueue({ data: [] }) // no existing connections
      enqueue({ data: { id: 'conn-new' } }) // insert
      const res = await findRoute('POST', '/connect').handler(
        makeRequest('POST', {}),
        makeContext(supabase),
      )
      expect(res.status).toBe(200)
      const body = (await res.json()) as { url: string }
      const url = new URL(body.url)
      expect(url.origin + url.pathname).toBe('https://connect.stripe.com/oauth/authorize')
      expect(url.searchParams.get('client_id')).toBe('ca_test_123')
      expect(url.searchParams.get('scope')).toBe('read_write')
      expect(url.searchParams.get('state')).toBeTruthy()
      expect(url.searchParams.get('redirect_uri')).toBe(
        'http://localhost:3000/api/extensions/stripe/callback',
      )
    })

    it('records the brand origin the flow started on, keeping the redirect URI canonical', async () => {
      const { supabase, enqueue, findCall } = createQueuedMockSupabase()
      supabase.auth.getUser.mockResolvedValue({ data: { user: USER }, error: null })
      enqueue({ data: { is_sandbox: false } })
      enqueue({ data: [] }) // no existing connections
      enqueue({ data: { id: 'conn-new' } }) // insert
      const request = new Request('https://books.partner.example/api/extensions/ext/stripe/connect', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', host: 'books.partner.example' },
        body: '{}',
      })
      const res = await findRoute('POST', '/connect').handler(request, makeContext(supabase))

      expect(res.status).toBe(200)
      const inserted = findCall('stripe_connections', 'insert')?.[0] as Record<string, unknown>
      expect(inserted).toMatchObject({ status: 'pending', return_origin: 'https://books.partner.example' })
      // Stripe only accepts the registered callback, so the provider leg stays canonical.
      const url = new URL(((await res.json()) as { url: string }).url)
      expect(url.searchParams.get('redirect_uri')).toBe(
        'http://localhost:3000/api/extensions/stripe/callback',
      )
    })

    it('records the canonical origin for a host that is not a registered brand', async () => {
      const { supabase, enqueue, findCall } = createQueuedMockSupabase()
      supabase.auth.getUser.mockResolvedValue({ data: { user: USER }, error: null })
      enqueue({ data: { is_sandbox: false } })
      enqueue({ data: [] })
      enqueue({ data: { id: 'conn-new' } })
      const request = new Request('https://evil.example/api/extensions/ext/stripe/connect', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', host: 'evil.example' },
        body: '{}',
      })
      await findRoute('POST', '/connect').handler(request, makeContext(supabase))

      const inserted = findCall('stripe_connections', 'insert')?.[0] as Record<string, unknown>
      expect(inserted.return_origin).toBe('http://localhost:3000')
    })
  })

  describe('DELETE /disconnect', () => {
    it('returns 404 when no connection exists', async () => {
      const { supabase, enqueue } = createQueuedMockSupabase()
      supabase.auth.getUser.mockResolvedValue({ data: { user: USER }, error: null })
      enqueue({ data: [] })
      const res = await findRoute('DELETE', '/disconnect').handler(
        makeRequest('DELETE', {}),
        makeContext(supabase),
      )
      expect(res.status).toBe(404)
    })

    it('deauthorizes an active connection and marks it revoked', async () => {
      const { supabase, enqueue } = createQueuedMockSupabase()
      supabase.auth.getUser.mockResolvedValue({ data: { user: USER }, error: null })
      enqueue({
        data: [{ id: 'conn-1', status: 'active', stripe_account_id: 'acct_1' }],
      })
      enqueue({ data: null, error: null }) // update -> revoked
      const ctx = makeContext(supabase)
      const res = await findRoute('DELETE', '/disconnect').handler(
        makeRequest('DELETE', { connection_id: 'conn-1' }),
        ctx,
      )
      expect(res.status).toBe(200)
      expect(vi.mocked(deauthorizeAccount)).toHaveBeenCalledWith('acct_1')
      expect(ctx.emit).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'stripe.disconnected' }),
      )
    })

    it('still revokes locally when Stripe deauthorize fails', async () => {
      const { supabase, enqueue } = createQueuedMockSupabase()
      supabase.auth.getUser.mockResolvedValue({ data: { user: USER }, error: null })
      vi.mocked(deauthorizeAccount).mockRejectedValueOnce(new Error('already revoked'))
      enqueue({
        data: [{ id: 'conn-1', status: 'active', stripe_account_id: 'acct_1' }],
      })
      enqueue({ data: null, error: null })
      const res = await findRoute('DELETE', '/disconnect').handler(
        makeRequest('DELETE', {}),
        makeContext(supabase),
      )
      expect(res.status).toBe(200)
    })
  })

  describe('GET /status', () => {

    it('prefers the active connection and reports configured', async () => {
      const { supabase, enqueue } = createQueuedMockSupabase()
      supabase.auth.getUser.mockResolvedValue({ data: { user: USER }, error: null })
      enqueue({
        data: [
          { id: 'conn-2', status: 'error', stripe_account_id: null },
          { id: 'conn-1', status: 'active', stripe_account_id: 'acct_1', livemode: true },
        ],
      })
      const res = await findRoute('GET', '/status').handler(
        makeRequest('GET'),
        makeContext(supabase),
      )
      expect(res.status).toBe(200)
      const body = (await res.json()) as {
        configured: boolean
        connection: { id: string } | null
      }
      expect(body.configured).toBe(true)
      expect(body.connection?.id).toBe('conn-1')
    })

    it('lists each Stripe account once, and a failed attempt only when it came after the last connection', async () => {
      const { supabase, enqueue } = createQueuedMockSupabase()
      enqueue({
        data: [
          { id: 'retry-b', status: 'error', stripe_account_id: null },
          { id: 'live-b', status: 'active', stripe_account_id: 'acct_b' },
          { id: 'live-a', status: 'active', stripe_account_id: 'acct_a' },
          { id: 'old-failed', status: 'error', stripe_account_id: null },
        ],
      })
      const res = await findRoute('GET', '/status').handler(makeRequest('GET'), makeContext(supabase))
      const body = (await res.json()) as { connection: { id: string }; connections: { id: string }[] }
      expect(body.connections.map((c) => c.id)).toEqual(['retry-b', 'live-b', 'live-a'])
      expect(body.connection.id).toBe('live-b')
    })

    it('drops a failed attempt once a connection made after it is active', async () => {
      const { supabase, enqueue } = createQueuedMockSupabase()
      enqueue({
        data: [
          { id: 'live-b', status: 'active', stripe_account_id: 'acct_b' },
          { id: 'failed', status: 'error', stripe_account_id: null },
          { id: 'live-a', status: 'active', stripe_account_id: 'acct_a' },
        ],
      })
      const res = await findRoute('GET', '/status').handler(makeRequest('GET'), makeContext(supabase))
      const body = (await res.json()) as { connections: { id: string }[] }
      expect(body.connections.map((c) => c.id)).toEqual(['live-b', 'live-a'])
    })
  })
})

describe('stripe POST /backfill', () => {
  const ACTIVE = {
    id: 'conn-1',
    status: 'active',
    company_id: 'company-1',
    user_id: 'user-1',
    stripe_account_id: 'acct_1',
    last_balance_txn_synced_at: '2026-09-14T00:00:00.000Z',
  }

  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(requireCapability).mockResolvedValue(null)
  })

  it('rejects a date it cannot honour with 400', async () => {
    const { supabase } = createQueuedMockSupabase()
    supabase.auth.getUser.mockResolvedValue({ data: { user: USER }, error: null })
    const route = findRoute('POST', '/backfill')
    for (const from of [undefined, 'igar', '2026-02-31', '3000-01-01', '1990-01-01']) {
      const res = await route.handler(makeRequest('POST', { from }), makeContext(supabase))
      expect(res.status, `from=${String(from)}`).toBe(400)
    }
    expect(syncStripeBalanceTransactions).not.toHaveBeenCalled()
  })

  it('returns 404 without an active connection', async () => {
    const { supabase } = createQueuedMockSupabase()
    supabase.auth.getUser.mockResolvedValue({ data: { user: USER }, error: null })
    serviceReturning({ data: [] })
    const res = await findRoute('POST', '/backfill').handler(
      makeRequest('POST', { from: '2026-01-01' }),
      makeContext(supabase),
    )
    expect(res.status).toBe(404)
    expect(syncStripeBalanceTransactions).not.toHaveBeenCalled()
  })

  it('moves the cursor to Swedish midnight of the chosen date and syncs from there', async () => {
    // Rows are dated on the Swedish day (crm#1344): 1 January starts at
    // 23:00Z on 31 December, or its first hour would fall outside the backfill.
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    supabase.auth.getUser.mockResolvedValue({ data: { user: USER }, error: null })
    const service = serviceReturning({ data: [ACTIVE] })
    enqueue({ data: [] }) // cursor update (session client)
    vi.mocked(syncStripeBalanceTransactions).mockResolvedValue({
      fetched: 6,
      imported: 9,
      duplicates: 0,
      errors: 0,
      foreignCurrency: 0, foreignCurrencyLeftOut: 0,
    })
    const res = await findRoute('POST', '/backfill').handler(
      makeRequest('POST', { from: '2026-01-01' }),
      makeContext(supabase),
    )
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.from).toBe('2025-12-31T23:00:00.000Z')
    expect(body.transactions.imported).toBe(9)
    const updates = findCalls('stripe_connections', 'update')
    // The backfill clears the last sync error like every other feed's does.
    expect(updates[0][0]).toEqual({
      last_balance_txn_synced_at: '2025-12-31T23:00:00.000Z',
      error_message: null,
    })
    // The sync must see the moved cursor, not the stored one, and run on the
    // service client like the manual sync.
    expect(vi.mocked(syncStripeBalanceTransactions).mock.calls[0][0]).toBe(service.supabase)
    expect(vi.mocked(syncStripeBalanceTransactions).mock.calls[0][1].last_balance_txn_synced_at).toBe(
      '2025-12-31T23:00:00.000Z',
    )
    // Under the shops' manual budget, so it answers inside the panel's own
    // timeout instead of running past it (accounted#209).
    const deadlineMs = vi.mocked(syncStripeBalanceTransactions).mock.calls[0][3]
    expect(deadlineMs).toBeGreaterThan(Date.now())
    expect(deadlineMs).toBeLessThanOrEqual(Date.now() + MANUAL_SYNC_BUDGET_MS)
  })

  it('starts after a hand-entered samlingsverifikat on 1686, at Swedish midnight (crm#1386)', async () => {
    // The company booked 1-17 October by hand in one voucher dated the 17th,
    // then fetched from the 17th to catch a payment made at 01:00 on the 18th.
    // The 17th's rows are in that voucher already: the fetch starts on the 18th.
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    supabase.auth.getUser.mockResolvedValue({ data: { user: USER }, error: null })
    const service = serviceReturning(
      { data: [ACTIVE] }, // the connection
      { data: [] }, // the company's cash accounts: the balance was never moved, so 1686
      { data: [ACTIVE] }, // the company's first connected Stripe account: this one
      { data: null }, // no SIE migration
      { data: [{ id: 'je-13', entry_date: '2026-10-17' }] }, // hand-entered vouchers from the 17th
      { data: [] }, // no mailed SIE file's verifikat on the account (imported_entries)
      { data: [{ id: 'line-1', journal_entry_id: 'je-13', account_number: '1686' }] }, // its 1686 leg
    )
    enqueue({ data: [] }) // cursor update (session client)
    vi.mocked(syncStripeBalanceTransactions).mockResolvedValue({
      fetched: 1,
      imported: 2,
      duplicates: 0,
      errors: 0,
      foreignCurrency: 0, foreignCurrencyLeftOut: 0,
    })
    const res = await findRoute('POST', '/backfill').handler(
      makeRequest('POST', { from: '2026-10-17' }),
      makeContext(supabase),
    )
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.booked_through).toBe('2026-10-17')
    expect(body.from).toBe('2026-10-17T22:00:00.000Z')
    expect(findCalls('stripe_connections', 'update')[0][0]).toEqual({
      last_balance_txn_synced_at: '2026-10-17T22:00:00.000Z',
      error_message: null,
    })
    expect(service.findCall('journal_entries', 'eq')).toEqual(['company_id', 'company-1'])
    expect(service.findCalls('journal_entry_lines', 'in')).toContainEqual(['account_number', ['1686']])
  })

  it('reads the books on the account the company chose for the balance, not 1686', async () => {
    // A company that has always kept Stripe on 1943 moved the balance there:
    // its own vouchers on 1943 say which days the books already hold.
    const { supabase, enqueue } = createQueuedMockSupabase()
    supabase.auth.getUser.mockResolvedValue({ data: { user: USER }, error: null })
    const service = serviceReturning(
      { data: [ACTIVE] }, // the connection
      { data: [{ id: 'cash-stripe', ledger_account: '1943', bank_connection_id: null, payment_provider: 'stripe' }] },
      { data: [ACTIVE] }, // the connections: a balance that names none is the first account's
      { data: null }, // no SIE migration
      { data: [{ id: 'je-20', entry_date: '2026-10-20' }] }, // a hand-entered voucher from the 17th on
      { data: [] }, // no mailed SIE file's verifikat on the account (imported_entries)
      { data: [{ id: 'line-1', journal_entry_id: 'je-20', account_number: '1943' }] }, // its 1943 leg
    )
    enqueue({ data: [] }) // cursor update (session client)
    vi.mocked(syncStripeBalanceTransactions).mockResolvedValue({
      fetched: 0,
      imported: 0,
      duplicates: 0,
      errors: 0,
      foreignCurrency: 0, foreignCurrencyLeftOut: 0,
    })
    const res = await findRoute('POST', '/backfill').handler(
      makeRequest('POST', { from: '2026-10-17' }),
      makeContext(supabase),
    )
    expect(res.status).toBe(200)
    expect((await res.json()).booked_through).toBe('2026-10-20')
    expect(service.findCalls('journal_entry_lines', 'in')).toContainEqual(['account_number', ['1943']])
  })

  it('reads the books on the chosen connection\'s own balance account, not the first account\'s', async () => {
    // Two accounts: the first keeps 1686, the second's balance is on 1931. A
    // backfill of the second reads only 1931, so the first's vouchers on 1686
    // never say which days the second's books hold.
    const SECOND = { ...ACTIVE, id: 'conn-2', stripe_account_id: 'acct_2' }
    const { supabase, enqueue } = createQueuedMockSupabase()
    supabase.auth.getUser.mockResolvedValue({ data: { user: USER }, error: null })
    const service = serviceReturning(
      { data: [SECOND] }, // the connection connection_id names
      {
        data: [
          { id: 'cash-1', ledger_account: '1686', bank_connection_id: null, payment_provider: 'stripe', payment_provider_account: 'acct_1' },
          { id: 'cash-2', ledger_account: '1931', bank_connection_id: null, payment_provider: 'stripe', payment_provider_account: 'acct_2' },
        ],
      },
      { data: null }, // no SIE migration
      { data: [{ id: 'je-21', entry_date: '2026-10-21' }] }, // a hand-entered voucher from the 17th on
      { data: [] }, // no mailed SIE file's verifikat on the account (imported_entries)
      { data: [{ id: 'line-1', journal_entry_id: 'je-21', account_number: '1931' }] }, // its 1931 leg
    )
    enqueue({ data: [] }) // cursor update (session client)
    vi.mocked(syncStripeBalanceTransactions).mockResolvedValue({
      fetched: 0,
      imported: 0,
      duplicates: 0,
      errors: 0,
      foreignCurrency: 0, foreignCurrencyLeftOut: 0,
    })
    const res = await findRoute('POST', '/backfill').handler(
      makeRequest('POST', { from: '2026-10-17', connection_id: 'conn-2' }),
      makeContext(supabase),
    )
    expect(res.status).toBe(200)
    expect((await res.json()).booked_through).toBe('2026-10-21')
    expect(service.findCalls('stripe_connections', 'eq')).toContainEqual(['id', 'conn-2'])
    expect(service.findCalls('journal_entry_lines', 'in')).toContainEqual(['account_number', ['1931']])
    expect(vi.mocked(syncStripeBalanceTransactions).mock.calls[0][1].stripe_account_id).toBe('acct_2')
  })
})
