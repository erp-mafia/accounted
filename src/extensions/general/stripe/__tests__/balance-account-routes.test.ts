import { describe, it, expect, vi, beforeEach } from 'vitest'

const changeProviderBalanceLedger = vi.fn()
vi.mock('@/lib/cash-accounts/ledger-change', () => ({
  changeProviderBalanceLedger: (...a: unknown[]) => changeProviderBalanceLedger(...a),
}))

import { balanceAccountRoutes } from '../lib/balance-account-routes'
import { createQueuedMockSupabase } from '@/tests/helpers'
import type { ExtensionContext } from '@/lib/extensions/types'

function route(method: string) {
  const found = balanceAccountRoutes.find((r) => r.method === method && r.path === '/balance-account')
  expect(found, `${method} /balance-account must be registered`).toBeDefined()
  return found as Extract<(typeof balanceAccountRoutes)[number], { handler: (r: Request, c: ExtensionContext) => Promise<Response> }>
}

function context(supabase: unknown): ExtensionContext {
  return {
    userId: 'user-1',
    companyId: 'company-1',
    extensionId: 'stripe',
    requestId: 'req_test',
    supabase,
    emit: vi.fn(),
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    settings: { get: vi.fn(), set: vi.fn(), clear: vi.fn() },
    services: {},
  } as unknown as ExtensionContext
}

function patch(body: unknown, query = ''): Request {
  return new Request(`https://test.local/api/extensions/ext/stripe/balance-account${query}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
}

beforeEach(() => {
  vi.clearAllMocks()
})

const CONNECTION_ID = '6f1c2a5e-8d3b-4c7a-9e21-0b5d4f3a2c10'
const FIRST = { id: 'conn-a', stripe_account_id: 'acct_a', display_name: 'Butik A' }
const FURTHER = { id: CONNECTION_ID, stripe_account_id: 'acct_b', display_name: 'Butik B' }

function get(query = ''): Request {
  return new Request(`https://test.local/api/extensions/ext/stripe/balance-account${query}`)
}

describe('GET /balance-account', () => {
  it('answers 1686 with its name while the company has chosen no account', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: [FIRST] })
    enqueue({ data: [{ id: 'cash-bank', ledger_account: '1930', bank_connection_id: 'conn-1', payment_provider: null }] })
    enqueue({ data: [FIRST] }) // the company's first connected Stripe account: this one, so 1686
    enqueue({ data: { account_name: 'Fordringar för kontokort och kuponger' } })
    const res = await route('GET').handler(get(), context(supabase))
    expect(res.status).toBe(200)
    expect((await res.json()).data).toEqual({
      cash_account_id: null,
      ledger_account: '1686',
      account_name: 'Fordringar för kontokort och kuponger',
    })
    expect(findCalls('chart_of_accounts', 'eq')).toContainEqual(['account_number', '1686'])
  })

  it('names 1686 by its BAS name before the first sync has put it in the chart', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: [] })
    enqueue({ data: [] })
    enqueue({ data: null })
    const res = await route('GET').handler(get(), context(supabase))
    expect((await res.json()).data).toEqual({
      cash_account_id: null,
      ledger_account: '1686',
      account_name: 'Fordringar för kontokort och kuponger',
    })
  })

  it('answers the account the balance was moved to', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: [FIRST] })
    enqueue({ data: [{ id: 'cash-stripe', ledger_account: '1943', bank_connection_id: null, payment_provider: 'stripe' }] })
    enqueue({ data: [{ ...FIRST, status: 'active' }] }) // the connections: a balance that names none is the first account's
    enqueue({ data: { account_name: 'Stripe' } })
    const res = await route('GET').handler(get(), context(supabase))
    expect((await res.json()).data).toEqual({ cash_account_id: 'cash-stripe', ledger_account: '1943', account_name: 'Stripe' })
  })

  it('plans a further Stripe account on a free bank account named after it, never on the first account\'s 1686', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: [FURTHER] })
    enqueue({
      data: [{
        id: 'cash-a', ledger_account: '1686', bank_connection_id: null, payment_provider: 'stripe',
        payment_provider_account: 'acct_a', currency: 'SEK',
      }],
    })
    enqueue({ data: [] })
    enqueue({ data: null })
    const res = await route('GET').handler(get(`?connection_id=${CONNECTION_ID}`), context(supabase))
    expect((await res.json()).data).toEqual({ cash_account_id: null, ledger_account: '1931', account_name: 'Stripe-saldo Butik B' })
    expect(findCalls('stripe_connections', 'eq')).toContainEqual(['id', CONNECTION_ID])
  })

  it('plans a further account on a free bank account while 1686 is still free, never on 1686', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: [FURTHER] })
    enqueue({ data: [] })
    enqueue({ data: [{ ...FIRST, status: 'active' }, { ...FURTHER, status: 'active' }] }) // the first connected account is another
    enqueue({ data: [] })
    enqueue({ data: null })
    const res = await route('GET').handler(get(`?connection_id=${CONNECTION_ID}`), context(supabase))
    expect((await res.json()).data).toEqual({ cash_account_id: null, ledger_account: '1931', account_name: 'Stripe-saldo' })
  })

  it('answers 404 for a connection that is not one of the company\'s active ones', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: [] })
    const res = await route('GET').handler(get(`?connection_id=${CONNECTION_ID}`), context(supabase))
    expect(res.status).toBe(404)
  })

  it('refuses a connection_id that is not a uuid', async () => {
    const res = await route('GET').handler(get('?connection_id=conn-a'), context(createQueuedMockSupabase().supabase))
    expect(res.status).toBe(400)
  })

  it('says it failed when the accounts cannot be read, never a guessed 1686', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: [FIRST] })
    enqueue({ error: { code: '57014', message: 'canceling statement due to statement timeout' } })
    const res = await route('GET').handler(get(), context(supabase))
    expect(res.status).toBe(500)
  })
})

describe('PATCH /balance-account', () => {
  it('is owner/admin only at the dispatcher', () => {
    expect(route('PATCH')).toMatchObject({ requireAdmin: true })
  })

  it('refuses a body without a four-digit account', async () => {
    const res = await route('PATCH').handler(patch({ ledger_account: '19x3' }), context(createQueuedMockSupabase().supabase))
    expect(res.status).toBe(400)
    expect(changeProviderBalanceLedger).not.toHaveBeenCalled()
  })

  it('previews on a dry run and writes through the ledger change on the real one', async () => {
    const view = { connection_id: null, moves: [{ from_ledger: '1686', to_ledger: '1943', booked_rows: 1, unbooked_rows: 0 }] }
    changeProviderBalanceLedger.mockResolvedValueOnce({ ok: true, dryRun: true, preview: view })
    const ctx = context(createQueuedMockSupabase().supabase)
    const dry = await route('PATCH').handler(patch({ ledger_account: '1943' }, '?dry_run=true'), ctx)
    expect(dry.status).toBe(200)
    expect((await dry.json()).data).toEqual(view)
    expect(changeProviderBalanceLedger).toHaveBeenLastCalledWith(
      expect.objectContaining({ companyId: 'company-1', userId: 'user-1' }), 'stripe', '1943', { dryRun: true },
    )

    changeProviderBalanceLedger.mockResolvedValueOnce({ ok: true, data: view })
    const real = await route('PATCH').handler(patch({ ledger_account: '1943' }), ctx)
    expect((await real.json()).data).toEqual(view)
    expect(changeProviderBalanceLedger).toHaveBeenLastCalledWith(expect.anything(), 'stripe', '1943', { dryRun: false })
  })

  it('changes the balance of the Stripe account connection_id names', async () => {
    const view = { connection_id: null, moves: [] }
    changeProviderBalanceLedger.mockResolvedValueOnce({ ok: true, data: view })
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: [FURTHER] })
    const res = await route('PATCH').handler(patch({ ledger_account: '1935' }, `?connection_id=${CONNECTION_ID}`), context(supabase))
    expect(res.status).toBe(200)
    expect(changeProviderBalanceLedger).toHaveBeenLastCalledWith(expect.anything(), 'stripe', '1935', {
      dryRun: false,
      owner: { account: 'acct_b', label: 'Butik B' },
    })
  })

  it('answers 404 and changes nothing for a connection that is not active', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: [] })
    const res = await route('PATCH').handler(patch({ ledger_account: '1935' }, `?connection_id=${CONNECTION_ID}`), context(supabase))
    expect(res.status).toBe(404)
    expect(changeProviderBalanceLedger).not.toHaveBeenCalled()
  })

  it('answers a refusal with its own sentence', async () => {
    changeProviderBalanceLedger.mockResolvedValueOnce({
      ok: false,
      code: 'VALIDATION_ERROR',
      messageSv: 'Stripe-saldot kan bokföras på 1686 eller på ett bankkonto i 1920-1999.',
      messageEn: 'The Stripe balance can be booked on 1686 or on a bank account in 1920-1999.',
      details: { field: 'ledger_account', reason: 'not_a_provider_balance_account' },
    })
    const res = await route('PATCH').handler(patch({ ledger_account: '1910' }), context(createQueuedMockSupabase().supabase))
    expect(res.status).toBe(400)
    expect(JSON.stringify(await res.json())).toContain('Stripe-saldot kan bokföras på 1686')
  })

  it('answers a number another account holds as a conflict', async () => {
    changeProviderBalanceLedger.mockResolvedValueOnce({
      ok: false,
      code: 'CASH_ACCOUNT_LEDGER_TAKEN',
      messageSv: '1930 används redan av ett annat bankkonto eller företagskort i företaget. Välj ett annat bokföringskonto.',
      details: { ledger_account: '1930' },
    })
    const res = await route('PATCH').handler(patch({ ledger_account: '1930' }), context(createQueuedMockSupabase().supabase))
    expect(res.status).toBe(409)
    expect(JSON.stringify(await res.json())).toContain('1930 används redan')
  })
})
