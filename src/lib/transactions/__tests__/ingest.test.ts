/**
 * Tests for the generic transaction ingestion pipeline.
 *
 * Covers deduplication, insert, invoice matching, auto-categorization,
 * and result aggregation.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { enrichmentPatch, ingestTransactions } from '../ingest'
import type { RawTransaction } from '@/types'
import { makeCustomer, makeInvoice, makeJournalEntry, makeSupplier, makeSupplierInvoice, makeTransaction } from '@/tests/helpers'
import type { BankTransactionPartInput } from '@/types'
import { fullRawTransaction } from '@/tests/fixtures/full-raw-transaction'
import { ARCIM, arcimDebit, arcimOrder, order as paymentOrder } from '@/lib/payments/orders/__tests__/fixtures'

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

// The pipeline's own log records, for the tests that say a step degraded
// out loud (the test env prints no warn line). Every other module logs as usual.
const { ingestLogs } = vi.hoisted(() => ({ ingestLogs: [] as Array<Record<string, unknown>> }))
vi.mock('@/lib/logger', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/logger')>()
  return {
    ...actual,
    createLogger: (module: string, base = {}) =>
      module === 'transactions.ingest'
        ? actual.createTestLogger(module, ingestLogs as never, base)
        : actual.createLogger(module, base),
  }
})

const mockEvaluateMappingRules = vi.fn()
vi.mock('@/lib/bookkeeping/mapping-engine', () => ({
  evaluateMappingRules: (...args: unknown[]) => mockEvaluateMappingRules(...args),
}))

const mockCreateTransactionJournalEntry = vi.fn()
vi.mock('@/lib/bookkeeping/transaction-entries', () => ({
  createTransactionJournalEntry: (...args: unknown[]) =>
    mockCreateTransactionJournalEntry(...args),
}))

const mockLoadInvoiceMatchPool = vi.fn()
const mockBestInvoiceMatch = vi.fn()
vi.mock('@/lib/invoices/invoice-matching', async (importOriginal) => ({
  CONFIDENCE: (await importOriginal<typeof import('@/lib/invoices/invoice-matching')>()).CONFIDENCE,
  loadInvoiceMatchPool: (...args: unknown[]) => mockLoadInvoiceMatchPool(...args),
  // What the ingest matcher asks; never a tie here.
  offeredInvoiceMatch: (...args: unknown[]) => mockBestInvoiceMatch(...args),
}))
// The company's auto-book switch (crm#2226) is off, as for every company
// that has not turned it on: the passes here hint, they never book. The one
// test that turns it on says so.
const { mockReadAutoBook, mockAutoBookSplit } = vi.hoisted(() => ({ mockReadAutoBook: vi.fn(), mockAutoBookSplit: vi.fn() }))
vi.mock('@/lib/invoices/customer-payment-auto-book', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/invoices/customer-payment-auto-book')>()),
  readCustomerPaymentAutoBook: (...args: unknown[]) => mockReadAutoBook(...args),
}))
vi.mock('@/lib/composition/deposit-split-booking', async () => {
  const { exactReferenceSplitAllocations } = await vi.importActual<typeof import('@/lib/invoices/customer-payment-auto-book')>(
    '@/lib/invoices/customer-payment-auto-book',
  )
  return {
    DEPOSIT_SPLIT_BOOKING: {
      isOn: (...args: unknown[]) => mockReadAutoBook(...args),
      allocations: exactReferenceSplitAllocations,
      book: (...args: unknown[]) => mockAutoBookSplit(...args),
    },
  }
})
// Default: no open invoices. Survives vi.clearAllMocks like the pool below.
mockLoadInvoiceMatchPool.mockResolvedValue({ invoices: [] })

const mockFetchExchangeRate = vi.fn()
vi.mock('@/lib/currency/riksbanken', () => ({
  fetchExchangeRate: (...args: unknown[]) => mockFetchExchangeRate(...args),
}))

// Mocked so the open-begäran pool consumes no slot in the queued Supabase
// mock: every existing test enqueues results in the pre-fetch order.
const mockLoadOpenRotRutPayoutRequests = vi.fn()
vi.mock('@/lib/invoices/rot-rut-payout-candidates', () => ({
  loadOpenRotRutPayoutRequests: (...args: unknown[]) => mockLoadOpenRotRutPayoutRequests(...args),
}))
// Default: no open begäran. vi.clearAllMocks keeps implementations, so this
// survives beforeEach; tests that need a pool override it.
mockLoadOpenRotRutPayoutRequests.mockResolvedValue([])

// Mocked for the same reason: a batch without a settlement account binds each
// row to the company's default account (crm#1171). The rule has its own suite
// (lib/cash-accounts, the MCP door); here only when ingest asks and what it
// stores. Default: no single account answers, the row stays unbound.
const mockResolveDefaultCashAccountId = vi.fn()
vi.mock('@/lib/cash-accounts/service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/cash-accounts/service')>()),
  // The mock answers the account's id; the resolver answers the account.
  resolveDefaultCashAccount: async (...args: unknown[]) => {
    const id = await mockResolveDefaultCashAccountId(...args)
    return id ? { id, ledger_account: '1930' } : null
  },
}))
mockResolveDefaultCashAccountId.mockResolvedValue(null)

// Mocked for the same reason: the open bank payment orders are read once per
// batch, and the settle itself (the booking, the order link) is pinned in
// lib/payments/orders/__tests__/auto-settle.test.ts. The matcher runs for real.
const mockLoadOpenPaymentOrders = vi.fn()
const mockSettleOrderWithDebit = vi.fn()
vi.mock('@/lib/payments/orders/auto-settle', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/payments/orders/auto-settle')>()
  return {
    ...actual,
    loadOpenPaymentOrders: (...args: unknown[]) => mockLoadOpenPaymentOrders(...args),
    settleOrderWithDebit: (...args: unknown[]) => mockSettleOrderWithDebit(...args),
  }
})
// Default: no open orders.
mockLoadOpenPaymentOrders.mockResolvedValue([])

// The rules autopilot (lib/rules/autopilot.ts): no company has a rule on
// 'auto' unless a test says so. vi.clearAllMocks keeps the default.
const { mockAutoBookByRule, mockCompanyHasAutoRule } = vi.hoisted(() => ({
  mockAutoBookByRule: vi.fn(),
  mockCompanyHasAutoRule: vi.fn(),
}))
vi.mock('@/lib/rules/autopilot', () => ({
  ruleAutopilotEnabled: () => true,
  companyHasAutoRule: (...args: unknown[]) => mockCompanyHasAutoRule(...args),
  autoBookByRule: (...args: unknown[]) => mockAutoBookByRule(...args),
}))
mockCompanyHasAutoRule.mockResolvedValue(false)

// ---------------------------------------------------------------------------
// Queue-based Supabase mock
// ---------------------------------------------------------------------------

function createQueueMockSupabase() {
  const resultQueue: { data: unknown; error: unknown }[] = []
  // Captures .insert() payloads keyed by table, so tests can assert what was
  // written (e.g. cash_account_id stamping).
  const inserts: Record<string, unknown[]> = {}
  // Same for .update() payloads (e.g. supplier-invoice suggestion linking).
  const updates: Record<string, unknown[]> = {}

  /**
   * Push one or more results onto the queue.
   * Each awaited Supabase chain pops the next result in FIFO order.
   */
  const enqueue = (...results: { data?: unknown; error?: unknown }[]) => {
    for (const r of results) {
      resultQueue.push({ data: r.data ?? null, error: r.error ?? null })
    }
  }

  const buildChain = (table: string): unknown => {
    const handler: ProxyHandler<object> = {
      get(_target, prop) {
        if (prop === 'then') {
          // The legal form is resolved from `companies` (never defaulted) before
          // mapping rules run; it is not part of the per-test queue.
          const next =
            table === 'companies'
              ? { data: { entity_type: 'aktiebolag' }, error: null }
              : resultQueue.shift() ?? { data: null, error: null }
          return (resolve: (v: unknown) => void) => resolve(next)
        }
        if (prop === 'insert') {
          return (payload: unknown) => {
            ;(inserts[table] ??= []).push(payload)
            return buildChain(table)
          }
        }
        if (prop === 'update') {
          return (payload: unknown) => {
            ;(updates[table] ??= []).push(payload)
            return buildChain(table)
          }
        }
        return (..._args: unknown[]) => buildChain(table)
      },
    }
    return new Proxy({}, handler)
  }

  const supabase = {
    from: vi.fn().mockImplementation((table: string) => buildChain(table)),
    rpc: vi.fn().mockImplementation(() => buildChain('rpc')),
  }

  return { supabase, enqueue, inserts, updates }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const USER_ID = 'user-1'
const COMPANY_ID = 'company-1'

/** The company's cash_accounts rows as ingest reads them: the batch row first. */
const cashAccountRows = (
  id: string,
  ledgerAccount: string,
  iban: string | null = null,
  others: Array<{ id: string; ledger_account: string; iban: string | null; currency: string }> = [],
) => [{ id, ledger_account: ledgerAccount, iban, currency: 'SEK' }, ...others]

function makeRaw(overrides: Partial<RawTransaction> = {}): RawTransaction {
  return {
    date: '2024-06-15',
    description: 'Test transaction',
    amount: -250.0,
    currency: 'SEK',
    external_id: `ext-${Math.random().toString(36).slice(2, 8)}`,
    mcc_code: null,
    merchant_name: null,
    reference: null,
    bank_connection_id: null,
    import_source: 'test',
    ...overrides,
  }
}

function makeMappingResult(overrides: Record<string, unknown> = {}) {
  return {
    rule: null,
    debit_account: '5410',
    credit_account: '1930',
    risk_level: 'low',
    confidence: 0.9,
    requires_review: false,
    default_private: false,
    vat_lines: [],
    description: 'Office supplies',
    ...overrides,
  }
}

// ---------------------------------------------------------------------------
// Tests
//
// Queue order after batch dedup refactor:
// 1. Booked transaction map query (paginated via fetchAllRows: one queue entry
//    per page; a page under 1000 rows ends the loop, so the common one-entry
//    enqueue is unchanged)
// 1b. Unbooked bank-synced transaction map query (same pagination)
// 2. Supplier invoices fetch
// 3. Batch external_id dedup query (returns matching external_ids)
// 4. Per-transaction: insert, updates, etc.
// ---------------------------------------------------------------------------

describe('ingestTransactions', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockReadAutoBook.mockResolvedValue(false)
  })

  // -----------------------------------------------------------------------
  // 1. Successfully imports new transactions
  // -----------------------------------------------------------------------
  it('imports new transactions when no duplicate exists', async () => {
    const { supabase, enqueue } = createQueueMockSupabase()
    const raw = makeRaw({ amount: -100 })
    const inserted = makeTransaction({ id: 'tx-1', external_id: raw.external_id })

    // Booked transaction map query (no booked transactions)
    enqueue({ data: [], error: null })
    // Unbooked bank-synced transaction map query
    enqueue({ data: [], error: null })
    // Supplier invoices fetch (no unpaid invoices)
    enqueue({ data: [], error: null })
    // Batch external_id dedup query (no matches)
    enqueue({ data: [], error: null })
    // Insert returns the new transaction
    enqueue({ data: inserted, error: null })
    // evaluateMappingRules will be called but we want low confidence
    mockEvaluateMappingRules.mockResolvedValue(makeMappingResult({ confidence: 0.5 }))

    const result = await ingestTransactions(supabase as never, COMPANY_ID, USER_ID, [raw])

    expect(result.imported).toBe(1)
    expect(result.duplicates).toBe(0)
    expect(result.errors).toBe(0)
    expect(result.transaction_ids).toEqual(['tx-1'])
  })

  // -----------------------------------------------------------------------
  // 1c. Stamps cash_account_id from the settlement account
  // -----------------------------------------------------------------------
  it('stamps cash_account_id on the insert when settlementAccount resolves', async () => {
    const { supabase, enqueue, inserts } = createQueueMockSupabase()
    const raw = makeRaw({ amount: -100 })
    const inserted = makeTransaction({ id: 'tx-1', external_id: raw.external_id })

    enqueue({ data: [], error: null }) // booked map
    enqueue({ data: [], error: null }) // unbooked map
    enqueue({ data: [], error: null }) // supplier invoices
    enqueue({ data: [], error: null }) // external_id dedup
    enqueue({ data: cashAccountRows('ca-1931', '1931'), error: null }) // cash_accounts lookup
    enqueue({ data: inserted, error: null }) // insert
    mockEvaluateMappingRules.mockResolvedValue(makeMappingResult({ confidence: 0.5 }))

    const result = await ingestTransactions(supabase as never, COMPANY_ID, USER_ID, [raw], {
      settlementAccount: '1931',
    })

    expect(result.imported).toBe(1)
    expect(supabase.from).toHaveBeenCalledWith('cash_accounts')
    const txInserts = inserts['transactions'] ?? []
    expect(txInserts).toHaveLength(1)
    expect((txInserts[0] as { cash_account_id?: string | null }).cash_account_id).toBe('ca-1931')
  })

  // The Stripe balance can move to another number between the feed's read of
  // its account and this read: the number then names another account, or none.
  it('refuses the batch, storing nothing, when the settlement number no longer names the account read for it', async () => {
    for (const [rows, label] of [[cashAccountRows('ca-other', '1686'), 'another account'], [[], 'no account']] as const) {
      const { supabase, enqueue, inserts } = createQueueMockSupabase()
      const raw = makeRaw({ amount: 500 })

      enqueue({ data: [], error: null }) // booked map
      enqueue({ data: [], error: null }) // unbooked map
      enqueue({ data: [], error: null }) // supplier invoices
      enqueue({ data: [], error: null }) // external_id dedup
      enqueue({ data: rows, error: null }) // cash_accounts lookup

      await expect(
        ingestTransactions(supabase as never, COMPANY_ID, USER_ID, [raw], {
          settlementAccount: '1686',
          settlementCashAccountId: 'ca-stripe',
        }),
        label,
      ).rejects.toThrow('Ingest settlement account changed')
      expect(inserts['transactions'] ?? [], label).toEqual([])
    }
  })

  it('binds as before when the settlement number still names the account read for it', async () => {
    const { supabase, enqueue, inserts } = createQueueMockSupabase()
    const raw = makeRaw({ amount: 500 })
    const inserted = makeTransaction({ id: 'tx-1', external_id: raw.external_id })

    enqueue({ data: [], error: null }) // booked map
    enqueue({ data: [], error: null }) // unbooked map
    enqueue({ data: [], error: null }) // supplier invoices
    enqueue({ data: [], error: null }) // external_id dedup
    enqueue({ data: cashAccountRows('ca-stripe', '1943'), error: null }) // cash_accounts lookup
    enqueue({ data: inserted, error: null }) // insert
    mockEvaluateMappingRules.mockResolvedValue(makeMappingResult({ confidence: 0.5 }))

    const result = await ingestTransactions(supabase as never, COMPANY_ID, USER_ID, [raw], {
      settlementAccount: '1943',
      settlementCashAccountId: 'ca-stripe',
    })

    expect(result.imported).toBe(1)
    expect((inserts['transactions']?.[0] as { cash_account_id?: string | null }).cash_account_id).toBe('ca-stripe')
  })

  // desk crm#59: the v1 ingest endpoint binds by ledger without running
  // ensureManualCashAccount, so the re-enable lives at this chokepoint too.
  it("stores a sale's billing address country and card country as two columns", async () => {
    const { supabase, enqueue, inserts } = createQueueMockSupabase()
    const raw = makeRaw({ amount: 500, billing_country: 'SE', card_country: 'US' })
    const inserted = makeTransaction({ id: 'tx-1', external_id: raw.external_id })

    enqueue({ data: [], error: null }) // booked map
    enqueue({ data: [], error: null }) // unbooked map
    enqueue({ data: [], error: null }) // supplier invoices
    enqueue({ data: [], error: null }) // external_id dedup
    enqueue({ data: cashAccountRows('ca-1686', '1686'), error: null }) // cash_accounts lookup
    enqueue({ data: inserted, error: null }) // insert
    mockEvaluateMappingRules.mockResolvedValue(makeMappingResult({ confidence: 0.5 }))

    const result = await ingestTransactions(supabase as never, COMPANY_ID, USER_ID, [raw], { settlementAccount: '1686' })

    expect(result.imported).toBe(1)
    expect(inserts['transactions']?.[0]).toMatchObject({ billing_country: 'SE', card_country: 'US' })
  })

  it('marks a Stripe Managed Payments row, and names the column on no other row', async () => {
    for (const [marked, expected] of [[true, true], [undefined, undefined]] as const) {
      const { supabase, enqueue, inserts } = createQueueMockSupabase()
      const raw = makeRaw({ amount: 500, ...(marked ? { stripe_managed_payments: marked } : {}) })
      const inserted = makeTransaction({ id: 'tx-1', external_id: raw.external_id })

      enqueue({ data: [], error: null }) // booked map
      enqueue({ data: [], error: null }) // unbooked map
      enqueue({ data: [], error: null }) // supplier invoices
      enqueue({ data: [], error: null }) // external_id dedup
      enqueue({ data: cashAccountRows('ca-1686', '1686'), error: null }) // cash_accounts lookup
      enqueue({ data: inserted, error: null }) // insert
      mockEvaluateMappingRules.mockResolvedValue(makeMappingResult({ confidence: 0.5 }))

      const result = await ingestTransactions(supabase as never, COMPANY_ID, USER_ID, [raw], { settlementAccount: '1686' })

      expect(result.imported).toBe(1)
      const payload = inserts['transactions']?.[0] as Record<string, unknown>
      expect(payload.stripe_managed_payments).toBe(expected)
      // The column default (false) covers every other row.
      expect('stripe_managed_payments' in payload).toBe(expected === true)
    }
  })

  it('turns a disabled account no bank connection holds back on before binding rows to it', async () => {
    const { supabase, enqueue, inserts, updates } = createQueueMockSupabase()
    const raw = makeRaw({ amount: -100 })
    const inserted = makeTransaction({ id: 'tx-1', external_id: raw.external_id })

    enqueue({ data: [], error: null }) // booked map
    enqueue({ data: [], error: null }) // unbooked map
    enqueue({ data: [], error: null }) // supplier invoices
    enqueue({ data: [], error: null }) // external_id dedup
    enqueue({
      data: [{ id: 'ca-1930', ledger_account: '1930', iban: null, currency: 'SEK', enabled: false, bank_connection_id: null }],
      error: null,
    }) // cash_accounts lookup: the seeded 1930, turned off
    enqueue({ data: [{ id: 'ca-1930' }], error: null }) // re-enable matched the row
    enqueue({ data: inserted, error: null }) // insert
    mockEvaluateMappingRules.mockResolvedValue(makeMappingResult({ confidence: 0.5 }))

    const result = await ingestTransactions(supabase as never, COMPANY_ID, USER_ID, [raw], {
      settlementAccount: '1930',
    })

    expect(result.imported).toBe(1)
    expect(updates['cash_accounts']).toEqual([{ enabled: true }])
    expect((inserts['transactions']?.[0] as { cash_account_id?: string | null }).cash_account_id).toBe('ca-1930')
  })

  it('refuses to bind rows to a disabled invoice payee instead of turning it back on', async () => {
    const { supabase, enqueue, inserts, updates } = createQueueMockSupabase()
    const raw = makeRaw({ amount: -100 })

    enqueue({ data: [], error: null })
    enqueue({ data: [], error: null })
    enqueue({ data: [], error: null })
    enqueue({ data: [], error: null })
    enqueue({
      data: [{ id: 'ca-1930', ledger_account: '1930', iban: null, currency: 'SEK', enabled: false, bank_connection_id: null, invoice_payee: true }],
      error: null,
    })

    await expect(
      ingestTransactions(supabase as never, COMPANY_ID, USER_ID, [raw], { settlementAccount: '1930' }),
    ).rejects.toMatchObject({ code: 'CASH_ACCOUNT_DISABLED_PAYEE' })
    expect(updates['cash_accounts'] ?? []).toHaveLength(0)
    expect(inserts['transactions'] ?? []).toHaveLength(0)
  })

  it('does not touch a disabled account a bank connection holds', async () => {
    const { supabase, enqueue, updates } = createQueueMockSupabase()
    const raw = makeRaw({ amount: -100 })

    enqueue({ data: [], error: null })
    enqueue({ data: [], error: null })
    enqueue({ data: [], error: null })
    enqueue({ data: [], error: null })
    enqueue({
      data: [{ id: 'ca-1930', ledger_account: '1930', iban: null, currency: 'SEK', enabled: false, bank_connection_id: 'conn-1' }],
      error: null,
    })
    enqueue({ data: [{ id: 'conn-1', status: 'active' }], error: null })
    enqueue({ data: makeTransaction({ id: 'tx-1', external_id: raw.external_id }), error: null }) // insert
    mockEvaluateMappingRules.mockResolvedValue(makeMappingResult({ confidence: 0.5 }))

    await ingestTransactions(supabase as never, COMPANY_ID, USER_ID, [raw], { settlementAccount: '1930' })

    expect(updates['cash_accounts'] ?? []).toHaveLength(0)
  })

  it('inserts cash_account_id null when no settlementAccount is given and no default account answers', async () => {
    const { supabase, enqueue, inserts } = createQueueMockSupabase()
    const raw = makeRaw({ amount: -100 })
    const inserted = makeTransaction({ id: 'tx-1', external_id: raw.external_id })

    enqueue({ data: [], error: null }) // booked map
    enqueue({ data: [], error: null }) // unbooked map
    enqueue({ data: [], error: null }) // supplier invoices
    enqueue({ data: [], error: null }) // external_id dedup
    // No batch cash_accounts lookup: settlementAccount omitted.
    enqueue({ data: inserted, error: null }) // insert
    mockEvaluateMappingRules.mockResolvedValue(makeMappingResult({ confidence: 0.5 }))

    const result = await ingestTransactions(supabase as never, COMPANY_ID, USER_ID, [raw])

    expect(result.imported).toBe(1)
    expect(supabase.from).not.toHaveBeenCalledWith('cash_accounts')
    expect(mockResolveDefaultCashAccountId).toHaveBeenCalledWith(supabase, COMPANY_ID, 'SEK', null)
    const txInserts = inserts['transactions'] ?? []
    expect((txInserts[0] as { cash_account_id?: string | null }).cash_account_id).toBeNull()
  })

  // crm#1171: the v1 ingest and bank-file endpoints called without a
  // settlement account stored every row unbound; they now take the default
  // account in the row's currency, the rule the manual form and MCP use.
  it('binds each row to the default account of its currency when no settlementAccount is given, read once per currency', async () => {
    const { supabase, enqueue, inserts } = createQueueMockSupabase()
    const sek1 = makeRaw({ amount: -100, description: 'Avgift' })
    const sek2 = makeRaw({ amount: -200, description: 'Hyra' })
    const eur = makeRaw({ amount: -30, currency: 'eur', description: 'Domain' })
    mockResolveDefaultCashAccountId.mockImplementation(async (_s: unknown, _c: unknown, currency: string) =>
      currency === 'SEK' ? 'ca-1930' : 'ca-1932',
    )
    mockFetchExchangeRate.mockResolvedValue({ rate: 11.5, date: '2024-06-15' })

    enqueue({ data: [], error: null }) // booked map
    enqueue({ data: [], error: null }) // unbooked map
    enqueue({ data: [], error: null }) // supplier invoices
    enqueue({ data: [], error: null }) // external_id dedup
    enqueue({ data: makeTransaction({ id: 'tx-1', amount: -100 }), error: null })
    enqueue({ data: makeTransaction({ id: 'tx-2', amount: -200 }), error: null })
    enqueue({ data: makeTransaction({ id: 'tx-3', amount: -30, currency: 'EUR' }), error: null })
    mockEvaluateMappingRules.mockResolvedValue(makeMappingResult({ confidence: 0.5 }))

    const result = await ingestTransactions(supabase as never, COMPANY_ID, USER_ID, [sek1, sek2, eur])

    expect(result.imported).toBe(3)
    const bound = (inserts['transactions'] ?? []).map((row) => (row as { cash_account_id: string | null }).cash_account_id)
    expect(bound).toEqual(['ca-1930', 'ca-1930', 'ca-1932'])
    expect(mockResolveDefaultCashAccountId.mock.calls.map((call) => call[2])).toEqual(['SEK', 'EUR'])
    mockResolveDefaultCashAccountId.mockResolvedValue(null)
  })

  it('never takes the default account when a settlementAccount is named, even one that resolves to no row', async () => {
    const { supabase, enqueue, inserts } = createQueueMockSupabase()
    const raw = makeRaw({ amount: -100 })
    mockResolveDefaultCashAccountId.mockResolvedValue('ca-primary')

    enqueue({ data: [], error: null }) // booked map
    enqueue({ data: [], error: null }) // unbooked map
    enqueue({ data: [], error: null }) // supplier invoices
    enqueue({ data: [], error: null }) // external_id dedup
    enqueue({ data: cashAccountRows('ca-1930', '1930'), error: null }) // batch account: no 1580 row
    enqueue({ data: makeTransaction({ id: 'tx-1', external_id: raw.external_id }), error: null }) // insert
    mockEvaluateMappingRules.mockResolvedValue(makeMappingResult({ confidence: 0.5 }))

    await ingestTransactions(supabase as never, COMPANY_ID, USER_ID, [raw], { settlementAccount: '1580' })

    expect(mockResolveDefaultCashAccountId).not.toHaveBeenCalled()
    expect((inserts['transactions']?.[0] as { cash_account_id?: string | null }).cash_account_id).toBeNull()
    mockResolveDefaultCashAccountId.mockResolvedValue(null)
  })

  // -----------------------------------------------------------------------
  // 1c2. Stamps bank_file_import_id from the batch option
  // -----------------------------------------------------------------------
  it('books the invoice of the bank payment whose end-to-end id the debit carries, case-insensitively, before any heuristic', async () => {
    const { supabase, enqueue, updates } = createQueueMockSupabase()
    const raw = makeRaw({ amount: -1000, end_to_end_id: 'acc0f3a', import_source: 'open_payments' })
    const openOrder = paymentOrder('po-1', {
      status: 'accepted', provider_payment_id: 'pay-1', amount: 1000, end_to_end_id: 'ACC0F3A', supplier_invoice_id: 'si-1',
    })
    mockLoadOpenPaymentOrders.mockResolvedValueOnce([openOrder])
    mockSettleOrderWithDebit.mockResolvedValueOnce({ ok: true, journalEntryId: 'je-1', orderLinked: true, linkedBy: 'trigger' })
    enqueue({ data: [] }, { data: [] }) // booked map, unbooked map
    enqueue({ data: [] }) // supplier invoices
    enqueue({ data: [] }) // external_id dedup
    enqueue({ data: makeTransaction({ id: 'tx-1', amount: -1000 }) }) // insert

    const result = await ingestTransactions(supabase as never, COMPANY_ID, USER_ID, [raw])

    expect(mockLoadOpenPaymentOrders).toHaveBeenCalledWith(supabase, COMPANY_ID)
    expect(mockSettleOrderWithDebit).toHaveBeenCalledTimes(1)
    expect(mockSettleOrderWithDebit.mock.calls[0][1]).toMatchObject({
      order: { id: 'po-1' }, transaction: { id: 'tx-1' }, confidence: 0.99, basis: 'end_to_end_id',
    })
    expect(result.auto_matched_invoices).toBe(1)
    // Booked, not suggested: no hint, no heuristic, no auto-categorisation.
    expect(updates['transactions']).toBeUndefined()
    expect(mockEvaluateMappingRules).not.toHaveBeenCalled()
    expect(mockCreateTransactionJournalEntry).not.toHaveBeenCalled()
  })

  it('books the Swedbank debit of an executed order, which carries no end-to-end id, by amount, account, date and the zero-padded bankgiro', async () => {
    const { supabase, enqueue, updates } = createQueueMockSupabase()
    const raw = makeRaw({
      date: '2026-10-13', amount: -10, description: 'EXEMPEL SYSTEMS BG 0000055778815',
      reference: 'Bg-bet. via internet', value_date: '2026-10-13', import_source: 'open_payments',
    })
    mockLoadOpenPaymentOrders.mockResolvedValueOnce([arcimOrder()])
    mockSettleOrderWithDebit.mockResolvedValueOnce({ ok: true, journalEntryId: 'je-1', orderLinked: true, linkedBy: 'trigger' })
    enqueue({ data: [] }, { data: [] }) // booked map, unbooked map
    enqueue({ data: [{ id: ARCIM.invoiceId, status: 'approved', total: 10, remaining_amount: 10, supplier: { name: 'Exempel Systems AB' } }] }) // supplier invoices
    enqueue({ data: [] }) // external_id dedup
    enqueue({ data: arcimDebit({ potential_supplier_invoice_id: null }) }) // insert

    const result = await ingestTransactions(supabase as never, COMPANY_ID, USER_ID, [raw])

    expect(mockSettleOrderWithDebit).toHaveBeenCalledTimes(1)
    expect(mockSettleOrderWithDebit.mock.calls[0][1]).toMatchObject({
      order: { id: ARCIM.orderId }, transaction: { id: ARCIM.transactionId }, confidence: 0.98, basis: 'payee',
    })
    expect(result.auto_matched_invoices).toBe(1)
    expect(updates['transactions']).toBeUndefined()
    expect(mockEvaluateMappingRules).not.toHaveBeenCalled()
  })

  it("keeps the suggestion when the order's debit cannot be booked (a locked period), as before", async () => {
    const { supabase, enqueue, updates, inserts } = createQueueMockSupabase()
    const raw = makeRaw({
      date: '2026-10-13', amount: -10, description: 'EXEMPEL SYSTEMS BG 0000055778815',
      reference: 'Bg-bet. via internet', import_source: 'open_payments',
    })
    mockLoadOpenPaymentOrders.mockResolvedValueOnce([arcimOrder()])
    mockSettleOrderWithDebit.mockResolvedValueOnce({ ok: false, reason: 'booking_failed', code: 'TARGET_PERIOD_LOCKED' })
    enqueue({ data: [] }, { data: [] }) // booked map, unbooked map
    enqueue({ data: [] }) // supplier invoices
    enqueue({ data: [] }) // external_id dedup
    enqueue({ data: arcimDebit({ potential_supplier_invoice_id: null }) }) // insert
    enqueue({ data: null }, { data: null }) // suggestion update, match log

    const result = await ingestTransactions(supabase as never, COMPANY_ID, USER_ID, [raw])

    expect(updates['transactions']).toEqual([{ potential_supplier_invoice_id: ARCIM.invoiceId }])
    expect(inserts['payment_match_log']).toEqual([
      expect.objectContaining({
        action: 'auto_suggested',
        supplier_invoice_id: ARCIM.invoiceId,
        match_method: 'payment_order',
        match_confidence: 0.98,
        new_state: { payment_order_id: ARCIM.orderId, matched_by: 'payee', auto_settle_refused: 'booking_failed', code: 'TARGET_PERIOD_LOCKED' },
      }),
    ])
    expect(result.auto_matched_invoices).toBe(1)
    // A suggestion only: nothing is booked.
    expect(mockEvaluateMappingRules).not.toHaveBeenCalled()
    expect(mockCreateTransactionJournalEntry).not.toHaveBeenCalled()
  })

  it('suggests nothing when only the amount fits the order and the bank names another payment on the row', async () => {
    const { supabase, enqueue, updates, inserts } = createQueueMockSupabase()
    const raw = makeRaw({
      date: '2026-10-13', amount: -10, description: 'EXEMPEL SYSTEMS BG 0000055778815',
      reference: 'Bg-bet. via internet', import_source: 'open_payments',
    })
    mockLoadOpenPaymentOrders.mockResolvedValueOnce([arcimOrder()])
    mockSettleOrderWithDebit.mockResolvedValueOnce({ ok: false, reason: 'booking_failed', code: 'BANK_ROW_NAMES_OTHER_PAYMENT' })
    enqueue({ data: [] }, { data: [] }) // booked map, unbooked map
    enqueue({ data: [] }) // supplier invoices
    enqueue({ data: [] }) // external_id dedup
    enqueue({ data: arcimDebit({ potential_supplier_invoice_id: null }) }) // insert

    const result = await ingestTransactions(supabase as never, COMPANY_ID, USER_ID, [raw])

    expect(mockSettleOrderWithDebit).toHaveBeenCalledTimes(1)
    expect((updates['transactions'] ?? []).filter((update) => 'potential_supplier_invoice_id' in (update as object))).toEqual([])
    expect(inserts['payment_match_log']).toBeUndefined()
    expect(result.auto_matched_invoices).toBe(0)
  })

  it('reads the open orders once per batch, never for a raw insert, and runs the heuristics for a debit no order explains', async () => {
    const { supabase, enqueue } = createQueueMockSupabase()
    mockLoadOpenPaymentOrders.mockResolvedValueOnce([arcimOrder()])
    enqueue({ data: [] }, { data: [] }, { data: [] }, { data: [] })
    enqueue({ data: makeTransaction({ id: 'tx-1', amount: -50 }) }, { data: makeTransaction({ id: 'tx-2', amount: -60 }) })
    mockEvaluateMappingRules.mockResolvedValue(makeMappingResult({ confidence: 0.5 }))

    await ingestTransactions(supabase as never, COMPANY_ID, USER_ID, [makeRaw({ amount: -50 }), makeRaw({ amount: -60 })])

    expect(mockLoadOpenPaymentOrders).toHaveBeenCalledTimes(1)
    expect(mockSettleOrderWithDebit).not.toHaveBeenCalled()
    expect(mockEvaluateMappingRules).toHaveBeenCalledTimes(2)

    mockLoadOpenPaymentOrders.mockClear()
    const raw = createQueueMockSupabase()
    raw.enqueue({ data: [] }, { data: [] }, { data: [] }, { data: makeTransaction({ id: 'tx-3', amount: -50 }) })
    await ingestTransactions(raw.supabase as never, COMPANY_ID, USER_ID, [makeRaw({ amount: -50 })], { rawInsertOnly: true })
    expect(mockLoadOpenPaymentOrders).not.toHaveBeenCalled()
  })

  it('stamps bank_file_import_id on the insert when bankFileImportId is given', async () => {
    const { supabase, enqueue, inserts } = createQueueMockSupabase()
    const raw = makeRaw({ amount: -100 })
    const inserted = makeTransaction({ id: 'tx-1', external_id: raw.external_id })

    enqueue({ data: [], error: null }) // booked map
    enqueue({ data: [], error: null }) // unbooked map
    enqueue({ data: [], error: null }) // supplier invoices
    enqueue({ data: [], error: null }) // external_id dedup
    enqueue({ data: inserted, error: null }) // insert
    mockEvaluateMappingRules.mockResolvedValue(makeMappingResult({ confidence: 0.5 }))

    const result = await ingestTransactions(supabase as never, COMPANY_ID, USER_ID, [raw], {
      bankFileImportId: 'import-1',
    })

    expect(result.imported).toBe(1)
    const txInserts = inserts['transactions'] ?? []
    expect(txInserts).toHaveLength(1)
    expect(
      (txInserts[0] as { bank_file_import_id?: string | null }).bank_file_import_id,
    ).toBe('import-1')
  })

  it('inserts bank_file_import_id null when no batch id is given (PSD2/MCP paths)', async () => {
    const { supabase, enqueue, inserts } = createQueueMockSupabase()
    const raw = makeRaw({ amount: -100 })
    const inserted = makeTransaction({ id: 'tx-1', external_id: raw.external_id })

    enqueue({ data: [], error: null }) // booked map
    enqueue({ data: [], error: null }) // unbooked map
    enqueue({ data: [], error: null }) // supplier invoices
    enqueue({ data: [], error: null }) // external_id dedup
    enqueue({ data: inserted, error: null }) // insert
    mockEvaluateMappingRules.mockResolvedValue(makeMappingResult({ confidence: 0.5 }))

    const result = await ingestTransactions(supabase as never, COMPANY_ID, USER_ID, [raw])

    expect(result.imported).toBe(1)
    const txInserts = inserts['transactions'] ?? []
    expect(
      (txInserts[0] as { bank_file_import_id?: string | null }).bank_file_import_id,
    ).toBeNull()
  })

  // -----------------------------------------------------------------------
  // 1d. Transaction-method classification at the insert boundary
  // -----------------------------------------------------------------------
  it('classifies transaction_method, strips the channel phrase from the title, and persists the raw codes', async () => {
    const { supabase, enqueue, inserts } = createQueueMockSupabase()
    const raw = makeRaw({
      description: 'Vercel Jul Överföring via internet',
      bank_transaction_code: 'PMNT/ICDT',
      proprietary_bank_transaction_code: 'Överföring',
    })
    const inserted = makeTransaction({ id: 'tx-1', external_id: raw.external_id })

    enqueue({ data: [], error: null }) // booked map
    enqueue({ data: [], error: null }) // unbooked map
    enqueue({ data: [], error: null }) // supplier invoices
    enqueue({ data: [], error: null }) // external_id dedup
    enqueue({ data: inserted, error: null }) // insert
    mockEvaluateMappingRules.mockResolvedValue(makeMappingResult({ confidence: 0.5 }))

    const result = await ingestTransactions(supabase as never, COMPANY_ID, USER_ID, [raw])

    expect(result.imported).toBe(1)
    const payload = (inserts['transactions'] ?? [])[0] as Record<string, unknown>
    // Working title is the clean prefix; the immutable original keeps the
    // full bank string (dedup-bridge + restore-original source).
    expect(payload.description).toBe('Vercel Jul')
    expect(payload.original_description).toBe('Vercel Jul Överföring via internet')
    // The phrase beats the generic ISO family (ICDT = credit transfer).
    expect(payload.transaction_method).toBe('transfer')
    expect(payload.bank_transaction_code).toBe('PMNT/ICDT')
    expect(payload.proprietary_bank_transaction_code).toBe('Överföring')
  })

  it('treats a bank_connection_id row as a feed even without import_source', async () => {
    // The oldest PSD2 rows predate the import_source column; a live bank
    // connection is the unambiguous feed marker (isImportedTransaction).
    const { supabase, enqueue, inserts } = createQueueMockSupabase()
    const raw = makeRaw({
      description: 'Vercel Jul Överföring via internet',
      import_source: undefined,
      bank_connection_id: 'bc-1',
    })
    const inserted = makeTransaction({ id: 'tx-1', external_id: raw.external_id })

    enqueue({ data: [], error: null }) // booked map
    enqueue({ data: [], error: null }) // unbooked map
    enqueue({ data: [], error: null }) // supplier invoices
    enqueue({ data: [], error: null }) // external_id dedup
    enqueue({ data: inserted, error: null }) // insert
    mockEvaluateMappingRules.mockResolvedValue(makeMappingResult({ confidence: 0.5 }))

    await ingestTransactions(supabase as never, COMPANY_ID, USER_ID, [raw])

    const feedPayload = (inserts['transactions'] ?? [])[0] as Record<string, unknown>
    expect(feedPayload.transaction_method).toBe('transfer')
    expect(feedPayload.description).toBe('Vercel Jul')
    expect(feedPayload.original_description).toBe('Vercel Jul Överföring via internet')
  })

  it('never classifies or strips user-created sources (manual/mcp)', async () => {
    const { supabase, enqueue, inserts } = createQueueMockSupabase()
    // A user-authored title that WOULD classify+strip if it came from a feed.
    const raw = makeRaw({ description: 'Egen insättning', import_source: 'manual' })
    const inserted = makeTransaction({ id: 'tx-1', external_id: raw.external_id })

    enqueue({ data: [], error: null }) // booked map
    enqueue({ data: [], error: null }) // unbooked map
    enqueue({ data: [], error: null }) // supplier invoices
    enqueue({ data: [], error: null }) // external_id dedup
    enqueue({ data: inserted, error: null }) // insert
    mockEvaluateMappingRules.mockResolvedValue(makeMappingResult({ confidence: 0.5 }))

    await ingestTransactions(supabase as never, COMPANY_ID, USER_ID, [raw])

    const payload = (inserts['transactions'] ?? [])[0] as Record<string, unknown>
    expect(payload.description).toBe('Egen insättning')
    expect(payload.original_description).toBe('Egen insättning')
    expect(payload.transaction_method).toBeNull()
  })

  it('leaves the title untouched and method null when nothing classifies', async () => {
    const { supabase, enqueue, inserts } = createQueueMockSupabase()
    const raw = makeRaw({ description: 'Test transaction' })
    const inserted = makeTransaction({ id: 'tx-1', external_id: raw.external_id })

    enqueue({ data: [], error: null }) // booked map
    enqueue({ data: [], error: null }) // unbooked map
    enqueue({ data: [], error: null }) // supplier invoices
    enqueue({ data: [], error: null }) // external_id dedup
    enqueue({ data: inserted, error: null }) // insert
    mockEvaluateMappingRules.mockResolvedValue(makeMappingResult({ confidence: 0.5 }))

    await ingestTransactions(supabase as never, COMPANY_ID, USER_ID, [raw])

    const payload = (inserts['transactions'] ?? [])[0] as Record<string, unknown>
    expect(payload.description).toBe('Test transaction')
    expect(payload.original_description).toBe('Test transaction')
    expect(payload.transaction_method).toBeNull()
    expect(payload.bank_transaction_code).toBeNull()
    expect(payload.proprietary_bank_transaction_code).toBeNull()
  })

  // -----------------------------------------------------------------------
  // 2. Detects duplicates
  // -----------------------------------------------------------------------
  it('detects duplicates via external_id', async () => {
    const { supabase, enqueue } = createQueueMockSupabase()
    const raw = makeRaw()

    // Booked transaction map query
    enqueue({ data: [], error: null })
    // Unbooked bank-synced transaction map query
    enqueue({ data: [], error: null })
    // Supplier invoices fetch
    enqueue({ data: [], error: null })
    // Batch external_id dedup query: returns matching external_id
    enqueue({ data: [{ external_id: raw.external_id }], error: null })

    const result = await ingestTransactions(supabase as never, COMPANY_ID, USER_ID, [raw])

    expect(result.duplicates).toBe(1)
    expect(result.imported).toBe(0)
    expect(result.transaction_ids).toEqual([])
  })

  // -----------------------------------------------------------------------
  // 2b. CSV row dedupes against uncategorized enable_banking row when
  //     date+amount+description prefix match (Lunar CSV vs Lunar PSD2 case).
  // -----------------------------------------------------------------------
  it('dedupes CSV row against unbooked enable_banking row with matching description', async () => {
    const { supabase, enqueue } = createQueueMockSupabase()
    const raw = makeRaw({
      date: '2024-06-15',
      amount: -250.0,
      description: 'ICA Maxi Solna',
      external_id: 'lunar_csvhash123',
      import_source: 'csv_lunar',
    })

    // Booked transaction map query: none
    enqueue({ data: [], error: null })
    // Unbooked bank-synced transaction map query: one PSD2 row with matching content
    enqueue({
      data: [{ date: '2024-06-15', amount: -250.0, description: 'ICA Maxi Solna' }],
      error: null,
    })
    // Supplier invoices fetch
    enqueue({ data: [], error: null })
    // Batch external_id dedup query: external_id differs, so no match
    enqueue({ data: [], error: null })
    // No insert expected: row should be deduplicated at content layer

    const result = await ingestTransactions(supabase as never, COMPANY_ID, USER_ID, [raw])

    expect(result.duplicates).toBe(1)
    expect(result.imported).toBe(0)
    expect(result.transaction_ids).toEqual([])
  })

  // -----------------------------------------------------------------------
  // 2b-page. Pagination regression: buildExistingTransactionMaps paginates
  //     via fetchAllRows, so a stored twin BEYOND the 1000-row PostgREST page
  //     still lands in the dedup map. The old un-paginated select silently
  //     truncated at 1000 rows, and a re-import over a wide date range in an
  //     active company inserted everything past the cap as duplicates.
  // -----------------------------------------------------------------------
  it('dedupes against a stored twin served on the second page (>1000 stored rows)', async () => {
    const { supabase, enqueue } = createQueueMockSupabase()
    const raw = makeRaw({
      date: '2024-06-15',
      amount: -250.0,
      description: 'ICA Maxi Solna',
      external_id: 'lunar_csvhash_page2',
      import_source: 'csv_lunar',
    })

    // Booked map page 1: exactly 1000 filler rows in OTHER (date, öre)
    // buckets. A full page forces fetchAllRows to request page 2.
    const filler = Array.from({ length: 1000 }, (_, i) => ({
      date: '2024-06-01',
      amount: -(i + 1),
      original_description: `Filler ${i}`,
      description: `Filler ${i}`,
      import_source: 'csv_lunar',
    }))
    enqueue({ data: filler, error: null })
    // Booked map page 2: the twin the old un-paginated query dropped.
    enqueue({
      data: [{ date: '2024-06-15', amount: -250.0, original_description: 'ICA Maxi Solna', description: 'ICA Maxi Solna', import_source: 'csv_lunar' }],
      error: null,
    })
    // Unbooked map
    enqueue({ data: [], error: null })
    // Supplier invoices fetch
    enqueue({ data: [], error: null })
    // Batch external_id dedup query: no match
    enqueue({ data: [], error: null })
    // No insert expected: deduped by the text bridge against the page-2 twin.

    const result = await ingestTransactions(supabase as never, COMPANY_ID, USER_ID, [raw])

    expect(result.duplicates).toBe(1)
    expect(result.imported).toBe(0)
  })

  // -----------------------------------------------------------------------
  // 2b-edit. Edit-safety regression: a user-edited stored title must NOT
  //     reopen the duplicate-import window. The content bridge keys off the
  //     immutable original_description, so a re-import whose bank text still
  //     matches the original is deduped even though the stored (editable)
  //     description was changed.
  // -----------------------------------------------------------------------
  it('dedupes against the original bank description even after the stored title was edited', async () => {
    const { supabase, enqueue } = createQueueMockSupabase()
    const raw = makeRaw({
      date: '2024-06-15',
      amount: -250.0,
      description: 'ICA Maxi Solna', // original bank text, re-imported via CSV
      external_id: 'lunar_csvhash999', // different external_id → primary dedup misses
      import_source: 'csv_lunar',
    })

    // Booked transaction map query: none
    enqueue({ data: [], error: null })
    // Unbooked bank-synced row whose TITLE was edited by the user, but whose
    // original_description still holds the bank's verbatim text.
    enqueue({
      data: [
        {
          date: '2024-06-15',
          amount: -250.0,
          original_description: 'ICA Maxi Solna',
          description: 'Mataffär (egen rubrik)',
        },
      ],
      error: null,
    })
    // Supplier invoices fetch
    enqueue({ data: [], error: null })
    // Batch external_id dedup query: external_id differs, so no match
    enqueue({ data: [], error: null })

    const result = await ingestTransactions(supabase as never, COMPANY_ID, USER_ID, [raw])

    expect(result.duplicates).toBe(1)
    expect(result.imported).toBe(0)
  })

  // -----------------------------------------------------------------------
  // 2b-unknown. Legacy 'Unknown'/empty rows must still dedup: the stored-side
  //     content key is normalized the same way as the incoming side, so an
  //     existing row whose original_description is the legacy 'Unknown'
  //     sentinel matches an incoming 'Unknown' re-import (both → 'Okänd
  //     transaktion'). Without symmetric normalization this row would
  //     re-import as a duplicate.
  // -----------------------------------------------------------------------
  it('dedupes legacy "Unknown" rows by normalizing both the stored and incoming keys', async () => {
    const { supabase, enqueue } = createQueueMockSupabase()
    const raw = makeRaw({
      date: '2024-06-15',
      amount: -250.0,
      description: 'Unknown', // legacy English sentinel re-imported via CSV
      external_id: 'lunar_csvhashU',
      import_source: 'csv_lunar',
    })

    // Booked transaction map query: none
    enqueue({ data: [], error: null })
    // Unbooked bank-synced row whose original_description is the legacy sentinel.
    enqueue({
      data: [{ date: '2024-06-15', amount: -250.0, original_description: 'Unknown', description: 'Unknown' }],
      error: null,
    })
    // Supplier invoices fetch
    enqueue({ data: [], error: null })
    // Batch external_id dedup query: external_id differs, so no match
    enqueue({ data: [], error: null })

    const result = await ingestTransactions(supabase as never, COMPANY_ID, USER_ID, [raw])

    expect(result.duplicates).toBe(1)
    expect(result.imported).toBe(0)
  })

  // -----------------------------------------------------------------------
  // 2c. No false positive within ONE channel: same date+amount but a different
  //     description does NOT dedupe when the stored row is from the SAME feed
  //     (a re-import that legitimately holds two distinct same-(date,amount)
  //     transactions). Only a cross-channel mirror (2c-bis) drops the
  //     description requirement.
  // -----------------------------------------------------------------------
  it('does not dedupe a same-channel row when the description differs', async () => {
    const { supabase, enqueue } = createQueueMockSupabase()
    const raw = makeRaw({
      date: '2024-06-15',
      amount: -250.0,
      description: 'Coop Stockholm',
      external_id: 'csv_lunar_456',
      import_source: 'csv_lunar',
    })
    const inserted = makeTransaction({
      id: 'tx-no-collision',
      external_id: raw.external_id,
      amount: -250.0,
    })

    // Booked transaction map query: none
    enqueue({ data: [], error: null })
    // Unbooked row from the SAME feed (csv_lunar), same date/amount, DIFFERENT
    // description → not a cross-channel mirror → must NOT dedupe.
    enqueue({
      data: [{ date: '2024-06-15', amount: -250.0, original_description: 'ICA Maxi Solna', description: 'ICA Maxi Solna', import_source: 'csv_lunar' }],
      error: null,
    })
    // Supplier invoices fetch
    enqueue({ data: [], error: null })
    // Batch external_id dedup query: no match
    enqueue({ data: [], error: null })
    // Insert succeeds: the new row is not a duplicate
    enqueue({ data: inserted, error: null })

    mockEvaluateMappingRules.mockResolvedValue(makeMappingResult({ confidence: 0.5 }))

    const result = await ingestTransactions(supabase as never, COMPANY_ID, USER_ID, [raw])

    expect(result.imported).toBe(1)
    expect(result.duplicates).toBe(0)
    expect(result.transaction_ids).toEqual(['tx-no-collision'])
  })

  // -----------------------------------------------------------------------
  // 2c-bis. Cross-channel mirror: the SAME bank account imported via two feeds
  //     (Nordea CSV payee text vs PSD2 OCR/message): same date+amount, one row
  //     per channel, descriptions that do NOT bridge: IS deduped on
  //     (date, öre). The real-world trigger: a CSV import landing on top of
  //     existing Enable Banking rows whose descriptions share no text.
  // -----------------------------------------------------------------------
  it('dedupes a cross-channel mirror (CSV vs PSD2) even when descriptions do not bridge', async () => {
    const { supabase, enqueue } = createQueueMockSupabase()
    const raw = makeRaw({
      date: '2025-10-23',
      amount: -941,
      description: 'Fortnox Finans AB', // Nordea CSV payee
      external_id: 'nordea_business_abc123',
      import_source: 'csv_nordea_business',
    })

    // Booked transaction map query: none
    enqueue({ data: [], error: null })
    // Stored unbooked PSD2 row: same date+amount, DIFFERENT text (the OCR), from
    // a DIFFERENT feed (enable_banking).
    enqueue({
      data: [{ date: '2025-10-23', amount: -941, original_description: '506401841738056', description: '506401841738056', import_source: 'enable_banking' }],
      error: null,
    })
    // Supplier invoices fetch
    enqueue({ data: [], error: null })
    // Batch external_id dedup query: different namespace, no match
    enqueue({ data: [], error: null })
    // No insert: deduped by the cross-channel mirror.

    const result = await ingestTransactions(supabase as never, COMPANY_ID, USER_ID, [raw])

    expect(result.duplicates).toBe(1)
    expect(result.imported).toBe(0)
  })

  // -----------------------------------------------------------------------
  // 2c-ter. Cross-channel but NOT a mirror (counts differ) → ambiguous, so the
  //     description requirement stands and nothing is dropped. Two incoming CSV
  //     rows + one stored PSD2 row with no bridging text → both incoming kept.
  //     Guards the rare case where the two feeds disagree on how many
  //     transactions a (date, öre) bucket holds: prefer a visible (deletable)
  //     duplicate over silently collapsing a genuinely-new row.
  // -----------------------------------------------------------------------
  it('does not text-independently dedupe an asymmetric cross-channel bucket', async () => {
    const { supabase, enqueue } = createQueueMockSupabase()
    const rows = [
      makeRaw({ date: '2025-10-23', amount: -500, description: 'Betalning A', external_id: 'nordea_business_a', import_source: 'csv_nordea_business' }),
      makeRaw({ date: '2025-10-23', amount: -500, description: 'Betalning B', external_id: 'nordea_business_b', import_source: 'csv_nordea_business' }),
    ]

    // Booked transaction map query: none
    enqueue({ data: [], error: null })
    // Only ONE stored PSD2 row (different text) → incoming 2 vs cross 1 = asymmetric.
    enqueue({
      data: [{ date: '2025-10-23', amount: -500, original_description: 'A107 RAMBER', description: 'A107 RAMBER', import_source: 'enable_banking' }],
      error: null,
    })
    // Supplier invoices fetch
    enqueue({ data: [], error: null })
    // Batch external_id dedup query: no match
    enqueue({ data: [], error: null })
    enqueue({ data: makeTransaction({ id: 'tx-a', amount: -500 }), error: null })
    enqueue({ data: makeTransaction({ id: 'tx-b', amount: -500 }), error: null })

    mockEvaluateMappingRules.mockResolvedValue(makeMappingResult({ confidence: 0.5 }))

    const result = await ingestTransactions(supabase as never, COMPANY_ID, USER_ID, rows)

    expect(result.imported).toBe(2)
    expect(result.duplicates).toBe(0)
  })

  // -----------------------------------------------------------------------
  // 2c-quater. The cross-channel mirror is still subject to the account guard:
  //     a mirror match on a DIFFERENT known cash account is rejected, so a
  //     multi-account company never collapses a transaction across accounts.
  // -----------------------------------------------------------------------
  it('respects the cash-account guard on the cross-channel mirror path', async () => {
    const { supabase, enqueue } = createQueueMockSupabase()
    const raw = makeRaw({
      date: '2025-10-23',
      amount: -941,
      description: 'Fortnox Finans AB',
      external_id: 'nordea_business_xyz',
      import_source: 'csv_nordea_business',
    })
    const inserted = makeTransaction({ id: 'tx-acctB', amount: -941 })

    // Booked transaction map query: none
    enqueue({ data: [], error: null })
    // Stored cross-feed twin, but it settled on a DIFFERENT account (A).
    enqueue({
      data: [{ date: '2025-10-23', amount: -941, original_description: '506401841738056', description: '506401841738056', import_source: 'enable_banking', cash_account_id: 'acct-A' }],
      error: null,
    })
    // Supplier invoices fetch
    enqueue({ data: [], error: null })
    // Batch external_id dedup query: no match
    enqueue({ data: [], error: null })
    // cash_accounts lookup → batch settled on account B
    enqueue({ data: cashAccountRows('acct-B', '1931'), error: null })
    // Insert: different account, not a duplicate
    enqueue({ data: inserted, error: null })

    mockEvaluateMappingRules.mockResolvedValue(makeMappingResult({ confidence: 0.5 }))

    const result = await ingestTransactions(supabase as never, COMPANY_ID, USER_ID, [raw], {
      settlementAccount: '1931',
    })

    expect(result.imported).toBe(1)
    expect(result.duplicates).toBe(0)
  })

  // -----------------------------------------------------------------------
  // 2c-currency. The content bucket keys on (date, öre) with NO currency, so a
  //     250,00 EUR row and a 250,00 SEK row on the same date share a bucket.
  //     Every match path (text bridge, cross-channel mirror, hand mirror) must
  //     refuse to consume across currencies: the swallowed row is a real
  //     affärshändelse that would never be bokförd, and only the aggregate
  //     duplicate count would hint that anything vanished.
  // -----------------------------------------------------------------------
  it('does not text-bridge-dedupe across currencies (250 EUR vs stored 250 SEK, identical titles)', async () => {
    const { supabase, enqueue } = createQueueMockSupabase()
    // Same feed on both sides, so the cross-channel mirror cannot fire: this
    // isolates the description-bridge path, where the titles match EXACTLY.
    const raw = makeRaw({
      date: '2026-07-13',
      amount: -250.0,
      currency: 'EUR',
      description: 'STRIPE PAYMENT',
      external_id: 'eb_EU00_2026-07-13_-25000_0',
      import_source: 'enable_banking',
    })
    const inserted = makeTransaction({ id: 'tx-eur', external_id: raw.external_id, amount: -250.0 })

    enqueue({ data: [], error: null }) // booked map
    enqueue({
      data: [{
        date: '2026-07-13', amount: -250.0,
        original_description: 'STRIPE PAYMENT', description: 'STRIPE PAYMENT',
        import_source: 'enable_banking', currency: 'SEK',
      }],
      error: null,
    }) // unbooked map: same title, same date, same öre, DIFFERENT currency
    enqueue({ data: [], error: null }) // supplier invoices
    enqueue({ data: [], error: null }) // external_id dedup
    enqueue({ data: inserted, error: null }) // insert: kept
    mockFetchExchangeRate.mockResolvedValue(null)
    mockEvaluateMappingRules.mockResolvedValue(makeMappingResult({ confidence: 0.5 }))

    const result = await ingestTransactions(supabase as never, COMPANY_ID, USER_ID, [raw])

    expect(result.imported).toBe(1)
    expect(result.duplicates).toBe(0)
    expect(result.transaction_ids).toEqual(['tx-eur'])
  })

  it('does not cross-channel-mirror-dedupe across currencies (CSV EUR vs stored PSD2 SEK)', async () => {
    const { supabase, enqueue } = createQueueMockSupabase()
    // Non-bridging titles + a count-symmetric bucket = the mirror WOULD fire on
    // (date, öre) alone. The currency mismatch must keep it off.
    const raw = makeRaw({
      date: '2026-07-13',
      amount: -941,
      currency: 'EUR',
      description: 'Fortnox Finans AB',
      external_id: 'nordea_business_eur1',
      import_source: 'csv_nordea_business',
    })
    const inserted = makeTransaction({ id: 'tx-eur-mirror', external_id: raw.external_id, amount: -941 })

    enqueue({ data: [], error: null }) // booked map
    enqueue({
      data: [{
        date: '2026-07-13', amount: -941,
        original_description: '506401841738056', description: '506401841738056',
        import_source: 'enable_banking', currency: 'SEK',
      }],
      error: null,
    }) // unbooked map: cross-feed twin by (date, öre), but in SEK
    enqueue({ data: [], error: null }) // supplier invoices
    enqueue({ data: [], error: null }) // external_id dedup
    enqueue({ data: inserted, error: null }) // insert: kept
    mockFetchExchangeRate.mockResolvedValue(null)
    mockEvaluateMappingRules.mockResolvedValue(makeMappingResult({ confidence: 0.5 }))

    const result = await ingestTransactions(supabase as never, COMPANY_ID, USER_ID, [raw])

    expect(result.imported).toBe(1)
    expect(result.duplicates).toBe(0)
  })

  it('still dedupes a genuine same-currency re-import (control for the currency guard)', async () => {
    const { supabase, enqueue } = createQueueMockSupabase()
    // Byte-identical to the text-bridge test above except the incoming currency
    // matches the stored one: the guard must change nothing here.
    const raw = makeRaw({
      date: '2026-07-13',
      amount: -250.0,
      currency: 'SEK',
      description: 'STRIPE PAYMENT',
      external_id: 'eb_SE00_2026-07-13_-25000_0',
      import_source: 'enable_banking',
    })

    enqueue({ data: [], error: null }) // booked map
    enqueue({
      data: [{
        date: '2026-07-13', amount: -250.0,
        original_description: 'STRIPE PAYMENT', description: 'STRIPE PAYMENT',
        import_source: 'enable_banking', currency: 'SEK',
      }],
      error: null,
    }) // unbooked map
    enqueue({ data: [], error: null }) // supplier invoices
    enqueue({ data: [], error: null }) // external_id dedup
    // No insert: deduped by the text bridge, exactly as before the guard.

    const result = await ingestTransactions(supabase as never, COMPANY_ID, USER_ID, [raw])

    expect(result.duplicates).toBe(1)
    expect(result.imported).toBe(0)
  })

  it('still dedupes against a stored row that carries no currency (legacy rows unchanged)', async () => {
    const { supabase, enqueue } = createQueueMockSupabase()
    // A null currency on either side carries no contradiction, so it must stay
    // bridge-allowed: rows predating the currency column dedup as they always
    // did, even against a foreign-currency import.
    const raw = makeRaw({
      date: '2026-07-13',
      amount: -250.0,
      currency: 'EUR',
      description: 'STRIPE PAYMENT',
      external_id: 'eb_EU00_2026-07-13_-25000_9',
      import_source: 'enable_banking',
    })

    enqueue({ data: [], error: null }) // booked map
    enqueue({
      data: [{
        date: '2026-07-13', amount: -250.0,
        original_description: 'STRIPE PAYMENT', description: 'STRIPE PAYMENT',
        import_source: 'enable_banking', currency: null,
      }],
      error: null,
    }) // unbooked map: legacy row, currency unknown
    enqueue({ data: [], error: null }) // supplier invoices
    enqueue({ data: [], error: null }) // external_id dedup
    mockFetchExchangeRate.mockResolvedValue(null)

    const result = await ingestTransactions(supabase as never, COMPANY_ID, USER_ID, [raw])

    expect(result.duplicates).toBe(1)
    expect(result.imported).toBe(0)
  })

  // -----------------------------------------------------------------------
  // 2c-hand. Booked-hand-entered mirror: the user bookkeeps by chat/MCP FIRST
  //     (free-form Swedish title, booked), then connects the bank; the feed
  //     delivers the bank's copy of the same movement with a raw provider
  //     string that shares no text. Same (date, öre), count-symmetric bucket
  //     → deduped against the BOOKED hand-entered row.
  // -----------------------------------------------------------------------
  it('dedupes an incoming feed row against a booked hand-entered (mcp) twin whose title does not bridge', async () => {
    const { supabase, enqueue } = createQueueMockSupabase()
    const raw = makeRaw({
      date: '2026-06-24',
      amount: -520,
      description: 'PLAN_ORDER_CHECKOUT-invoice-11111 Account fee', // raw provider text
      external_id: 'eb_SE00_2026-06-24_-52000_0',
      import_source: 'enable_banking',
    })

    // Booked map: the hand-entered MCP row the user already booked.
    enqueue({
      data: [{
        date: '2026-06-24', amount: -520,
        original_description: 'Wise Business engångsavgift kontoöppning',
        description: 'Wise Business engångsavgift kontoöppning',
        import_source: 'mcp', bank_connection_id: null,
        cash_account_id: null, currency: 'SEK',
      }],
      error: null,
    })
    enqueue({ data: [], error: null }) // unbooked map: none
    enqueue({ data: [], error: null }) // supplier invoices
    enqueue({ data: [], error: null }) // external_id dedup: different namespace, no match
    // No insert: deduped by the booked-hand-entered mirror.

    const result = await ingestTransactions(supabase as never, COMPANY_ID, USER_ID, [raw])

    expect(result.duplicates).toBe(1)
    expect(result.imported).toBe(0)
  })

  it('never consumes an UNBOOKED hand-entered row (staged intent is not ledger evidence)', async () => {
    const { supabase, enqueue } = createQueueMockSupabase()
    const raw = makeRaw({
      date: '2026-06-24',
      amount: -520,
      description: 'PLAN_ORDER_CHECKOUT-invoice-11111 Account fee',
      external_id: 'eb_SE00_2026-06-24_-52000_0',
      import_source: 'enable_banking',
    })
    const inserted = makeTransaction({ id: 'tx-kept', external_id: raw.external_id, amount: -520 })

    enqueue({ data: [], error: null }) // booked map: none
    // Unbooked map: even if an mcp row leaked in here, it must not be a mirror
    // candidate (in production the query excludes manual/mcp at the DB level).
    enqueue({
      data: [{
        date: '2026-06-24', amount: -520,
        original_description: 'Wise Business engångsavgift kontoöppning',
        description: 'Wise Business engångsavgift kontoöppning',
        import_source: 'mcp', bank_connection_id: null,
        cash_account_id: null, currency: 'SEK',
      }],
      error: null,
    })
    enqueue({ data: [], error: null }) // supplier invoices
    enqueue({ data: [], error: null }) // external_id dedup
    enqueue({ data: inserted, error: null }) // insert: NOT deduped
    mockEvaluateMappingRules.mockResolvedValue(makeMappingResult({ confidence: 0.5 }))

    const result = await ingestTransactions(supabase as never, COMPANY_ID, USER_ID, [raw])

    expect(result.imported).toBe(1)
    expect(result.duplicates).toBe(0)
  })

  it('does not hand-entered-dedupe an asymmetric bucket (two incoming vs one booked mcp row)', async () => {
    const { supabase, enqueue } = createQueueMockSupabase()
    const rows = [
      makeRaw({ date: '2026-06-24', amount: -520, description: 'TRANSFER-1 Payment', external_id: 'eb_a', import_source: 'enable_banking' }),
      makeRaw({ date: '2026-06-24', amount: -520, description: 'TRANSFER-2 Payment', external_id: 'eb_b', import_source: 'enable_banking' }),
    ]

    // Booked map: ONE hand-entered row → incoming 2 vs stored 1 = asymmetric.
    enqueue({
      data: [{
        date: '2026-06-24', amount: -520,
        original_description: 'Betalning till leverantör',
        description: 'Betalning till leverantör',
        import_source: 'mcp', bank_connection_id: null,
        cash_account_id: null, currency: 'SEK',
      }],
      error: null,
    })
    enqueue({ data: [], error: null }) // unbooked map
    enqueue({ data: [], error: null }) // supplier invoices
    enqueue({ data: [], error: null }) // external_id dedup
    enqueue({ data: makeTransaction({ id: 'tx-a', amount: -520 }), error: null })
    enqueue({ data: makeTransaction({ id: 'tx-b', amount: -520 }), error: null })
    mockEvaluateMappingRules.mockResolvedValue(makeMappingResult({ confidence: 0.5 }))

    const result = await ingestTransactions(supabase as never, COMPANY_ID, USER_ID, rows)

    expect(result.imported).toBe(2)
    expect(result.duplicates).toBe(0)
  })

  it('does not hand-entered-dedupe across currencies (SEK manual row vs USD feed row)', async () => {
    const { supabase, enqueue } = createQueueMockSupabase()
    // Numerically equal amounts land in the same (date, öre) bucket, but the
    // currencies differ → the mirror must stay off.
    const raw = makeRaw({
      date: '2026-07-13',
      amount: 2500,
      currency: 'USD',
      description: 'TRANSFER-9 Facilitation',
      external_id: 'eb_US00_2026-07-13_250000_0',
      import_source: 'enable_banking',
    })
    const inserted = makeTransaction({ id: 'tx-usd', external_id: raw.external_id, amount: 2500 })

    enqueue({
      data: [{
        date: '2026-07-13', amount: 2500,
        original_description: 'Kundinbetalning bankgiro',
        description: 'Kundinbetalning bankgiro',
        import_source: 'mcp', bank_connection_id: null,
        cash_account_id: null, currency: 'SEK',
      }],
      error: null,
    }) // booked map: SEK hand-entered row, same date+öre
    enqueue({ data: [], error: null }) // unbooked map
    enqueue({ data: [], error: null }) // supplier invoices
    enqueue({ data: [], error: null }) // external_id dedup
    enqueue({ data: inserted, error: null }) // insert: kept
    mockFetchExchangeRate.mockResolvedValue(null)
    mockEvaluateMappingRules.mockResolvedValue(makeMappingResult({ confidence: 0.5 }))

    const result = await ingestTransactions(supabase as never, COMPANY_ID, USER_ID, [raw])

    expect(result.imported).toBe(1)
    expect(result.duplicates).toBe(0)
    expect(mockBestInvoiceMatch).toHaveBeenCalled() // income path still runs
  })

  it('respects the cash-account guard on the booked-hand-entered mirror path', async () => {
    const { supabase, enqueue } = createQueueMockSupabase()
    const raw = makeRaw({
      date: '2026-06-24',
      amount: -520,
      description: 'TRANSFER-5 Payment',
      external_id: 'eb_acctB_2026-06-24_-52000_0',
      import_source: 'enable_banking',
    })
    const inserted = makeTransaction({ id: 'tx-acctB', amount: -520 })

    // Booked hand-entered row explicitly bound to a DIFFERENT cash account.
    enqueue({
      data: [{
        date: '2026-06-24', amount: -520,
        original_description: 'Egen insättning',
        description: 'Egen insättning',
        import_source: 'mcp', bank_connection_id: null,
        cash_account_id: 'acct-A', currency: 'SEK',
      }],
      error: null,
    })
    enqueue({ data: [], error: null }) // unbooked map
    enqueue({ data: [], error: null }) // supplier invoices
    enqueue({ data: [], error: null }) // external_id dedup
    enqueue({ data: cashAccountRows('acct-B', '1931'), error: null }) // cash_accounts → batch on account B
    enqueue({ data: inserted, error: null }) // insert: kept
    mockEvaluateMappingRules.mockResolvedValue(makeMappingResult({ confidence: 0.5 }))

    const result = await ingestTransactions(supabase as never, COMPANY_ID, USER_ID, [raw], {
      settlementAccount: '1931',
    })

    expect(result.imported).toBe(1)
    expect(result.duplicates).toBe(0)
  })

  it('stamps the batch cash account onto a consumed null-account hand row (one-consume-ever adoption)', async () => {
    const { supabase, enqueue, updates } = createQueueMockSupabase()
    const raw = makeRaw({
      date: '2026-06-24',
      amount: -520,
      description: 'TRANSFER-5 Payment', // does not bridge the hand row's title
      external_id: 'eb_acctA_2026-06-24_-52000_0',
      import_source: 'enable_banking',
    })

    // Booked MANUAL row, account-unbound (cash_account_id null).
    enqueue({
      data: [{
        id: 'tx-hand-1',
        date: '2026-06-24', amount: -520,
        original_description: 'Egen insättning',
        description: 'Egen insättning',
        import_source: 'manual', bank_connection_id: null,
        cash_account_id: null, currency: 'SEK',
      }],
      error: null,
    })
    enqueue({ data: [], error: null }) // unbooked map
    enqueue({ data: [], error: null }) // supplier invoices
    enqueue({ data: [], error: null }) // external_id dedup
    enqueue({ data: cashAccountRows('acct-A', '1930'), error: null }) // cash_accounts → batch on account A
    enqueue({ data: null, error: null }) // adoption stamp update

    const result = await ingestTransactions(supabase as never, COMPANY_ID, USER_ID, [raw], {
      settlementAccount: '1930',
    })

    expect(result.duplicates).toBe(1)
    expect(result.imported).toBe(0)
    // The hand row is now bound to account A, so it can never consume a feed
    // row on another account in a later sync.
    const txUpdates = (updates['transactions'] ?? []) as Record<string, unknown>[]
    expect(txUpdates).toContainEqual({ cash_account_id: 'acct-A' })
  })

  it.each([null, { code: 'PT409', message: 'route changed' }])('uses the checked bank adoption boundary and fails the batch on rejection', async error => {
    const { supabase, enqueue, updates } = createQueueMockSupabase()
    const raw = makeRaw({ date: '2026-01-02', amount: -25, description: 'Manual payment',
      bank_connection_id: 'connection', import_source: 'enable_banking' })
    enqueue({ data: [{ id: 'manual-id', date: raw.date, amount: raw.amount,
      original_description: raw.description, description: raw.description, import_source: 'manual',
      bank_connection_id: null, cash_account_id: null, currency: 'SEK' }] },
    { data: [] }, { data: [] }, { data: cashAccountRows('cash', '1930') }, { data: error ? null : 'cash', error })
    const run = ingestTransactions(supabase as never, COMPANY_ID, USER_ID, [raw], {
      rawInsertOnly: true, settlementAccount: '1930', bankRoute: {
        connectionId: 'connection', sessionId: 'session', accountUid: 'uid', cashAccountId: 'cash',
        ledgerAccount: '1930', currency: 'SEK', token: 'route-token',
      },
    })
    if (error) await expect(run).rejects.toThrow('Bank transaction adoption failed')
    else expect(await run).toMatchObject({ imported: 0, duplicates: 1 })
    expect(supabase.rpc).toHaveBeenCalledWith('bind_bank_transaction', expect.objectContaining({
      p_route_token: 'route-token', p_transaction_id: 'manual-id', p_expected_date: raw.date, p_expected_amount: -25,
    }))
    expect(updates.transactions).toBeUndefined()
  })

  it('does not let a Layer-1 duplicate inflate the hand-mirror symmetry count', async () => {
    const { supabase, enqueue } = createQueueMockSupabase()
    // R0 is already stored (Layer-1 kills it); R1 is genuinely new. TWO booked
    // hand rows share the bucket. Coarse counting would say 2 incoming == 2
    // stored and consume a hand row for R1; the honest unmatched count is
    // 1 vs 2 → asymmetric → R1 must insert.
    const rows = [
      makeRaw({ date: '2026-06-24', amount: -520, description: 'TRANSFER-1 Pay', external_id: 'eb_stored_0', import_source: 'enable_banking' }),
      makeRaw({ date: '2026-06-24', amount: -520, description: 'TRANSFER-2 Pay', external_id: 'eb_new_1', import_source: 'enable_banking' }),
    ]
    const inserted = makeTransaction({ id: 'tx-new', amount: -520 })

    enqueue({
      data: [
        { id: 'h1', date: '2026-06-24', amount: -520, original_description: 'Hyra lokal', description: 'Hyra lokal', import_source: 'mcp', bank_connection_id: null, cash_account_id: null, currency: 'SEK' },
        { id: 'h2', date: '2026-06-24', amount: -520, original_description: 'Egen insättning', description: 'Egen insättning', import_source: 'mcp', bank_connection_id: null, cash_account_id: null, currency: 'SEK' },
      ],
      error: null,
    }) // booked map: two hand rows
    enqueue({ data: [], error: null }) // unbooked map
    enqueue({ data: [], error: null }) // supplier invoices
    enqueue({ data: [{ external_id: 'eb_stored_0' }], error: null }) // external_id dedup: R0 already stored
    enqueue({ data: inserted, error: null }) // insert R1: kept
    mockEvaluateMappingRules.mockResolvedValue(makeMappingResult({ confidence: 0.5 }))

    const result = await ingestTransactions(supabase as never, COMPANY_ID, USER_ID, rows)

    expect(result.duplicates).toBe(1) // R0 via Layer-1 only
    expect(result.imported).toBe(1) // R1 inserted, no hand row consumed
  })

  it('excludes account-incompatible hand rows from the symmetry count (no mirror flip)', async () => {
    const { supabase, enqueue, updates } = createQueueMockSupabase()
    // Batch settles on account B. Stored: M1 (account-unbound) and M2 (bound to
    // account A). If M2 were counted, 2 incoming == 2 stored would switch the
    // mirror on and the non-bridging R1 would wrongly consume M1. With the
    // guard applied to the COUNT, symmetry is 2 vs 1 → mirror off → R1 inserts
    // and R2 dedups via its text bridge against M1.
    const rows = [
      makeRaw({ date: '2026-06-24', amount: -10000, description: 'TRANSFER-7 Pay', external_id: 'eb_r1', import_source: 'enable_banking' }),
      makeRaw({ date: '2026-06-24', amount: -10000, description: 'Hyra avtal 12 betalning juni', external_id: 'eb_r2', import_source: 'enable_banking' }),
    ]
    const inserted = makeTransaction({ id: 'tx-r1', amount: -10000 })

    enqueue({
      data: [
        { id: 'm1', date: '2026-06-24', amount: -10000, original_description: 'Hyra avtal 12', description: 'Hyra avtal 12', import_source: 'mcp', bank_connection_id: null, cash_account_id: null, currency: 'SEK' },
        { id: 'm2', date: '2026-06-24', amount: -10000, original_description: 'Hyra avtal 12', description: 'Hyra avtal 12', import_source: 'mcp', bank_connection_id: null, cash_account_id: 'acct-A', currency: 'SEK' },
      ],
      error: null,
    }) // booked map
    enqueue({ data: [], error: null }) // unbooked map
    enqueue({ data: [], error: null }) // supplier invoices
    enqueue({ data: [], error: null }) // external_id dedup
    enqueue({ data: cashAccountRows('acct-B', '1931'), error: null }) // cash_accounts → account B
    enqueue({ data: inserted, error: null }) // insert R1
    enqueue({ data: null, error: null }) // adoption stamp for M1 (text-bridged by R2)
    mockEvaluateMappingRules.mockResolvedValue(makeMappingResult({ confidence: 0.5 }))

    const result = await ingestTransactions(supabase as never, COMPANY_ID, USER_ID, rows, {
      settlementAccount: '1931',
    })

    expect(result.imported).toBe(1) // R1 kept (genuinely new)
    expect(result.duplicates).toBe(1) // R2 text-bridged M1
    // The text-bridge consumption also binds M1 to account B.
    const txUpdates = (updates['transactions'] ?? []) as Record<string, unknown>[]
    expect(txUpdates).toContainEqual({ cash_account_id: 'acct-B' })
  })

  it('imports a genuinely new same-day same-amount row when the stored sibling id re-arrives', async () => {
    const { supabase, enqueue } = createQueueMockSupabase()
    // The stored row's id IS present in this batch (normal re-sync) → Layer-1
    // dedupes it. The SECOND incoming row is a genuinely new same-day /
    // same-amount transaction with a non-bridging description: it must import.
    // This is the data-loss guard.
    const rows = [
      makeRaw({ date: '2024-06-15', amount: -250, description: 'COFFEE STARBUCKS', external_id: 'eb_X_0', import_source: 'enable_banking' }),
      makeRaw({ date: '2024-06-15', amount: -250, description: 'LUNCH RESTAURANG', external_id: 'eb_X_1', import_source: 'enable_banking' }),
    ]
    enqueue({ data: [], error: null }) // booked
    enqueue({
      data: [{ date: '2024-06-15', amount: -250, original_description: 'COFFEE STARBUCKS', description: 'COFFEE STARBUCKS', import_source: 'enable_banking', cash_account_id: null, external_id: 'eb_X_0' }],
      error: null,
    }) // stored = the _0 sibling
    enqueue({ data: [], error: null }) // supplier
    enqueue({ data: [{ external_id: 'eb_X_0' }], error: null }) // external_id dedup → eb_X_0 matches stored
    enqueue({ data: makeTransaction({ id: 'tx-x1' }), error: null }) // insert eb_X_1 only
    mockEvaluateMappingRules.mockResolvedValue(makeMappingResult({ confidence: 0.5 }))

    const result = await ingestTransactions(supabase as never, COMPANY_ID, USER_ID, rows)

    expect(result.duplicates).toBe(1) // eb_X_0 deduped by Layer-1
    expect(result.imported).toBe(1)   // eb_X_1 (genuine new) imported
  })

  // -----------------------------------------------------------------------
  // 2d. Description drift: PSD2 enrichment is prefix-preserving, so an
  //     enriched re-import ("TIC" → "TIC  BG … via internet") still bridges
  //     the stored original via prefix-containment. This is the June 2026
  //     incident: the external_id ALSO changed, so the bridge is the only net.
  // -----------------------------------------------------------------------
  it('dedupes an enriched re-import whose description extends the stored original', async () => {
    const { supabase, enqueue } = createQueueMockSupabase()
    const raw = makeRaw({
      date: '2026-04-07',
      amount: -11231,
      description: 'KAFFE              BG 0000000000 Bg-bet. via internet', // enriched
      external_id: 'eb_SE00_2026-04-07_-1123100_0', // NEW-scheme id → external_id dedup misses
      import_source: 'enable_banking',
    })

    enqueue({ data: [], error: null }) // booked map: none
    // Unbooked enable_banking row carrying the SHORT original description.
    enqueue({
      data: [{ date: '2026-04-07', amount: -11231, original_description: 'KAFFE', description: 'KAFFE' }],
      error: null,
    })
    enqueue({ data: [], error: null }) // supplier invoices
    enqueue({ data: [], error: null }) // external_id dedup: different scheme, no match

    const result = await ingestTransactions(supabase as never, COMPANY_ID, USER_ID, [raw])

    expect(result.duplicates).toBe(1)
    expect(result.imported).toBe(0)
  })

  // -----------------------------------------------------------------------
  // 2e. Order-independence: a genuinely-new row whose description does NOT
  //     bridge an existing same-(date,amount) row is kept, and the re-import
  //     that DOES bridge is deduped, regardless of provider ordering.
  // -----------------------------------------------------------------------
  it.each([
    ['new-first', ['Lunch', 'Coffee']],
    ['dup-first', ['Coffee', 'Lunch']],
  ])('keeps the distinct row and dedupes the bridging twin (%s)', async (_label, order) => {
    const { supabase, enqueue } = createQueueMockSupabase()
    const rows = order.map((desc, i) =>
      makeRaw({
        date: '2026-04-07',
        amount: -250,
        description: desc,
        external_id: `csv_${desc}_${i}`,
        import_source: 'csv_lunar',
      }),
    )
    const insertedDesc = 'Lunch' // the non-bridging "Lunch" is always the row that gets inserted

    enqueue({ data: [], error: null }) // booked map: none
    // One unbooked enable_banking row "Coffee": only the incoming "Coffee" bridges it.
    enqueue({
      data: [{ date: '2026-04-07', amount: -250, original_description: 'Coffee', description: 'Coffee' }],
      error: null,
    })
    enqueue({ data: [], error: null }) // supplier invoices
    enqueue({ data: [], error: null }) // external_id dedup: no match
    enqueue({
      data: makeTransaction({ id: 'tx-lunch', description: insertedDesc, amount: -250 }),
      error: null,
    }) // insert for the non-bridging "Lunch"
    mockEvaluateMappingRules.mockResolvedValue(makeMappingResult({ confidence: 0.5 }))

    const result = await ingestTransactions(supabase as never, COMPANY_ID, USER_ID, rows)

    expect(result.imported).toBe(1) // "Lunch" kept
    expect(result.duplicates).toBe(1) // "Coffee" deduped
    expect(result.transaction_ids).toEqual(['tx-lunch'])
  })

  // -----------------------------------------------------------------------
  // 2f. Counting semantics: N stored twins dedup exactly N incoming bridging
  //     rows; the surplus is inserted (never silently collapsed).
  // -----------------------------------------------------------------------
  it('dedupes exactly as many incoming rows as there are stored twins (counting)', async () => {
    const { supabase, enqueue } = createQueueMockSupabase()
    const rows = [1, 2, 3].map((n) =>
      makeRaw({
        date: '2026-04-07',
        amount: -100,
        description: `ICA Kortköp ${n}`,
        external_id: `csv_ica_${n}`,
        import_source: 'csv_lunar',
      }),
    )

    enqueue({ data: [], error: null }) // booked map: none
    // Two stored unbooked "ICA" twins → only two of the three incoming dedup.
    enqueue({
      data: [
        { date: '2026-04-07', amount: -100, original_description: 'ICA', description: 'ICA' },
        { date: '2026-04-07', amount: -100, original_description: 'ICA', description: 'ICA' },
      ],
      error: null,
    })
    enqueue({ data: [], error: null }) // supplier invoices
    enqueue({ data: [], error: null }) // external_id dedup: no match
    enqueue({
      data: makeTransaction({ id: 'tx-ica-surplus', description: 'ICA Kortköp 3', amount: -100 }),
      error: null,
    }) // insert for the surplus third row
    mockEvaluateMappingRules.mockResolvedValue(makeMappingResult({ confidence: 0.5 }))

    const result = await ingestTransactions(supabase as never, COMPANY_ID, USER_ID, rows)

    expect(result.duplicates).toBe(2)
    expect(result.imported).toBe(1)
    expect(result.transaction_ids).toEqual(['tx-ica-surplus'])
  })

  // A payment the bank books late onto a (date, amount) that an earlier sync
  // already stored must be imported, not taken for one of the stored rows.
  it('imports a late-booked same-day same-amount payment instead of dropping it', async () => {
    const { supabase, enqueue, inserts } = createQueueMockSupabase()
    const id = (n: number) => `eb_SE47_2026-09-21_20000_${n}`
    const raw = (n: number, description: string) =>
      makeRaw({ date: '2026-09-21', amount: 200, description, external_id: id(n), import_source: 'enable_banking' })
    const rows = [raw(0, '12305999102631'), raw(1, '12305999102641'), raw(2, '12305999102621')]

    enqueue({
      data: [
        { id: 'tx-631', date: '2026-09-21', amount: '200.00', original_description: '12305999102631', import_source: 'enable_banking', external_id: id(0) },
        { id: 'tx-621', date: '2026-09-21', amount: '200.00', original_description: '12305999102621', import_source: 'enable_banking', external_id: id(1) },
      ],
      error: null,
    }) // booked map: the two payments the first sync stored
    enqueue({ data: [], error: null }) // unbooked map
    enqueue({ data: [], error: null }) // supplier invoices
    enqueue({ data: [{ external_id: id(0) }, { external_id: id(1) }], error: null }) // external_id dedup
    enqueue({ data: makeTransaction({ id: 'tx-641', amount: 200 }), error: null }) // insert
    mockEvaluateMappingRules.mockResolvedValue(makeMappingResult({ confidence: 0.5 }))

    const result = await ingestTransactions(supabase as never, COMPANY_ID, USER_ID, rows)

    expect(result.duplicates).toBe(2)
    expect(result.imported).toBe(1)
    const inserted = inserts['transactions']?.[0] as { external_id: string; original_description: string }
    expect(inserted.external_id).toBe(id(2))
    expect(inserted.original_description).toBe('12305999102641')
  })

  it('consumes an id-matched stored row even when the incoming date drifted to another bucket', async () => {
    const { supabase, enqueue } = createQueueMockSupabase()
    const rows = [
      makeRaw({ date: '2026-04-08', amount: -100, description: 'ICA', external_id: 'camt053_REF1', import_source: 'camt053' }),
      makeRaw({ date: '2026-04-07', amount: -100, description: 'ICA', external_id: 'camt053_REF2', import_source: 'camt053' }),
    ]

    enqueue({
      data: [{ id: 'tx-ref1', date: '2026-04-07', amount: -100, original_description: 'ICA', import_source: 'camt053', external_id: 'camt053_REF1' }],
      error: null,
    }) // booked map: REF1 stored on its original date
    enqueue({ data: [], error: null }) // unbooked map
    enqueue({ data: [], error: null }) // supplier invoices
    enqueue({ data: [{ external_id: 'camt053_REF1' }], error: null }) // external_id dedup
    enqueue({ data: makeTransaction({ id: 'tx-ref2', amount: -100 }), error: null }) // insert
    mockEvaluateMappingRules.mockResolvedValue(makeMappingResult({ confidence: 0.5 }))

    const result = await ingestTransactions(supabase as never, COMPANY_ID, USER_ID, rows)

    expect(result.duplicates).toBe(1)
    expect(result.imported).toBe(1)
  })

  it('reserves an id-matched stored row even when a new bridging row comes first in the batch', async () => {
    const { supabase, enqueue } = createQueueMockSupabase()
    const rows = [
      makeRaw({ date: '2026-04-07', amount: -100, description: 'ICA', external_id: 'camt053_REF2', import_source: 'camt053' }),
      makeRaw({ date: '2026-04-07', amount: -100, description: 'ICA', external_id: 'camt053_REF1', import_source: 'camt053' }),
    ]

    enqueue({
      data: [{ id: 'tx-ref1', date: '2026-04-07', amount: -100, original_description: 'ICA', import_source: 'camt053', external_id: 'camt053_REF1' }],
      error: null,
    }) // booked map: REF1 stored
    enqueue({ data: [], error: null }) // unbooked map
    enqueue({ data: [], error: null }) // supplier invoices
    enqueue({ data: [{ external_id: 'camt053_REF1' }], error: null }) // external_id dedup
    enqueue({ data: makeTransaction({ id: 'tx-ref2', amount: -100 }), error: null }) // insert
    mockEvaluateMappingRules.mockResolvedValue(makeMappingResult({ confidence: 0.5 }))

    const result = await ingestTransactions(supabase as never, COMPANY_ID, USER_ID, rows)

    expect(result.duplicates).toBe(1)
    expect(result.imported).toBe(1)
  })

  // The same batch when the stored-id read is refused (a gateway refused the
  // long URL of a large batch). Nothing is reserved then: REF2 would be taken
  // for REF1's stored twin and dropped, and REF1 turned back by the unique
  // index, so a real movement would be missing. The batch is refused before
  // any row is decided instead; a bank sync keeps its window and reads again.
  it('refuses the batch, inserting nothing, when the stored external_id read fails', async () => {
    const { supabase, enqueue, inserts } = createQueueMockSupabase()
    const rows = [
      makeRaw({ date: '2026-04-07', amount: -100, description: 'ICA', external_id: 'camt053_REF2', import_source: 'camt053' }),
      makeRaw({ date: '2026-04-07', amount: -100, description: 'ICA', external_id: 'camt053_REF1', import_source: 'camt053' }),
    ]

    enqueue({
      data: [{ id: 'tx-ref1', date: '2026-04-07', amount: -100, original_description: 'ICA', import_source: 'camt053', external_id: 'camt053_REF1' }],
      error: null,
    }) // booked map: REF1 stored
    enqueue({ data: [], error: null }) // unbooked map
    enqueue({ data: [], error: null }) // supplier invoices
    enqueue({ data: null, error: { message: 'Request-URI Too Large' } }) // external_id dedup: refused

    await expect(ingestTransactions(supabase as never, COMPANY_ID, USER_ID, rows)).rejects.toThrow(
      'Stored external_id read failed: Request-URI Too Large',
    )
    expect(inserts['transactions']).toBeUndefined()
  })

  it('imports a late identical-description twin that an id match already accounted for', async () => {
    const { supabase, enqueue } = createQueueMockSupabase()
    const id = (n: number) => `eb_SE47_2026-09-21_-5000_${n}`
    const rows = [0, 1].map((n) =>
      makeRaw({ date: '2026-09-21', amount: -50, description: 'Swish', external_id: id(n), import_source: 'enable_banking' }))

    enqueue({
      data: [{ id: 'tx-a', date: '2026-09-21', amount: -50, original_description: 'Swish', import_source: 'enable_banking', external_id: id(0) }],
      error: null,
    }) // booked map: one Swish stored
    enqueue({ data: [], error: null }) // unbooked map
    enqueue({ data: [], error: null }) // supplier invoices
    enqueue({ data: [{ external_id: id(0) }], error: null }) // external_id dedup
    enqueue({ data: makeTransaction({ id: 'tx-b', amount: -50 }), error: null }) // insert
    mockEvaluateMappingRules.mockResolvedValue(makeMappingResult({ confidence: 0.5 }))

    const result = await ingestTransactions(supabase as never, COMPANY_ID, USER_ID, rows)

    expect(result.duplicates).toBe(1)
    expect(result.imported).toBe(1)
  })

  // -----------------------------------------------------------------------
  // 2g. Cross-account guard: a transaction on one bank account must NOT
  //     deduplicate a genuinely-different one on ANOTHER account of the same
  //     company. The content bucket is company-wide (only external_id embeds
  //     the account), so the bridge also requires matching cash_account_id when
  //     both sides know it.
  // -----------------------------------------------------------------------
  it('does not dedupe a bridging twin that settled on a different cash account', async () => {
    const { supabase, enqueue } = createQueueMockSupabase()
    const raw = makeRaw({
      date: '2026-04-07',
      amount: -250,
      description: 'Avgift',
      external_id: 'eb_acctB_2026-04-07_-25000_0',
      import_source: 'enable_banking',
    })
    const inserted = makeTransaction({ id: 'tx-acctB', amount: -250 })

    enqueue({ data: [], error: null }) // booked map: none
    // Unbooked enable_banking twin, but it settled on a DIFFERENT account (A).
    enqueue({
      data: [{ date: '2026-04-07', amount: -250, original_description: 'Avgift', description: 'Avgift', cash_account_id: 'acct-A' }],
      error: null,
    })
    enqueue({ data: [], error: null }) // supplier invoices
    enqueue({ data: [], error: null }) // external_id dedup: no match
    enqueue({ data: cashAccountRows('acct-B', '1931'), error: null }) // cash_accounts lookup → batch settled on account B
    enqueue({ data: inserted, error: null }) // insert: not a duplicate
    mockEvaluateMappingRules.mockResolvedValue(makeMappingResult({ confidence: 0.5 }))

    const result = await ingestTransactions(supabase as never, COMPANY_ID, USER_ID, [raw], {
      settlementAccount: '1931',
    })

    expect(result.imported).toBe(1)
    expect(result.duplicates).toBe(0)
    expect(result.transaction_ids).toEqual(['tx-acctB'])
  })

  it('dedupes a bridging twin on the SAME cash account', async () => {
    const { supabase, enqueue } = createQueueMockSupabase()
    const raw = makeRaw({
      date: '2026-04-07',
      amount: -250,
      description: 'Avgift',
      external_id: 'eb_acctA_2026-04-07_-25000_99', // different id → external_id dedup misses
      import_source: 'enable_banking',
    })

    enqueue({ data: [], error: null }) // booked map: none
    enqueue({
      data: [{ date: '2026-04-07', amount: -250, original_description: 'Avgift', description: 'Avgift', cash_account_id: 'acct-A' }],
      error: null,
    })
    enqueue({ data: [], error: null }) // supplier invoices
    enqueue({ data: [], error: null }) // external_id dedup: no match
    enqueue({ data: cashAccountRows('acct-A', '1930'), error: null }) // cash_accounts lookup → batch settled on account A (same)
    // No insert: deduped.

    const result = await ingestTransactions(supabase as never, COMPANY_ID, USER_ID, [raw], {
      settlementAccount: '1930',
    })

    expect(result.duplicates).toBe(1)
    expect(result.imported).toBe(0)
  })

  // -----------------------------------------------------------------------
  // 2h. No date-drift dedup. Every dedup layer buckets on EXACT (date, öre),
  //     so a twin one day away always imports:
  //     a ±1-day rule matches recurring same-text charges far more often than
  //     re-imports, and dropping a real charge loses bookkeeping while a
  //     visible duplicate can be ignored. These pin that decision.
  // -----------------------------------------------------------------------
  it('imports a same-feed twin one day apart with a bridging description', async () => {
    const { supabase, enqueue } = createQueueMockSupabase()
    // Same text and amount one day apart: a recurring charge looks exactly
    // like a drifted copy, so the row imports.
    const raw = makeRaw({
      date: '2024-06-16',
      amount: -1500,
      description: 'Hotel expense',
      external_id: 'eb_SE_2024-06-16_-150000_0',
      import_source: 'enable_banking',
    })
    const inserted = makeTransaction({ id: 'tx-drift', external_id: raw.external_id })

    enqueue({ data: [], error: null }) // booked map: none
    // Unbooked EB twin one day earlier: same amount/desc/account, OLD-scheme id.
    enqueue({
      data: [{
        date: '2024-06-15', amount: -1500,
        original_description: 'Hotel expense', description: 'Hotel expense',
        import_source: 'enable_banking', bank_connection_id: 'conn-1',
        cash_account_id: 'ca-1930', external_id: 'eb_SE_2024-06-15_-150000_0',
      }],
      error: null,
    })
    enqueue({ data: [], error: null }) // supplier invoices
    enqueue({ data: [], error: null }) // external_id dedup: different date bucket, no match
    enqueue({ data: cashAccountRows('ca-1930', '1930'), error: null }) // cash_accounts: same account
    enqueue({ data: inserted, error: null }) // insert
    mockEvaluateMappingRules.mockResolvedValue(makeMappingResult({ confidence: 0.5 }))

    const result = await ingestTransactions(supabase as never, COMPANY_ID, USER_ID, [raw], {
      settlementAccount: '1930',
    })

    expect(result.imported).toBe(1)
    expect(result.duplicates).toBe(0)
  })

  it('imports a CSV↔EB twin one day apart even when the channels are count-symmetric', async () => {
    const { supabase, enqueue } = createQueueMockSupabase()
    // Nordea CSV row (payee-only desc) and a PSD2 row a day later: the
    // cross-channel mirror is exact-date only, so the row imports.
    const raw = makeRaw({
      date: '2024-06-15',
      amount: -2500,
      description: 'Nordea',
      external_id: 'nordea_business_csvhash',
      import_source: 'csv_nordea_business',
    })
    const inserted = makeTransaction({ id: 'tx-cross', external_id: raw.external_id })

    enqueue({ data: [], error: null }) // booked map: none
    enqueue({
      data: [{
        date: '2024-06-16', amount: -2500,
        original_description: 'Reimbursement', description: 'Reimbursement',
        import_source: 'enable_banking', bank_connection_id: 'conn-1',
        cash_account_id: null, external_id: 'eb_SE_2024-06-16_-250000_0',
      }],
      error: null,
    })
    enqueue({ data: [], error: null }) // supplier invoices
    enqueue({ data: [], error: null }) // external_id dedup: no match
    enqueue({ data: inserted, error: null }) // insert
    mockEvaluateMappingRules.mockResolvedValue(makeMappingResult({ confidence: 0.5 }))

    const result = await ingestTransactions(supabase as never, COMPANY_ID, USER_ID, [raw])

    expect(result.imported).toBe(1)
    expect(result.duplicates).toBe(0)
  })

  // -----------------------------------------------------------------------
  // 3. Counts errors when insert fails
  // -----------------------------------------------------------------------
  it('counts errors when insert fails', async () => {
    const { supabase, enqueue } = createQueueMockSupabase()
    const raw = makeRaw()

    // Booked transaction map query
    enqueue({ data: [], error: null })
    // Unbooked bank-synced transaction map query
    enqueue({ data: [], error: null })
    // Supplier invoices fetch
    enqueue({ data: [], error: null })
    // Batch external_id dedup query (no matches)
    enqueue({ data: [], error: null })
    // Insert fails
    enqueue({ data: null, error: { message: 'DB constraint violation' } })

    const result = await ingestTransactions(supabase as never, COMPANY_ID, USER_ID, [raw])

    expect(result.errors).toBe(1)
    expect(result.imported).toBe(0)
    expect(result.transaction_ids).toEqual([])
  })

  // -----------------------------------------------------------------------
  // 4. Auto-matches invoices for income transactions (amount > 0)
  // -----------------------------------------------------------------------
  it('auto-matches invoices for income transactions', async () => {
    const { supabase, enqueue } = createQueueMockSupabase()
    const raw = makeRaw({ amount: 5000, description: 'Payment received' })
    const inserted = makeTransaction({
      id: 'tx-income',
      amount: 5000,
      external_id: raw.external_id,
    })

    // Booked transaction map query
    enqueue({ data: [], error: null })
    // Unbooked bank-synced transaction map query
    enqueue({ data: [], error: null })
    // Supplier invoices fetch
    enqueue({ data: [], error: null })
    // Batch external_id dedup query (no matches)
    enqueue({ data: [], error: null })
    // Insert returns the new transaction
    enqueue({ data: inserted, error: null })
    // Invoice match update (supabase.from('transactions').update(...))
    enqueue({ data: null, error: null })
    // Mapping rules auto-categorization update (if triggered)
    enqueue({ data: null, error: null })

    mockBestInvoiceMatch.mockReturnValue({
      invoice: { id: 'inv-1' },
      confidence: 0.95,
      matchReason: 'OCR reference match',
    })
    mockEvaluateMappingRules.mockResolvedValue(makeMappingResult({ confidence: 0.5 }))

    const result = await ingestTransactions(supabase as never, COMPANY_ID, USER_ID, [raw])

    expect(result.auto_matched_invoices).toBe(1)
    expect(mockLoadInvoiceMatchPool).toHaveBeenCalledWith(
      expect.anything(), // supabase client
      COMPANY_ID,
    )
    expect(mockBestInvoiceMatch).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'tx-income' }),
      { invoices: [] },
      0.50
    )
  })

  it('reads the open invoices once for a batch, not once per income row', async () => {
    const { supabase, enqueue } = createQueueMockSupabase()
    const raws = [
      makeRaw({ amount: 1000, description: 'Inbetalning ett' }),
      makeRaw({ amount: -50, description: 'Avgift' }),
      makeRaw({ amount: 2000, description: 'Inbetalning två' }),
      makeRaw({ amount: 3000, description: 'Inbetalning tre' }),
    ]
    enqueue({ data: [], error: null }) // booked map
    enqueue({ data: [], error: null }) // unbooked bank-synced map
    enqueue({ data: [], error: null }) // supplier invoices pool
    enqueue({ data: [], error: null }) // external_id dedup
    raws.forEach((raw, i) =>
      enqueue({ data: makeTransaction({ id: `tx-${i}`, amount: raw.amount, external_id: raw.external_id }), error: null }),
    )
    const pool = { invoices: [] }
    mockLoadInvoiceMatchPool.mockResolvedValueOnce(pool)
    mockBestInvoiceMatch.mockReturnValue(null)
    mockEvaluateMappingRules.mockResolvedValue(makeMappingResult({ confidence: 0.5 }))

    const result = await ingestTransactions(supabase as never, COMPANY_ID, USER_ID, raws)

    expect(result.imported).toBe(4)
    expect(mockLoadInvoiceMatchPool).toHaveBeenCalledTimes(1)
    // Every income row is scored, each against the one pool.
    expect(mockBestInvoiceMatch).toHaveBeenCalledTimes(3)
    for (const call of mockBestInvoiceMatch.mock.calls) expect(call[1]).toBe(pool)
  })

  it('reads the open invoices again on the next income row when a read fails', async () => {
    const { supabase, enqueue } = createQueueMockSupabase()
    const raws = [
      makeRaw({ amount: 1000, description: 'Inbetalning ett' }),
      makeRaw({ amount: 2000, description: 'Inbetalning två' }),
    ]
    enqueue({ data: [], error: null }) // booked map
    enqueue({ data: [], error: null }) // unbooked bank-synced map
    enqueue({ data: [], error: null }) // supplier invoices pool
    enqueue({ data: [], error: null }) // external_id dedup
    raws.forEach((raw, i) =>
      enqueue({ data: makeTransaction({ id: `tx-${i}`, amount: raw.amount, external_id: raw.external_id }), error: null }),
    )
    mockLoadInvoiceMatchPool
      .mockRejectedValueOnce(new Error('Network error'))
      .mockResolvedValueOnce({ invoices: [] })
    mockBestInvoiceMatch.mockReturnValue(null)
    mockEvaluateMappingRules.mockResolvedValue(makeMappingResult({ confidence: 0.5 }))

    const result = await ingestTransactions(supabase as never, COMPANY_ID, USER_ID, raws)

    expect(result.imported).toBe(2)
    expect(result.errors).toBe(0)
    expect(mockLoadInvoiceMatchPool).toHaveBeenCalledTimes(2)
    expect(mockBestInvoiceMatch).toHaveBeenCalledTimes(1)
  })

  // -----------------------------------------------------------------------
  // 4a. Skatteverkets ROT/RUT payout: an income row equal to an open begäran
  //     gets potential_rot_rut_payout_request_id (a suggestion, never a hard
  //     link) and skips auto-categorisation, exactly like an invoice hint.
  // -----------------------------------------------------------------------
  it('suggests the open ROT/RUT payout request for a matching Skatteverket income row', async () => {
    const { supabase, enqueue, updates } = createQueueMockSupabase()
    const raw = makeRaw({ amount: 3000, description: 'Skatteverket utbetalning' })
    const inserted = makeTransaction({
      id: 'tx-skv',
      amount: 3000,
      currency: 'SEK',
      description: 'Skatteverket utbetalning',
      external_id: raw.external_id,
    })
    mockLoadOpenRotRutPayoutRequests.mockResolvedValueOnce([
      {
        id: 'rr-1',
        name: 'ROT 2026-07',
        deduction_type: 'rot',
        status: 'submitted',
        requested_total: 3000,
        decided_total: null,
        settlement_journal_entry_id: null,
      },
    ])
    mockBestInvoiceMatch.mockReturnValue(null)

    enqueue({ data: [], error: null }) // booked map
    enqueue({ data: [], error: null }) // unbooked bank-synced map
    enqueue({ data: [], error: null }) // supplier invoices pool
    enqueue({ data: [], error: null }) // external_id dedup
    enqueue({ data: inserted, error: null }) // insert
    enqueue({ data: null, error: null }) // suggestion update

    const result = await ingestTransactions(supabase as never, COMPANY_ID, USER_ID, [raw])

    expect(result.imported).toBe(1)
    expect(result.auto_matched_invoices).toBe(1)
    const txUpdates = (updates['transactions'] ?? []) as Record<string, unknown>[]
    expect(txUpdates).toEqual([{ potential_rot_rut_payout_request_id: 'rr-1' }])
    // The hint short-circuits the mapping engine: no auto-booked voucher.
    expect(mockEvaluateMappingRules).not.toHaveBeenCalled()
  })

  // -----------------------------------------------------------------------
  // 4a'. Skatteverket bundles the beslut it pays that day into ONE transfer
  //      (#2239): a row equal to the SUM of several open begäran gets no hint
  //      column (the inbox recomputes the set) but must still skip the mapping
  //      engine and drain the pool, exactly like a 1:1 hint.
  // -----------------------------------------------------------------------
  it('recognises a bundled ROT/RUT payout (sum of several begäran) without persisting a hint', async () => {
    const { supabase, enqueue, updates } = createQueueMockSupabase()
    const raw = makeRaw({ amount: 5250, description: 'Skatteverket utbetalning' })
    const inserted = makeTransaction({
      id: 'tx-skv-set',
      amount: 5250,
      currency: 'SEK',
      description: 'Skatteverket utbetalning',
      external_id: raw.external_id,
    })
    const request = (id: string, name: string, requestedTotal: number) => ({
      id,
      name,
      deduction_type: 'rot' as const,
      status: 'submitted',
      requested_total: requestedTotal,
      decided_total: null,
      settlement_journal_entry_id: null,
    })
    mockLoadOpenRotRutPayoutRequests.mockResolvedValueOnce([
      request('rr-1', 'ROT 2026-07', 3000),
      request('rr-2', 'ROT 2026-08', 2250),
    ])
    mockBestInvoiceMatch.mockReturnValue(null)

    enqueue({ data: [], error: null }) // booked map
    enqueue({ data: [], error: null }) // unbooked bank-synced map
    enqueue({ data: [], error: null }) // supplier invoices pool
    enqueue({ data: [], error: null }) // external_id dedup
    enqueue({ data: inserted, error: null }) // insert

    const result = await ingestTransactions(supabase as never, COMPANY_ID, USER_ID, [raw])

    expect(result.imported).toBe(1)
    expect(result.auto_matched_invoices).toBe(1)
    // No single begäran equals the row, so no 1:1 hint is written; the set is
    // recomputed at read time instead of persisted.
    expect(updates['transactions'] ?? []).toEqual([])
    expect(mockEvaluateMappingRules).not.toHaveBeenCalled()
  })

  // -----------------------------------------------------------------------
  // 4b. Supplier-invoice match at sync is ALWAYS a suggestion, never a hard
  //     link. Regression: a high-confidence hit used to set
  //     supplier_invoice_id directly (with no payment voucher booked) which
  //     then BLOCKED the match route (MATCH_SI_TX_ALREADY_LINKED), stranding
  //     the bank line with no path to a payment booking (June 2026
  //     incident).
  // -----------------------------------------------------------------------
  it('demotes a high-confidence supplier-invoice match to potential_supplier_invoice_id', async () => {
    const { supabase, enqueue, updates } = createQueueMockSupabase()
    const raw = makeRaw({
      date: '2026-06-08',
      amount: -29890,
      description: 'Nordljus Advo BG 0000001234567 Bg-bet. via internet',
    })
    const inserted = makeTransaction({
      id: 'tx-rd',
      amount: -29890,
      date: '2026-06-08',
      external_id: raw.external_id,
    })
    // One unpaid invoice, exact amount, tx date inside the credit window →
    // Pass-3 amount_date match at 0.85, unambiguous (previously: hard link).
    const supplierInvoice = {
      id: 'si-rd',
      status: 'registered',
      total: 29890,
      remaining_amount: 29890,
      invoice_date: '2026-06-05',
      due_date: '2026-07-05',
      payment_reference: null,
      supplier: { name: 'Nordljus Advokatbyrå AB' },
    }

    enqueue({ data: [], error: null }) // booked map
    enqueue({ data: [], error: null }) // unbooked bank-synced map
    enqueue({ data: [supplierInvoice], error: null }) // supplier invoices pool
    enqueue({ data: [], error: null }) // external_id dedup
    enqueue({ data: inserted, error: null }) // insert
    enqueue({ data: null, error: null }) // suggestion update

    const result = await ingestTransactions(supabase as never, COMPANY_ID, USER_ID, [raw])

    expect(result.imported).toBe(1)
    expect(result.auto_matched_invoices).toBe(1)
    const txUpdates = (updates['transactions'] ?? []) as Record<string, unknown>[]
    expect(txUpdates).toHaveLength(1)
    expect(txUpdates[0]).toEqual({ potential_supplier_invoice_id: 'si-rd' })
    // The hard link is reserved for completed matches (payment voucher booked).
    expect(txUpdates.some((u) => 'supplier_invoice_id' in u)).toBe(false)
  })

  // -----------------------------------------------------------------------
  // 5. Does not attempt invoice matching for expenses (amount < 0)
  // -----------------------------------------------------------------------
  it('does not attempt invoice matching for expenses', async () => {
    const { supabase, enqueue } = createQueueMockSupabase()
    const raw = makeRaw({ amount: -350 })
    const inserted = makeTransaction({
      id: 'tx-expense',
      amount: -350,
      external_id: raw.external_id,
    })

    // Booked transaction map query
    enqueue({ data: [], error: null })
    // Unbooked bank-synced transaction map query
    enqueue({ data: [], error: null })
    // Supplier invoices fetch
    enqueue({ data: [], error: null })
    // Batch external_id dedup query (no matches)
    enqueue({ data: [], error: null })
    // Insert
    enqueue({ data: inserted, error: null })

    mockEvaluateMappingRules.mockResolvedValue(makeMappingResult({ confidence: 0.5 }))

    const result = await ingestTransactions(supabase as never, COMPANY_ID, USER_ID, [raw])

    expect(result.imported).toBe(1)
    expect(result.auto_matched_invoices).toBe(0)
    expect(mockLoadInvoiceMatchPool).not.toHaveBeenCalled()
    expect(mockBestInvoiceMatch).not.toHaveBeenCalled()
  })

  // -----------------------------------------------------------------------
  // 6. Auto-categorizes when mapping confidence >= 0.8
  // -----------------------------------------------------------------------
  it('auto-categorizes when mapping confidence is at least 0.8', async () => {
    const { supabase, enqueue } = createQueueMockSupabase()
    const raw = makeRaw({ amount: -500, mcc_code: 5411, merchant_name: 'ICA' })
    const inserted = makeTransaction({
      id: 'tx-cat',
      amount: -500,
      external_id: raw.external_id,
    })
    const journalEntry = makeJournalEntry({ id: 'je-1' })

    // Booked transaction map query
    enqueue({ data: [], error: null })
    // Unbooked bank-synced transaction map query
    enqueue({ data: [], error: null })
    // Supplier invoices fetch
    enqueue({ data: [], error: null })
    // Batch external_id dedup query (no matches)
    enqueue({ data: [], error: null })
    // Insert
    enqueue({ data: inserted, error: null })
    // Update after journal entry creation
    enqueue({ data: null, error: null })

    mockEvaluateMappingRules.mockResolvedValue(
      makeMappingResult({ confidence: 0.85, requires_review: false })
    )
    mockCreateTransactionJournalEntry.mockResolvedValue(journalEntry)

    const result = await ingestTransactions(supabase as never, COMPANY_ID, USER_ID, [raw])

    expect(result.auto_categorized).toBe(1)
    expect(mockCreateTransactionJournalEntry).toHaveBeenCalledWith(
      expect.anything(),
      COMPANY_ID,
      USER_ID,
      expect.objectContaining({ id: 'tx-cat' }),
      expect.objectContaining({ confidence: 0.85 }),
      undefined,
      // The business event context of the posting port pilot: the same link
      // basis the row is stamped with.
      { businessEvent: { linkBasis: expect.objectContaining({ link_basis: 'system_derived' }) } },
    )
  })

  // -----------------------------------------------------------------------
  // 7. Skips auto-categorization when confidence < 0.8
  // -----------------------------------------------------------------------
  it('skips auto-categorization when confidence is below 0.8', async () => {
    const { supabase, enqueue } = createQueueMockSupabase()
    const raw = makeRaw({ amount: -200 })
    const inserted = makeTransaction({
      id: 'tx-lowconf',
      amount: -200,
      external_id: raw.external_id,
    })

    // Booked transaction map query
    enqueue({ data: [], error: null })
    // Unbooked bank-synced transaction map query
    enqueue({ data: [], error: null })
    // Supplier invoices fetch
    enqueue({ data: [], error: null })
    // Batch external_id dedup query (no matches)
    enqueue({ data: [], error: null })
    // Insert
    enqueue({ data: inserted, error: null })

    mockEvaluateMappingRules.mockResolvedValue(
      makeMappingResult({ confidence: 0.6 })
    )

    const result = await ingestTransactions(supabase as never, COMPANY_ID, USER_ID, [raw])

    expect(result.auto_categorized).toBe(0)
    expect(mockCreateTransactionJournalEntry).not.toHaveBeenCalled()
  })

  // -----------------------------------------------------------------------
  // 7b. Skips auto-categorization when requires_review is true
  // -----------------------------------------------------------------------
  it('skips auto-categorization when requires_review is true even if confidence is high', async () => {
    const { supabase, enqueue } = createQueueMockSupabase()
    const raw = makeRaw({ amount: -800 })
    const inserted = makeTransaction({
      id: 'tx-review',
      amount: -800,
      external_id: raw.external_id,
    })

    // Booked transaction map query
    enqueue({ data: [], error: null })
    // Unbooked bank-synced transaction map query
    enqueue({ data: [], error: null })
    // Supplier invoices fetch
    enqueue({ data: [], error: null })
    // Batch external_id dedup query (no matches)
    enqueue({ data: [], error: null })
    // Insert
    enqueue({ data: inserted, error: null })

    mockEvaluateMappingRules.mockResolvedValue(
      makeMappingResult({ confidence: 0.95, requires_review: true })
    )

    const result = await ingestTransactions(supabase as never, COMPANY_ID, USER_ID, [raw])

    expect(result.auto_categorized).toBe(0)
    expect(mockCreateTransactionJournalEntry).not.toHaveBeenCalled()
  })

  // -----------------------------------------------------------------------
  // 8. Returns correct IngestResult totals
  // -----------------------------------------------------------------------
  it('returns correct IngestResult totals', async () => {
    const { supabase, enqueue } = createQueueMockSupabase()
    const raw1 = makeRaw({ external_id: 'ext-a', amount: -100 })
    const raw2 = makeRaw({ external_id: 'ext-b', amount: -200 })

    const inserted1 = makeTransaction({ id: 'tx-a', amount: -100 })
    const inserted2 = makeTransaction({ id: 'tx-b', amount: -200 })

    // Booked transaction map query
    enqueue({ data: [], error: null })
    // Unbooked bank-synced transaction map query
    enqueue({ data: [], error: null })
    // Supplier invoices fetch
    enqueue({ data: [], error: null })
    // Batch external_id dedup query (no matches)
    enqueue({ data: [], error: null })
    // Transaction 1: insert OK
    enqueue({ data: inserted1, error: null })
    // Transaction 2: insert OK
    enqueue({ data: inserted2, error: null })

    mockEvaluateMappingRules.mockResolvedValue(makeMappingResult({ confidence: 0.5 }))

    const result = await ingestTransactions(supabase as never, COMPANY_ID, USER_ID, [raw1, raw2])

    expect(result.imported).toBe(2)
    expect(result.duplicates).toBe(0)
    expect(result.errors).toBe(0)
    expect(result.auto_categorized).toBe(0)
    expect(result.auto_matched_invoices).toBe(0)
    expect(result.transaction_ids).toEqual(['tx-a', 'tx-b'])
  })

  // -----------------------------------------------------------------------
  // 9. Handles mixed batch (new, duplicates, errors)
  // -----------------------------------------------------------------------
  it('handles a mixed batch of new transactions, duplicates, and errors', async () => {
    const { supabase, enqueue } = createQueueMockSupabase()

    const rawNew = makeRaw({ external_id: 'ext-new', amount: 3000 })
    const rawDup = makeRaw({ external_id: 'ext-dup', amount: -150 })
    const rawErr = makeRaw({ external_id: 'ext-err', amount: -75 })

    const insertedNew = makeTransaction({
      id: 'tx-new',
      amount: 3000,
      external_id: 'ext-new',
    })

    // Booked transaction map query
    enqueue({ data: [], error: null })
    // Unbooked bank-synced transaction map query
    enqueue({ data: [], error: null })
    // Supplier invoices fetch
    enqueue({ data: [], error: null })
    // Batch external_id dedup query: ext-dup already exists
    enqueue({ data: [{ external_id: 'ext-dup' }], error: null })
    // Transaction rawNew: insert OK
    enqueue({ data: insertedNew, error: null })
    // Invoice match update for income transaction
    enqueue({ data: null, error: null })
    // logMatchEvent insert (fire-and-forget)
    enqueue({ data: null, error: null })
    // rawDup: skipped (in Set): no queue entry needed
    // NOTE: auto-categorization is skipped because invoice match triggers `continue`
    // Transaction rawErr: insert fails
    enqueue({ data: null, error: { message: 'Insert failed' } })

    // Income transaction gets an invoice match
    mockBestInvoiceMatch.mockReturnValue({
      invoice: { id: 'inv-match' },
      confidence: 0.95,
      matchReason: 'Exact amount match',
    })

    // Auto-categorization with high confidence
    mockEvaluateMappingRules.mockResolvedValue(
      makeMappingResult({ confidence: 0.85 })
    )
    const journalEntry = makeJournalEntry({ id: 'je-mixed' })
    mockCreateTransactionJournalEntry.mockResolvedValue(journalEntry)

    const result = await ingestTransactions(
      supabase as never,
      COMPANY_ID,
      USER_ID,
      [rawNew, rawDup, rawErr]
    )

    expect(result.imported).toBe(1)
    expect(result.duplicates).toBe(1)
    expect(result.errors).toBe(1)
    expect(result.auto_matched_invoices).toBe(1)
    expect(result.auto_categorized).toBe(0) // Skipped: invoice match triggers continue
    expect(result.transaction_ids).toEqual(['tx-new'])
  })

  // -----------------------------------------------------------------------
  // Edge: empty input array
  // -----------------------------------------------------------------------
  it('returns zero totals for an empty input array', async () => {
    const { supabase } = createQueueMockSupabase()

    const result = await ingestTransactions(supabase as never, COMPANY_ID, USER_ID, [])

    expect(result).toEqual({
      imported: 0,
      duplicates: 0,
      duplicates_by_reason: { external_id_match: 0, content_match_booked: 0, content_match_unbooked: 0 },
      skipped: [],
      reconciled: 0,
      auto_categorized: 0,
      auto_matched_invoices: 0,
      errors: 0,
      transaction_ids: [],
      enriched_updated: 0,
    })
  })

  // -----------------------------------------------------------------------
  // Edge: invoice matching error is non-critical
  // -----------------------------------------------------------------------
  it('continues processing when invoice matching throws', async () => {
    const { supabase, enqueue } = createQueueMockSupabase()
    const raw = makeRaw({ amount: 1000 })
    const inserted = makeTransaction({ id: 'tx-inv-err', amount: 1000 })

    // Booked transaction map query
    enqueue({ data: [], error: null })
    // Unbooked bank-synced transaction map query
    enqueue({ data: [], error: null })
    // Supplier invoices fetch
    enqueue({ data: [], error: null })
    // Batch external_id dedup query (no matches)
    enqueue({ data: [], error: null })
    enqueue({ data: inserted, error: null })

    mockLoadInvoiceMatchPool.mockRejectedValueOnce(new Error('Network error'))
    // Leaves no match behind for the tests below.
    mockBestInvoiceMatch.mockReturnValue(null)
    mockEvaluateMappingRules.mockResolvedValue(makeMappingResult({ confidence: 0.5 }))

    const result = await ingestTransactions(supabase as never, COMPANY_ID, USER_ID, [raw])

    // Should still count as imported even though invoice matching failed
    expect(result.imported).toBe(1)
    expect(result.auto_matched_invoices).toBe(0)
    expect(result.errors).toBe(0)
  })

  // -----------------------------------------------------------------------
  // Edge: auto-categorization error is non-critical
  // -----------------------------------------------------------------------
  it('continues processing when auto-categorization throws', async () => {
    const { supabase, enqueue } = createQueueMockSupabase()
    const raw = makeRaw({ amount: -400 })
    const inserted = makeTransaction({ id: 'tx-cat-err', amount: -400 })

    // Booked transaction map query
    enqueue({ data: [], error: null })
    // Unbooked bank-synced transaction map query
    enqueue({ data: [], error: null })
    // Supplier invoices fetch
    enqueue({ data: [], error: null })
    // Batch external_id dedup query (no matches)
    enqueue({ data: [], error: null })
    enqueue({ data: inserted, error: null })

    mockEvaluateMappingRules.mockRejectedValue(new Error('Mapping error'))

    const result = await ingestTransactions(supabase as never, COMPANY_ID, USER_ID, [raw])

    expect(result.imported).toBe(1)
    expect(result.auto_categorized).toBe(0)
    expect(result.errors).toBe(0)
  })

  // -----------------------------------------------------------------------
  // Imports never auto-link to existing journal entries.
  // Reconciliation must be an explicit user action (manualLink / runReconciliation).
  // Regression: bank txns from 2026 were silently linked
  // to SIE-imported vouchers, surfacing them as "bokförda" without action.
  // -----------------------------------------------------------------------
  it('never auto-reconciles imported transactions to existing GL lines', async () => {
    const { supabase, enqueue } = createQueueMockSupabase()
    const raw = makeRaw({ amount: -500, external_id: 'ext-recon' })
    const inserted = makeTransaction({
      id: 'tx-recon',
      amount: -500,
      external_id: 'ext-recon',
      currency: 'SEK',
    })

    // Booked transaction map query
    enqueue({ data: [], error: null })
    // Unbooked bank-synced transaction map query
    enqueue({ data: [], error: null })
    // Supplier invoices fetch
    enqueue({ data: [], error: null })
    // Batch external_id dedup query (no matches)
    enqueue({ data: [], error: null })
    // Insert
    enqueue({ data: inserted, error: null })

    mockEvaluateMappingRules.mockResolvedValue(makeMappingResult({ confidence: 0.5 }))

    const result = await ingestTransactions(supabase as never, COMPANY_ID, USER_ID, [raw])

    expect(result.imported).toBe(1)
    expect(result.reconciled).toBe(0)
  })

  // -----------------------------------------------------------------------
  // rawInsertOnly: skips reconciliation, matching, and auto-categorization
  // -----------------------------------------------------------------------
  it('skips reconciliation, matching, and categorization when rawInsertOnly is set', async () => {
    const { supabase, enqueue } = createQueueMockSupabase()
    const raw = makeRaw({ amount: 5000, description: 'Payment received' })
    const inserted = makeTransaction({
      id: 'tx-raw',
      amount: 5000,
      external_id: raw.external_id,
    })

    // Booked transaction map query
    enqueue({ data: [], error: null })
    // Unbooked bank-synced transaction map query
    enqueue({ data: [], error: null })
    // No supplier invoices fetch (skipped by rawInsertOnly)
    // Batch external_id dedup query (no matches)
    enqueue({ data: [], error: null })
    // Insert returns the new transaction
    enqueue({ data: inserted, error: null })

    const result = await ingestTransactions(
      supabase as never, COMPANY_ID, USER_ID, [raw],
      { rawInsertOnly: true }
    )

    expect(result.imported).toBe(1)
    expect(result.reconciled).toBe(0)
    expect(result.auto_categorized).toBe(0)
    expect(result.auto_matched_invoices).toBe(0)
    // Should NOT have attempted any post-insert operations
    expect(mockLoadInvoiceMatchPool).not.toHaveBeenCalled()
    expect(mockBestInvoiceMatch).not.toHaveBeenCalled()
    expect(mockEvaluateMappingRules).not.toHaveBeenCalled()
  })

  it.each([null, { code: 'PT409', message: 'BANK_INGEST_ROUTE_CHANGED' }])('persists bank-context rows through the checked RPC and propagates its outcome', async error => {
    const { supabase, enqueue, inserts } = createQueueMockSupabase()
    const raw = makeRaw({ bank_connection_id: 'connection', import_source: 'enable_banking' })
    const bankRoute = { connectionId: 'connection', sessionId: 'session', accountUid: 'uid', currency: 'SEK',
      cashAccountId: 'cash', ledgerAccount: '1930', token: 'checked-route' }
    enqueue({ data: [] }, { data: [] }, { data: [] }, { data: cashAccountRows('cash', '1930') },
      { data: error ? null : makeTransaction({ id: 'tx-bank', cash_account_id: 'cash' }), error })
    const result = await ingestTransactions(supabase as never, COMPANY_ID, USER_ID, [raw], {
      rawInsertOnly: true, settlementAccount: '1930', bankRoute,
    })
    expect(supabase.rpc).toHaveBeenCalledWith('insert_bank_transaction', expect.objectContaining({
      p_company_id: COMPANY_ID, p_connection_id: 'connection', p_account_uid: 'uid', p_route_token: 'checked-route',
    }))
    expect(inserts.transactions).toBeUndefined()
    expect(result).toMatchObject({ imported: error ? 0 : 1, errors: error ? 1 : 0 })
    if (error) expect(result.first_error).toMatchObject(error)
  })

  it.each([
    'BANK_INGEST_CONNECTION_CHANGED',
    'BANK_INGEST_ACCOUNT_CHANGED',
    'BANK_INGEST_ROUTE_UNRESOLVED',
    'BANK_INGEST_IDENTITY_CHANGED',
    'BANK_INGEST_ROUTE_CHANGED',
  ])('stops asking the database once it refused the bank route itself (%s), and counts the rows as before', async (refusal) => {
    const { supabase, enqueue } = createQueueMockSupabase()
    const rows = ['eb_1', 'eb_2', 'eb_3'].map((external_id) =>
      makeRaw({ bank_connection_id: 'connection', import_source: 'enable_banking', external_id }))
    const bankRoute = { connectionId: 'connection', sessionId: 'session', accountUid: 'uid', currency: 'SEK',
      cashAccountId: 'cash', ledgerAccount: '1930', token: 'checked-route' }
    enqueue({ data: [] }, { data: [] }, { data: [] }, { data: cashAccountRows('cash', '1930') },
      { data: null, error: { code: 'PT409', message: refusal } })

    const result = await ingestTransactions(supabase as never, COMPANY_ID, USER_ID, rows, {
      rawInsertOnly: true, settlementAccount: '1930', bankRoute,
    })

    const insertCalls = supabase.rpc.mock.calls.filter((call) => call[0] === 'insert_bank_transaction')
    expect(insertCalls).toHaveLength(1)
    expect(result).toMatchObject({ imported: 0, errors: 3, first_error: { code: 'PT409', message: refusal } })
  })

  it('keeps asking for each row after a refusal of the row itself', async () => {
    const { supabase, enqueue } = createQueueMockSupabase()
    const rows = ['eb_1', 'eb_2'].map((external_id) =>
      makeRaw({ bank_connection_id: 'connection', import_source: 'enable_banking', external_id }))
    const bankRoute = { connectionId: 'connection', sessionId: 'session', accountUid: 'uid', currency: 'SEK',
      cashAccountId: 'cash', ledgerAccount: '1930', token: 'checked-route' }
    enqueue({ data: [] }, { data: [] }, { data: [] }, { data: cashAccountRows('cash', '1930') },
      { data: null, error: { code: 'PT409', message: 'CASH_ACCOUNT_OPERATION_BUSY' } },
      { data: makeTransaction({ id: 'tx-2', cash_account_id: 'cash' }) })

    const result = await ingestTransactions(supabase as never, COMPANY_ID, USER_ID, rows, {
      rawInsertOnly: true, settlementAccount: '1930', bankRoute,
    })

    expect(supabase.rpc.mock.calls.filter((call) => call[0] === 'insert_bank_transaction')).toHaveLength(2)
    expect(result).toMatchObject({ imported: 1, errors: 1 })
  })

  // The rules autopilot books a bank connection's rows only, after the
  // matchers and before the mapping engine, and only for a company with a
  // rule on 'auto'.
  describe('a rule that books on its own', () => {
    const bankRoute = { connectionId: 'connection', sessionId: 'session', accountUid: 'uid', currency: 'SEK',
      cashAccountId: 'cash', ledgerAccount: '1930', token: 'checked-route' }
    const syncOne = (supabase: unknown, options: Record<string, unknown>) =>
      ingestTransactions(supabase as never, COMPANY_ID, USER_ID, [makeRaw({ amount: -499, bank_connection_id: 'connection', import_source: 'enable_banking' })], options)

    it('books a synced row its auto rule earned, instead of the mapping engine', async () => {
      const { supabase, enqueue } = createQueueMockSupabase()
      // booked map, unbooked map, supplier invoices, external_id dedup, cash account, insert
      enqueue({ data: [] }, { data: [] }, { data: [] }, { data: [] }, { data: cashAccountRows('cash', '1930') },
        { data: makeTransaction({ id: 'tx-bank', amount: -499, cash_account_id: 'cash' }) })
      mockCompanyHasAutoRule.mockResolvedValueOnce(true)
      mockAutoBookByRule.mockResolvedValueOnce({ booked: true, journalEntryId: 'je-1', templateId: 'rule-1' })

      const result = await syncOne(supabase, { settlementAccount: '1930', bankRoute })

      expect(mockAutoBookByRule).toHaveBeenCalledWith(supabase, COMPANY_ID, USER_ID, expect.objectContaining({ id: 'tx-bank' }), expect.anything())
      expect(result.auto_categorized).toBe(1)
      expect(mockEvaluateMappingRules).not.toHaveBeenCalled()
    })

    it('leaves a row its rule did not book to the passes after it', async () => {
      const { supabase, enqueue } = createQueueMockSupabase()
      // booked map, unbooked map, supplier invoices, external_id dedup, cash account, insert
      enqueue({ data: [] }, { data: [] }, { data: [] }, { data: [] }, { data: cashAccountRows('cash', '1930') },
        { data: makeTransaction({ id: 'tx-bank', amount: -499, cash_account_id: 'cash' }) })
      mockCompanyHasAutoRule.mockResolvedValueOnce(true)
      mockAutoBookByRule.mockResolvedValueOnce({ booked: false, reason: 'line_amount' })
      mockEvaluateMappingRules.mockResolvedValue(makeMappingResult({ confidence: 0.5 }))

      const result = await syncOne(supabase, { settlementAccount: '1930', bankRoute })

      expect(result.auto_categorized).toBe(0)
      expect(mockEvaluateMappingRules).toHaveBeenCalled()
    })

    it('reads nothing more for a company without a rule on auto', async () => {
      const { supabase, enqueue } = createQueueMockSupabase()
      // booked map, unbooked map, supplier invoices, external_id dedup, cash account, insert
      enqueue({ data: [] }, { data: [] }, { data: [] }, { data: [] }, { data: cashAccountRows('cash', '1930') },
        { data: makeTransaction({ id: 'tx-bank', amount: -499, cash_account_id: 'cash' }) })
      mockEvaluateMappingRules.mockResolvedValue(makeMappingResult({ confidence: 0.5 }))

      await syncOne(supabase, { settlementAccount: '1930', bankRoute })

      expect(mockCompanyHasAutoRule).toHaveBeenCalledTimes(1)
      expect(mockAutoBookByRule).not.toHaveBeenCalled()
    })

    it('never books a row that did not come from a bank connection’s sync', async () => {
      const { supabase, enqueue } = createQueueMockSupabase()
      enqueue({ data: [] }, { data: [] }, { data: [] }, { data: [] },
        { data: makeTransaction({ id: 'tx-file', amount: -499 }) })
      mockEvaluateMappingRules.mockResolvedValue(makeMappingResult({ confidence: 0.5 }))

      await ingestTransactions(supabase as never, COMPANY_ID, USER_ID, [makeRaw({ amount: -499 })])

      expect(mockCompanyHasAutoRule).not.toHaveBeenCalled()
      expect(mockAutoBookByRule).not.toHaveBeenCalled()
    })
  })

  // crm#1767: a wallet with no fixed currency (PayPal, stored as SEK) sends
  // rows in each currency it holds. The SEK rows land; the others are set
  // aside and counted instead of the whole batch being refused.
  it('sets aside bank rows in another currency than the route and imports the rest', async () => {
    const { supabase, enqueue, inserts } = createQueueMockSupabase()
    const sek = makeRaw({ bank_connection_id: 'connection', import_source: 'enable_banking', external_id: 'eb_sek' })
    const usd = makeRaw({ bank_connection_id: 'connection', import_source: 'enable_banking', external_id: 'eb_usd', currency: 'USD' })
    const eur = makeRaw({ bank_connection_id: 'connection', import_source: 'enable_banking', external_id: 'eb_eur', currency: 'eur' })
    const usd2 = makeRaw({ bank_connection_id: 'connection', import_source: 'enable_banking', external_id: 'eb_usd2', currency: 'USD' })
    const bankRoute = { connectionId: 'connection', sessionId: 'session', accountUid: 'uid', currency: 'SEK',
      cashAccountId: 'cash', ledgerAccount: '1930', token: 'checked-route' }
    enqueue({ data: [] }, { data: [] }, { data: [] }, { data: cashAccountRows('cash', '1930') },
      { data: makeTransaction({ id: 'tx-sek', cash_account_id: 'cash' }) })
    const result = await ingestTransactions(supabase as never, COMPANY_ID, USER_ID, [usd, sek, eur, usd2], {
      rawInsertOnly: true, settlementAccount: '1930', bankRoute,
    })
    const insertCalls = supabase.rpc.mock.calls.filter((call) => call[0] === 'insert_bank_transaction')
    expect(insertCalls).toHaveLength(1)
    expect(insertCalls[0][1]).toMatchObject({ p_transaction: { external_id: 'eb_sek', currency: 'SEK' } })
    expect(inserts.transactions).toBeUndefined()
    expect(result).toMatchObject({ imported: 1, duplicates: 0, errors: 0, transaction_ids: ['tx-sek'] })
    expect(result.other_currency).toEqual({ USD: 2, EUR: 1 })
  })

  it('imports nothing and fails nothing when every bank row is in another currency', async () => {
    const { supabase, enqueue } = createQueueMockSupabase()
    const usd = makeRaw({ bank_connection_id: 'connection', import_source: 'enable_banking', currency: 'USD' })
    const bankRoute = { connectionId: 'connection', sessionId: 'session', accountUid: 'uid', currency: 'SEK',
      cashAccountId: 'cash', ledgerAccount: '1930', token: 'checked-route' }
    enqueue({ data: cashAccountRows('cash', '1930') })
    const result = await ingestTransactions(supabase as never, COMPANY_ID, USER_ID, [usd], {
      rawInsertOnly: true, settlementAccount: '1930', bankRoute,
    })
    expect(supabase.rpc).not.toHaveBeenCalledWith('insert_bank_transaction', expect.anything())
    expect(result).toMatchObject({ imported: 0, duplicates: 0, errors: 0, other_currency: { USD: 1 } })
  })

  it('omits other_currency when every bank row matches the route', async () => {
    const { supabase, enqueue } = createQueueMockSupabase()
    const raw = makeRaw({ bank_connection_id: 'connection', import_source: 'enable_banking', currency: 'sek' })
    const bankRoute = { connectionId: 'connection', sessionId: 'session', accountUid: 'uid', currency: 'SEK',
      cashAccountId: 'cash', ledgerAccount: '1930', token: 'checked-route' }
    enqueue({ data: [] }, { data: [] }, { data: [] }, { data: cashAccountRows('cash', '1930') },
      { data: makeTransaction({ id: 'tx-bank', cash_account_id: 'cash' }) })
    const result = await ingestTransactions(supabase as never, COMPANY_ID, USER_ID, [raw], {
      rawInsertOnly: true, settlementAccount: '1930', bankRoute,
    })
    expect(result.imported).toBe(1)
    expect(result).not.toHaveProperty('other_currency')
  })

  it.each([
    ['another connection', { bank_connection_id: 'other-connection' }, '1930'],
    ['another ledger account', { bank_connection_id: 'connection' }, '1931'],
  ] as const)('still refuses a bank batch for %s before anything is read', async (_case, rowOverrides, settlementAccount) => {
    const { supabase } = createQueueMockSupabase()
    const bankRoute = { connectionId: 'connection', sessionId: 'session', accountUid: 'uid', currency: 'SEK',
      cashAccountId: 'cash', ledgerAccount: '1930', token: 'checked-route' }
    await expect(ingestTransactions(supabase as never, COMPANY_ID, USER_ID,
      [makeRaw({ import_source: 'enable_banking', ...rowOverrides })],
      { rawInsertOnly: true, settlementAccount, bankRoute })).rejects.toThrow('Bank ingest context does not match the fetched batch')
    expect(supabase.from).not.toHaveBeenCalled()
    expect(supabase.rpc).not.toHaveBeenCalled()
  })

  // Root-cause guard, first half: every RawTransaction field reaches the
  // insert payload under its column name (the pg test follows the payload into
  // insert_bank_transaction). See tests/fixtures/full-raw-transaction.ts.
  it.each([['the checked bank RPC', true], ['a plain insert', false]] as const)(
    'puts every RawTransaction field in the insert payload (%s)',
    async (_path, viaBankRoute) => {
      const { supabase, enqueue, inserts } = createQueueMockSupabase()
      const raw = fullRawTransaction()
      const bankRoute = { connectionId: 'connection', sessionId: 'session', accountUid: 'uid', currency: 'SEK',
        cashAccountId: 'cash', ledgerAccount: '1930', token: 'checked-route' }
      enqueue({ data: [] }, { data: [] }, { data: [] })
      if (viaBankRoute) enqueue({ data: cashAccountRows('cash', '1930') })
      enqueue({ data: makeTransaction({ id: 'tx-full' }) })
      await ingestTransactions(supabase as never, COMPANY_ID, USER_ID, [raw],
        viaBankRoute ? { rawInsertOnly: true, settlementAccount: '1930', bankRoute } : { rawInsertOnly: true })

      const payload = (viaBankRoute
        ? supabase.rpc.mock.calls[0][1].p_transaction
        : inserts.transactions[0]) as Record<string, unknown>
      // `parts` is no column: the split goes to bank_transaction_parts
      // (the "Bankgirot split" tests below). stripe_managed_payments is false
      // here, the column default: only a Managed Payments row names it (its
      // own test above). was_placeholder_titled only steers the dedup bridge
      // and is never stored.
      const { description, parts: _split, stripe_managed_payments: _default, was_placeholder_titled: _dedupOnly, ...columns } = raw
      expect(payload).toMatchObject({ ...columns, original_description: description })
      expect(payload).not.toHaveProperty('was_placeholder_titled')
    },
  )

  // crm#188: two syncs of one feed overlapping (a backfill that outlived its
  // response, and the cron) insert the same stable external_ids. The loser's
  // refusal is Layer 1 settled by the unique index: a duplicate, not an error
  // that fails the whole sync before its balance refresh.
  it.each([['the checked bank RPC', true], ['a plain insert', false]] as const)(
    'counts an external_id another writer stored mid-batch as a duplicate (%s)',
    async (_path, viaBankRoute) => {
      const { supabase, enqueue } = createQueueMockSupabase()
      const raw = makeRaw({ bank_connection_id: 'connection', import_source: 'enable_banking' })
      const bankRoute = { connectionId: 'connection', sessionId: 'session', accountUid: 'uid', currency: 'SEK',
        cashAccountId: 'cash', ledgerAccount: '1930', token: 'checked-route' }
      // Booked map, unbooked map, external_id pre-fetch: not stored yet.
      enqueue({ data: [] }, { data: [] }, { data: [] })
      if (viaBankRoute) enqueue({ data: cashAccountRows('cash', '1930') })
      enqueue({ error: {
        code: '23505',
        message: 'duplicate key value violates unique constraint "idx_transactions_company_external_id"',
      } })
      const result = await ingestTransactions(supabase as never, COMPANY_ID, USER_ID, [raw],
        viaBankRoute ? { rawInsertOnly: true, settlementAccount: '1930', bankRoute } : { rawInsertOnly: true })
      expect(result).toMatchObject({ imported: 0, duplicates: 1, errors: 0, transaction_ids: [] })
      expect(result.first_error).toBeUndefined()
      // Named per row like every other skip; the stored row's id is not known
      // here (the index refused, nothing was read).
      expect(result.skipped).toEqual([{
        external_id: raw.external_id,
        reason: 'external_id_match',
        matched_external_id: raw.external_id,
        matched_transaction_id: null,
      }])
      expect(result.duplicates_by_reason).toEqual({ external_id_match: 1, content_match_booked: 0, content_match_unbooked: 0 })
    },
  )

  it('still counts a unique violation on any other constraint as an error', async () => {
    const { supabase, enqueue } = createQueueMockSupabase()
    const error = { code: '23505', message: 'duplicate key value violates unique constraint "transactions_pkey"' }
    enqueue({ data: [] }, { data: [] }, { data: [] }, { error })
    const result = await ingestTransactions(supabase as never, COMPANY_ID, USER_ID, [makeRaw()], { rawInsertOnly: true })
    expect(result).toMatchObject({ imported: 0, duplicates: 0, errors: 1 })
    expect(result.first_error).toMatchObject(error)
  })

  it('refuses a bank batch when the cash-account read fails instead of inserting null bindings', async () => {
    const { supabase, enqueue, inserts } = createQueueMockSupabase()
    enqueue({ data: [] }, { data: [] }, { data: [] }, { error: { message: 'lookup unavailable' } })
    await expect(ingestTransactions(supabase as never, COMPANY_ID, USER_ID,
      [makeRaw({ bank_connection_id: 'connection' })], {
        rawInsertOnly: true, settlementAccount: '1930', bankRoute: {
          connectionId: 'connection', sessionId: 'session', accountUid: 'uid', currency: 'SEK',
          cashAccountId: 'cash', ledgerAccount: '1930', token: 'checked-route',
        },
      })).rejects.toThrow('lookup unavailable')
    expect(inserts.transactions).toBeUndefined()
    expect(supabase.rpc).not.toHaveBeenCalled()
  })

  it('still deduplicates when rawInsertOnly is set', async () => {
    const { supabase, enqueue } = createQueueMockSupabase()
    const raw = makeRaw({ external_id: 'ext-dup-raw' })

    // Booked transaction map query
    enqueue({ data: [], error: null })
    // Unbooked bank-synced transaction map query
    enqueue({ data: [], error: null })
    // Batch external_id dedup query: already exists
    enqueue({ data: [{ external_id: 'ext-dup-raw' }], error: null })

    const result = await ingestTransactions(
      supabase as never, COMPANY_ID, USER_ID, [raw],
      { rawInsertOnly: true }
    )

    expect(result.duplicates).toBe(1)
    expect(result.imported).toBe(0)
  })

  // -----------------------------------------------------------------------
  // Content-based dedup: cross-source duplicate detection
  // -----------------------------------------------------------------------
  it('skips transactions that match already-booked ones by date+amount+description', async () => {
    const { supabase, enqueue } = createQueueMockSupabase()
    const raw = makeRaw({
      external_id: 'psd2_conn123_tx456',
      date: '2024-06-15',
      amount: -250,
    })

    // Booked transaction map returns a booked tx with same date+amount+description
    enqueue({
      data: [{ date: '2024-06-15', amount: -250, description: raw.description }],
      error: null,
    })
    // Unbooked bank-synced transaction map query
    enqueue({ data: [], error: null })
    // Supplier invoices fetch
    enqueue({ data: [], error: null })
    // Batch external_id dedup query (no match by external_id)
    enqueue({ data: [], error: null })

    const result = await ingestTransactions(supabase as never, COMPANY_ID, USER_ID, [raw])

    expect(result.duplicates).toBe(1)
    expect(result.imported).toBe(0)
  })

  it('imports transactions when booked ones have different amounts', async () => {
    const { supabase, enqueue } = createQueueMockSupabase()
    const raw = makeRaw({
      external_id: 'psd2_conn123_tx789',
      date: '2024-06-15',
      amount: -300,
    })
    const inserted = makeTransaction({ id: 'tx-new', amount: -300 })

    // Booked transaction map: same date but different amount
    enqueue({
      data: [{ date: '2024-06-15', amount: -250, description: raw.description }],
      error: null,
    })
    // Unbooked bank-synced transaction map query
    enqueue({ data: [], error: null })
    // Supplier invoices fetch
    enqueue({ data: [], error: null })
    // Batch external_id dedup query (no match)
    enqueue({ data: [], error: null })
    // Insert
    enqueue({ data: inserted, error: null })

    mockEvaluateMappingRules.mockResolvedValue(makeMappingResult({ confidence: 0.5 }))

    const result = await ingestTransactions(supabase as never, COMPANY_ID, USER_ID, [raw])

    expect(result.imported).toBe(1)
    expect(result.duplicates).toBe(0)
  })

  it('bridges the external_id scheme change: a booked OLD-scheme eb_ row is caught by content dedup on re-sync', async () => {
    // Transition scenario: an enable_banking row was imported+booked under the
    // OLD unstable scheme (eb_{iban}_{txid}). After deploy, the re-sync derives
    // a NEW content-based external_id that will NOT match by external_id, so
    // layer-1 misses. Layer 1b (booked content dedup) MUST catch it, otherwise
    // the user sees the exact duplicate the fix is meant to prevent.
    const { supabase, enqueue } = createQueueMockSupabase()
    const raw = makeRaw({
      external_id: 'eb_SE123_2024-06-15_-25000_0', // new scheme
      date: '2024-06-15',
      amount: -250,
      description: 'ICA Maxi Solna',
      import_source: 'enable_banking',
    })

    // Booked map: the SAME transaction still carries its OLD-scheme external_id
    // in the DB; dedup matches on content, not on external_id.
    enqueue({
      data: [{ date: '2024-06-15', amount: -250, description: 'ICA Maxi Solna' }],
      error: null,
    })
    // Unbooked enable_banking map: none
    enqueue({ data: [], error: null })
    // Supplier invoices fetch
    enqueue({ data: [], error: null })
    // Batch external_id dedup query: DB still holds eb_SE123_{old_txid}, so the
    // new external_id finds NO match here.
    enqueue({ data: [], error: null })

    const result = await ingestTransactions(supabase as never, COMPANY_ID, USER_ID, [raw])

    expect(result.duplicates).toBe(1)
    expect(result.imported).toBe(0)
  })

  it('dedupes against a booked row whose amount is a numeric string (PostgREST), not a number', async () => {
    // Regression: PostgREST can serialize a `numeric` column as a string
    // ("-250.00") while the incoming raw amount is a JS number (-250). Before
    // the öre-normalized dedup key these never compared equal, so content dedup
    // silently missed and the row was re-imported as a duplicate.
    const { supabase, enqueue } = createQueueMockSupabase()
    const raw = makeRaw({
      external_id: 'eb_acc_2024-06-15_-25000_0',
      date: '2024-06-15',
      amount: -250,
      description: 'ICA Maxi Solna',
    })

    // Booked map: same transaction, amount as a STRING with trailing zeros.
    enqueue({
      data: [{ date: '2024-06-15', amount: '-250.00', description: 'ICA Maxi Solna' }],
      error: null,
    })
    // Unbooked bank-synced transaction map query
    enqueue({ data: [], error: null })
    // Supplier invoices fetch
    enqueue({ data: [], error: null })
    // Batch external_id dedup query (no match by external_id: the id scheme changed)
    enqueue({ data: [], error: null })

    const result = await ingestTransactions(supabase as never, COMPANY_ID, USER_ID, [raw])

    expect(result.duplicates).toBe(1)
    expect(result.imported).toBe(0)
  })

  it('handles multiple booked transactions with same date+amount correctly', async () => {
    const { supabase, enqueue } = createQueueMockSupabase()

    // Three incoming transactions with the same date+amount
    const raw1 = makeRaw({ external_id: 'psd2_a', date: '2024-06-15', amount: -100 })
    const raw2 = makeRaw({ external_id: 'psd2_b', date: '2024-06-15', amount: -100 })
    const raw3 = makeRaw({ external_id: 'psd2_c', date: '2024-06-15', amount: -100 })

    const inserted = makeTransaction({ id: 'tx-new', amount: -100 })

    // Booked map: 2 existing booked transactions with same date+amount+description
    // So 2 of the 3 incoming should be skipped, 1 should be imported
    enqueue({
      data: [
        { date: '2024-06-15', amount: -100, description: raw1.description },
        { date: '2024-06-15', amount: -100, description: raw1.description },
      ],
      error: null,
    })
    // Unbooked bank-synced transaction map query
    enqueue({ data: [], error: null })
    // Supplier invoices fetch
    enqueue({ data: [], error: null })
    // Batch external_id dedup query (no matches for any)
    enqueue({ data: [], error: null })

    // raw1: not in external_id set → content dedup matches (bookedCount=2 -> 1)
    // raw2: not in external_id set → content dedup matches (bookedCount=1 -> 0)
    // raw3: not in external_id set → content dedup exhausted → insert
    enqueue({ data: inserted, error: null })

    mockEvaluateMappingRules.mockResolvedValue(makeMappingResult({ confidence: 0.5 }))

    const result = await ingestTransactions(supabase as never, COMPANY_ID, USER_ID, [raw1, raw2, raw3])

    expect(result.duplicates).toBe(2)
    expect(result.imported).toBe(1)
  })

  // -----------------------------------------------------------------------
  // FX rate fetching (issue #442)
  // Each non-SEK transaction must be priced at the rate of its OWN date,
  // not the import date and not a single batch-level rate.
  // -----------------------------------------------------------------------
  it('fetches an exchange rate per unique (currency, date) pair', async () => {
    const { supabase, enqueue } = createQueueMockSupabase()
    const raw1 = makeRaw({ amount: -100, currency: 'USD', date: '2026-05-07', external_id: 'usd-a' })
    const raw2 = makeRaw({ amount: -50, currency: 'USD', date: '2026-05-08', external_id: 'usd-b' })
    const raw3 = makeRaw({ amount: -200, currency: 'EUR', date: '2026-05-07', external_id: 'eur-a' })
    const raw4 = makeRaw({ amount: -300, currency: 'USD', date: '2026-05-07', external_id: 'usd-c' })

    enqueue({ data: [], error: null }) // booked map
    enqueue({ data: [], error: null }) // unbooked enable_banking map
    enqueue({ data: [], error: null }) // supplier invoices
    enqueue({ data: [], error: null }) // batch external_id dedup
    enqueue({ data: makeTransaction({ id: 'tx-1' }), error: null })
    enqueue({ data: makeTransaction({ id: 'tx-2' }), error: null })
    enqueue({ data: makeTransaction({ id: 'tx-3' }), error: null })
    enqueue({ data: makeTransaction({ id: 'tx-4' }), error: null })

    mockFetchExchangeRate.mockResolvedValue({ currency: 'USD', rate: 9.2, date: '2026-05-07' })
    mockEvaluateMappingRules.mockResolvedValue(makeMappingResult({ confidence: 0.5 }))

    await ingestTransactions(supabase as never, COMPANY_ID, USER_ID, [raw1, raw2, raw3, raw4])

    // 3 unique pairs: USD/2026-05-07, USD/2026-05-08, EUR/2026-05-07.
    // raw4 reuses USD/2026-05-07 and must NOT trigger an extra fetch.
    expect(mockFetchExchangeRate).toHaveBeenCalledTimes(3)
    const pairs = mockFetchExchangeRate.mock.calls.map(([currency, date]) => ({
      currency,
      date: (date as Date).toISOString().split('T')[0],
    }))
    expect(pairs).toContainEqual({ currency: 'USD', date: '2026-05-07' })
    expect(pairs).toContainEqual({ currency: 'USD', date: '2026-05-08' })
    expect(pairs).toContainEqual({ currency: 'EUR', date: '2026-05-07' })
  })

  it('does not fetch a rate for SEK transactions', async () => {
    const { supabase, enqueue } = createQueueMockSupabase()
    const raw = makeRaw({ amount: -100, currency: 'SEK', date: '2026-05-07' })

    enqueue({ data: [], error: null }) // booked
    enqueue({ data: [], error: null }) // unbooked
    enqueue({ data: [], error: null }) // suppliers
    enqueue({ data: [], error: null }) // dedup
    enqueue({ data: makeTransaction({ id: 'tx-sek' }), error: null })

    mockEvaluateMappingRules.mockResolvedValue(makeMappingResult({ confidence: 0.5 }))

    await ingestTransactions(supabase as never, COMPANY_ID, USER_ID, [raw])
    expect(mockFetchExchangeRate).not.toHaveBeenCalled()
  })

  it('continues normally when booked transaction map query fails', async () => {
    const { supabase, enqueue } = createQueueMockSupabase()
    const raw = makeRaw({ amount: -200 })
    const inserted = makeTransaction({ id: 'tx-mapfail', amount: -200 })

    // Booked map query throws (caught by try/catch in buildExistingTransactionMap)
    enqueue({ error: { message: 'Query failed' } })
    // Unbooked bank-synced transaction map query
    enqueue({ data: [], error: null })
    // Supplier invoices fetch
    enqueue({ data: [], error: null })
    // Batch external_id dedup query (no matches)
    enqueue({ data: [], error: null })
    // Insert
    enqueue({ data: inserted, error: null })

    mockEvaluateMappingRules.mockResolvedValue(makeMappingResult({ confidence: 0.5 }))

    const result = await ingestTransactions(supabase as never, COMPANY_ID, USER_ID, [raw])

    expect(result.imported).toBe(1)
    expect(result.duplicates).toBe(0)
  })

  // -----------------------------------------------------------------------
  // Twin cash accounts: a broken reconnect left two cash_accounts rows for one
  // physical bank account (same IBAN + currency). The account guard compares
  // the physical account, not the row id, so a stored row on one twin dedups an
  // incoming row on the other.
  // -----------------------------------------------------------------------
  describe('account guard across twin cash accounts', () => {
    const IBAN = 'SE4550000000058398257466'
    const twin = (iban: string | null, currency = 'SEK') => [
      { id: 'acct-A', ledger_account: '1930', iban, currency },
    ]
    const storedOnA = (overrides: Record<string, unknown> = {}) => ({
      id: 'tx-stored',
      date: '2026-06-24', amount: -520,
      original_description: 'Hotel expense', description: 'Hotel expense',
      import_source: 'enable_banking', bank_connection_id: 'conn-1',
      cash_account_id: 'acct-A', currency: 'SEK',
      external_id: 'old_format_id',
      ...overrides,
    })
    const incomingOnB = (overrides: Record<string, unknown> = {}) =>
      makeRaw({
        date: '2026-06-24', amount: -520, description: 'Hotel expense',
        external_id: 'eb_acctB_2026-06-24_-52000_0', import_source: 'enable_banking',
        ...overrides,
      })

    it('dedups an incoming row against a stored row on the IBAN twin', async () => {
      const { supabase, enqueue } = createQueueMockSupabase()
      enqueue({ data: [storedOnA()], error: null }) // booked map: row on twin A
      enqueue({ data: [], error: null }) // unbooked map
      enqueue({ data: [], error: null }) // supplier invoices
      enqueue({ data: [], error: null }) // external_id dedup
      enqueue({ data: cashAccountRows('acct-B', '1931', IBAN, twin(IBAN)), error: null })

      const result = await ingestTransactions(supabase as never, COMPANY_ID, USER_ID, [incomingOnB()], {
        settlementAccount: '1931',
      })

      expect(result.duplicates).toBe(1)
      expect(result.imported).toBe(0)
    })

    it('keeps counting semantics: one stored twin row consumes exactly one incoming row', async () => {
      const { supabase, enqueue } = createQueueMockSupabase()
      const rows = [
        incomingOnB({ external_id: 'eb_acctB_0' }),
        incomingOnB({ external_id: 'eb_acctB_1' }),
      ]
      enqueue({ data: [storedOnA()], error: null }) // booked map
      enqueue({ data: [], error: null }) // unbooked map
      enqueue({ data: [], error: null }) // supplier invoices
      enqueue({ data: [], error: null }) // external_id dedup
      enqueue({ data: cashAccountRows('acct-B', '1931', IBAN, twin(IBAN)), error: null })
      enqueue({ data: makeTransaction({ id: 'tx-new', amount: -520 }), error: null }) // insert
      mockEvaluateMappingRules.mockResolvedValue(makeMappingResult({ confidence: 0.5 }))

      const result = await ingestTransactions(supabase as never, COMPANY_ID, USER_ID, rows, {
        settlementAccount: '1931',
      })

      expect(result.duplicates).toBe(1)
      expect(result.imported).toBe(1)
    })

    it.each([
      ['a different IBAN', twin('SE3550000000054910000003')],
      ['no IBAN (manual, CSV or kassa row)', twin(null)],
      ['the same IBAN in another currency', twin(IBAN, 'EUR')],
    ])('still imports when the stored row sits on a row with %s', async (_label, otherRows) => {
      const { supabase, enqueue } = createQueueMockSupabase()
      // currency null on the stored row so only the ACCOUNT guard can reject.
      enqueue({ data: [storedOnA({ currency: null })], error: null }) // booked map
      enqueue({ data: [], error: null }) // unbooked map
      enqueue({ data: [], error: null }) // supplier invoices
      enqueue({ data: [], error: null }) // external_id dedup
      enqueue({ data: cashAccountRows('acct-B', '1931', IBAN, otherRows), error: null })
      enqueue({ data: makeTransaction({ id: 'tx-new', amount: -520 }), error: null }) // insert
      mockEvaluateMappingRules.mockResolvedValue(makeMappingResult({ confidence: 0.5 }))

      const result = await ingestTransactions(supabase as never, COMPANY_ID, USER_ID, [incomingOnB()], {
        settlementAccount: '1931',
      })

      expect(result.duplicates).toBe(0)
      expect(result.imported).toBe(1)
    })

    it('does not match two rows that BOTH lack an IBAN', async () => {
      const { supabase, enqueue } = createQueueMockSupabase()
      enqueue({ data: [storedOnA({ currency: null })], error: null }) // booked map
      enqueue({ data: [], error: null }) // unbooked map
      enqueue({ data: [], error: null }) // supplier invoices
      enqueue({ data: [], error: null }) // external_id dedup
      enqueue({ data: cashAccountRows('acct-B', '1931', null, twin(null)), error: null })
      enqueue({ data: makeTransaction({ id: 'tx-new', amount: -520 }), error: null }) // insert
      mockEvaluateMappingRules.mockResolvedValue(makeMappingResult({ confidence: 0.5 }))

      const result = await ingestTransactions(supabase as never, COMPANY_ID, USER_ID, [incomingOnB()], {
        settlementAccount: '1931',
      })

      expect(result.duplicates).toBe(0)
      expect(result.imported).toBe(1)
    })
  })

  // -----------------------------------------------------------------------
  // Open Payments re-read: the bank enriches once a day, the sync re-reads a
  // 7-day window, so a stored row comes back richer and is UPDATED instead of
  // only skipped (gap 2 of the Open Payments granularity work).
  // -----------------------------------------------------------------------
  describe('update on re-read (Open Payments enrichment)', () => {
    const NOW = '2026-10-13T05:00:00.000Z'
    const storedIncome = (overrides: Partial<ReturnType<typeof makeTransaction>> = {}) =>
      makeTransaction({
        id: 'tx-stored', external_id: 'eb_SE1_2026-10-12_125000_0', date: '2026-10-12', amount: 1250, currency: 'SEK',
        description: 'Bg-inbetalning', original_description: 'Bg-inbetalning', merchant_name: null, reference: null,
        import_source: 'open_payments', bank_connection_id: 'conn-1', is_enriched: false, ...overrides,
      })
    const rereadIncome = (overrides: Partial<RawTransaction> = {}) =>
      makeRaw({
        external_id: 'eb_SE1_2026-10-12_125000_0', date: '2026-10-12', amount: 1250, description: 'Bg-inbetalning', import_source: 'open_payments',
        bank_connection_id: 'conn-1', reference: '1001000000017', merchant_name: 'Kund AB', counterparty_account: '5050-1055',
        counterparty_org_number: '5560160680', balance_after: 20500.5, is_enriched: true, ...overrides,
      })

    describe('enrichmentPatch', () => {
      it('takes the reference when it differs, the counterparty and end-to-end id only where the row has none, and never the identity or booking fields', () => {
        const stored = storedIncome({ counterparty_account: 'kept-account', journal_entry_id: 'je-1', title_edited_at: '2026-10-12T10:00:00Z' })
        const { patch, keysChanged } = enrichmentPatch(stored, rereadIncome({ amount: 999, date: '2026-10-11', description: 'Other', end_to_end_id: 'E2E-1', mcc_code: 5411 }), NOW)
        expect(patch).toEqual({
          reference: '1001000000017', merchant_name: 'Kund AB', counterparty_org_number: '5560160680', end_to_end_id: 'E2E-1', mcc_code: 5411,
          balance_after: 20500.5, is_enriched: true, enriched_at: NOW,
        })
        expect(keysChanged).toBe(true)
        for (const never of ['amount', 'date', 'description', 'original_description', 'title_edited_at', 'journal_entry_id', 'invoice_id', 'supplier_invoice_id', 'is_ignored', 'category', 'counterparty_account']) {
          expect(patch).not.toHaveProperty(never)
        }
      })

      it('is null when the re-read brings nothing richer, and a flag or balance alone changes no matching key', () => {
        const stored = storedIncome({ reference: '1001000000017', merchant_name: 'Kund AB', counterparty_account: '5050-1055', counterparty_org_number: '5560160680', balance_after: 20500.5, is_enriched: true, enriched_at: '2026-10-12T04:00:00Z' })
        expect(enrichmentPatch(stored, rereadIncome(), NOW)).toEqual({ patch: null, keysChanged: false })
        // The same reference with a blank incoming one, or the same amounts as PostgREST numeric strings: nothing to say.
        expect(enrichmentPatch({ ...stored, balance_after: '20500.50' as unknown as number }, rereadIncome({ reference: '  ' }), NOW).patch).toBeNull()
        const flagOnly = enrichmentPatch(storedIncome({ reference: '1001000000017', merchant_name: 'Kund AB', counterparty_account: '5050-1055', counterparty_org_number: '5560160680' }), rereadIncome(), NOW)
        expect(flagOnly).toEqual({ patch: { balance_after: 20500.5, is_enriched: true, enriched_at: NOW }, keysChanged: false })
        // An enriched row never becomes unenriched again.
        expect(enrichmentPatch(storedIncome({ is_enriched: true, reference: '1001000000017', merchant_name: 'Kund AB', counterparty_account: '5050-1055', counterparty_org_number: '5560160680', balance_after: 20500.5 }), rereadIncome({ is_enriched: false }), NOW).patch).toBeNull()
      })

      it('takes the payee the enriched re-read names over the payment type the first read put there, and the IBAN it adds (PH 196)', () => {
        // The bank's first read of a foreign payment names only the payment
        // type, in every text field; its daily enrichment adds the payee.
        const stored = storedIncome({
          amount: -5000, description: 'UTLANDSBETALNING', original_description: 'UTLANDSBETALNING',
          merchant_name: 'UTLANDSBETALNING', reference: 'UTLANDSBETALNING', counterparty_iban: null, is_enriched: null,
          journal_entry_id: 'je-1',
        })
        const reread = makeRaw({
          external_id: stored.external_id!, date: '2026-10-12', amount: -5000, description: 'UTLANDSBETALNING', import_source: 'open_payments',
          bank_connection_id: 'conn-1', merchant_name: 'Payee AS', reference: 'UTLANDSBETALNING', counterparty_iban: 'NO9386011117947',
        })
        const { patch, keysChanged } = enrichmentPatch(stored, reread, NOW)
        expect(patch).toEqual({ merchant_name: 'Payee AS', counterparty_iban: 'NO9386011117947' })
        expect(keysChanged).toBe(true)
        // The bank text and the booking stay as they were.
        expect(patch).not.toHaveProperty('description')
        expect(patch).not.toHaveProperty('journal_entry_id')
      })

      it('keeps a name another feed stored: an Open Payments re-read never replaces an Enable Banking payee with its own word', () => {
        const stored = storedIncome({ import_source: 'enable_banking', merchant_name: 'Payee AS', reference: '1001000000017', counterparty_account: '5050-1055', counterparty_org_number: '5560160680', balance_after: 20500.5, is_enriched: true })
        expect(enrichmentPatch(stored, rereadIncome({ merchant_name: 'UTLANDSBETALNING' }), NOW).patch).toBeNull()
        // Where that feed stored no name, the re-read fills it.
        expect(enrichmentPatch({ ...stored, merchant_name: null }, rereadIncome({ merchant_name: 'Kund AB' }), NOW).patch).toEqual({ merchant_name: 'Kund AB' })
      })

      it('leaves the stored name when the re-read sends none or the same one', () => {
        const stored = storedIncome({ merchant_name: 'Kund AB', reference: '1001000000017', counterparty_account: '5050-1055', counterparty_org_number: '5560160680', balance_after: 20500.5, is_enriched: true })
        expect(enrichmentPatch(stored, rereadIncome({ merchant_name: undefined }), NOW).patch).toBeNull()
        expect(enrichmentPatch(stored, rereadIncome({ merchant_name: '  ' }), NOW).patch).toBeNull()
        expect(enrichmentPatch(stored, rereadIncome({ merchant_name: ' Kund AB ' }), NOW).patch).toBeNull()
      })

      it('stores a foreign purchase\'s instructed amount and currency, and the bank\'s rate only on a SEK account', () => {
        const sek = makeTransaction({ id: 'tx-sek', currency: 'SEK', amount: -125.5, exchange_rate: null, import_source: 'open_payments' })
        const purchase = makeRaw({ currency: 'SEK', amount: -125.5, import_source: 'open_payments', instructed_amount: -11.9, instructed_currency: 'eur', exchange_rate: 11.26 })
        expect(enrichmentPatch(sek, purchase, NOW)).toEqual({ patch: { instructed_amount: -11.9, instructed_currency: 'EUR', exchange_rate: 11.26 }, keysChanged: false })
        // The row in the account currency: no instructed amount, whatever the bank attached.
        expect(enrichmentPatch(sek, makeRaw({ currency: 'SEK', amount: -125.5, import_source: 'open_payments', instructed_amount: -125.5, instructed_currency: 'SEK', exchange_rate: 1 }), NOW).patch).toBeNull()
        // A foreign-currency account keeps the Riksbanken SEK rate in exchange_rate.
        const eur = makeTransaction({ id: 'tx-eur', currency: 'EUR', amount: -40, exchange_rate: 11.3, amount_sek: -452, import_source: 'open_payments' })
        expect(enrichmentPatch(eur, makeRaw({ currency: 'EUR', amount: -40, import_source: 'open_payments', instructed_amount: -44.1, instructed_currency: 'USD', exchange_rate: 0.907 }), NOW)).toEqual({ patch: { instructed_amount: -44.1, instructed_currency: 'USD' }, keysChanged: false })
      })
    })

    it('updates a stored unbooked row with the new reference and payer, counts it, and runs the customer invoice pass on it', async () => {
      const { supabase, enqueue, updates, inserts } = createQueueMockSupabase()
      const raw = rereadIncome()
      const stored = storedIncome()
      mockBestInvoiceMatch.mockReturnValueOnce({ invoice: { id: 'inv-1001' }, confidence: 0.99, matchReason: 'OCR-referens matchar fakturanummer 1001' })
      enqueue({ data: [] }, { data: [] }) // booked map, unbooked map
      enqueue({ data: [] }) // supplier invoices
      enqueue({ data: [{ id: stored.id, external_id: raw.external_id }] }) // external_id dedup: stored
      enqueue({ data: [stored] }) // the stored rows of the Open Payments re-read
      enqueue({ data: null }) // the enrichment update
      enqueue({ data: null }, { data: null }) // suggestion update, match log

      const result = await ingestTransactions(supabase as never, COMPANY_ID, USER_ID, [raw])

      expect(result).toMatchObject({ imported: 0, duplicates: 1, errors: 0, enriched_updated: 1, auto_matched_invoices: 1 })
      expect(result.skipped).toEqual([{ external_id: raw.external_id, reason: 'external_id_match', matched_external_id: raw.external_id, matched_transaction_id: 'tx-stored' }])
      expect(updates['transactions']).toEqual([
        { reference: '1001000000017', merchant_name: 'Kund AB', counterparty_account: '5050-1055', counterparty_org_number: '5560160680', balance_after: 20500.5, is_enriched: true, enriched_at: expect.any(String) },
        { potential_invoice_id: 'inv-1001' },
      ])
      // The pass scored the stored row as it now reads: with the reference.
      expect(mockBestInvoiceMatch.mock.calls[0][0]).toMatchObject({ id: 'tx-stored', reference: '1001000000017', amount: 1250 })
      expect(inserts['payment_match_log']).toEqual([expect.objectContaining({ action: 'auto_suggested', invoice_id: 'inv-1001', match_confidence: 0.99 })])
      expect(mockEvaluateMappingRules).not.toHaveBeenCalled()
    })

    it('still imports the batch when the stored rows of the re-read cannot be read, leaves those rows as stored and logs it', async () => {
      const { supabase, enqueue, updates, inserts } = createQueueMockSupabase()
      ingestLogs.length = 0
      const stored = storedIncome()
      const fresh = makeRaw({ date: '2026-10-12', amount: -300, description: 'Kortköp', import_source: 'open_payments', bank_connection_id: 'conn-1' })
      enqueue({ data: [] }, { data: [] }) // booked map, unbooked map
      enqueue({ data: [] }) // supplier invoices
      enqueue({ data: [{ id: stored.id, external_id: stored.external_id }] }) // external_id dedup: the re-read is stored
      enqueue({ data: null, error: { message: 'Request-URI Too Large' } }) // the stored rows of the re-read: refused
      enqueue({ data: makeTransaction({ id: 'tx-fresh', amount: -300 }) }) // insert of the new row
      mockEvaluateMappingRules.mockResolvedValue(makeMappingResult({ confidence: 0.5 }))

      const result = await ingestTransactions(supabase as never, COMPANY_ID, USER_ID, [rereadIncome(), fresh])

      expect(result).toMatchObject({ imported: 1, duplicates: 1, errors: 0, enriched_updated: 0, transaction_ids: ['tx-fresh'] })
      expect(inserts['transactions']).toHaveLength(1)
      expect(updates['transactions']).toBeUndefined()
      expect(ingestLogs).toContainEqual(expect.objectContaining({
        level: 'warn',
        msg: 'stored rows of the re-read unreadable: the re-read rows stay as stored',
        storedIds: 1,
      }))
    })

    it('keeps the hint a row already carries unless the re-read brings a reference match', async () => {
      const { supabase, enqueue, updates } = createQueueMockSupabase()
      const stored = storedIncome({ potential_invoice_id: 'inv-old' })
      mockBestInvoiceMatch.mockReturnValueOnce({ invoice: { id: 'inv-other' }, confidence: 0.8, matchReason: 'Exakt belopp' })
      enqueue({ data: [] }, { data: [] }, { data: [] }, { data: [{ id: stored.id, external_id: stored.external_id }] }, { data: [stored] }, { data: null })
      const result = await ingestTransactions(supabase as never, COMPANY_ID, USER_ID, [rereadIncome()])
      expect(result).toMatchObject({ enriched_updated: 1, auto_matched_invoices: 0 })
      expect(updates['transactions']).toHaveLength(1)
      expect(updates['transactions'][0]).not.toHaveProperty('potential_invoice_id')
    })

    it('gives a booked row only the enrichable fields: never its amount, text or journal link, and no suggestion pass', async () => {
      const { supabase, enqueue, updates } = createQueueMockSupabase()
      const raw = rereadIncome({ amount: 1250 })
      const stored = storedIncome({ journal_entry_id: 'je-1', title_edited_at: '2026-10-12T10:00:00Z', description: 'Min titel' })
      enqueue({ data: [] }, { data: [] }, { data: [] }, { data: [{ id: stored.id, external_id: raw.external_id }] }, { data: [stored] }, { data: null })

      const result = await ingestTransactions(supabase as never, COMPANY_ID, USER_ID, [raw])

      expect(result).toMatchObject({ duplicates: 1, enriched_updated: 1, auto_matched_invoices: 0 })
      expect(updates['transactions']).toEqual([
        { reference: '1001000000017', merchant_name: 'Kund AB', counterparty_account: '5050-1055', counterparty_org_number: '5560160680', balance_after: 20500.5, is_enriched: true, enriched_at: expect.any(String) },
      ])
      expect(mockLoadInvoiceMatchPool).not.toHaveBeenCalled()
      expect(mockBestInvoiceMatch).not.toHaveBeenCalled()
    })

    it('books the debit of an executed payment order once the re-read brings the end-to-end id', async () => {
      const { supabase, enqueue, updates } = createQueueMockSupabase()
      const stored = arcimDebit({ external_id: 'eb_SE1_2026-10-13_-1000_0', potential_supplier_invoice_id: null, reference: null })
      const raw = makeRaw({
        external_id: 'eb_SE1_2026-10-13_-1000_0', date: '2026-10-13', amount: -10, description: 'EXEMPEL SYSTEMS BG 0000055778815',
        import_source: 'open_payments', end_to_end_id: ARCIM.endToEndId, is_enriched: true,
      })
      mockLoadOpenPaymentOrders.mockResolvedValueOnce([arcimOrder()])
      mockSettleOrderWithDebit.mockResolvedValueOnce({ ok: true, journalEntryId: 'je-1', orderLinked: true, linkedBy: 'trigger' })
      enqueue({ data: [] }, { data: [] }, { data: [] }, { data: [{ id: stored.id, external_id: raw.external_id }] }, { data: [stored] }, { data: null })

      const result = await ingestTransactions(supabase as never, COMPANY_ID, USER_ID, [raw])

      expect(updates['transactions']).toEqual([{ end_to_end_id: ARCIM.endToEndId, is_enriched: true, enriched_at: expect.any(String) }])
      expect(mockSettleOrderWithDebit).toHaveBeenCalledTimes(1)
      expect(mockSettleOrderWithDebit.mock.calls[0][1]).toMatchObject({ order: { id: ARCIM.orderId }, transaction: { id: ARCIM.transactionId }, basis: 'end_to_end_id' })
      expect(result).toMatchObject({ imported: 0, duplicates: 1, enriched_updated: 1, auto_matched_invoices: 1 })
    })

    it('leaves an Enable Banking duplicate exactly as before: no read of the stored row, no update', async () => {
      const { supabase, enqueue, updates } = createQueueMockSupabase()
      const raw = rereadIncome({ import_source: 'enable_banking' })
      enqueue({ data: [] }, { data: [] }, { data: [] }, { data: [{ id: 'tx-stored', external_id: raw.external_id }] })
      enqueue({ data: [storedIncome()] }) // a sentinel nothing should consume

      const result = await ingestTransactions(supabase as never, COMPANY_ID, USER_ID, [raw])

      expect(result).toMatchObject({ imported: 0, duplicates: 1, enriched_updated: 0 })
      expect(updates['transactions']).toBeUndefined()
      // booked map, unbooked map, supplier invoices, external_id dedup: nothing more.
      expect(supabase.from).toHaveBeenCalledTimes(4)
    })

    it('writes nothing when the re-read brings nothing richer, and a viewer\'s raw import updates without the passes', async () => {
      const same = createQueueMockSupabase()
      const stored = storedIncome({ reference: '1001000000017', merchant_name: 'Kund AB', counterparty_account: '5050-1055', counterparty_org_number: '5560160680', balance_after: 20500.5, is_enriched: true })
      same.enqueue({ data: [] }, { data: [] }, { data: [] }, { data: [{ id: stored.id, external_id: stored.external_id }] }, { data: [stored] })
      const unchanged = await ingestTransactions(same.supabase as never, COMPANY_ID, USER_ID, [rereadIncome()])
      expect(unchanged).toMatchObject({ duplicates: 1, enriched_updated: 0 })
      expect(same.updates['transactions']).toBeUndefined()

      const viewer = createQueueMockSupabase()
      viewer.enqueue({ data: [] }, { data: [] }, { data: [{ id: 'tx-stored', external_id: 'eb_SE1_2026-10-12_125000_0' }] }, { data: [storedIncome()] }, { data: null })
      const raw = await ingestTransactions(viewer.supabase as never, COMPANY_ID, USER_ID, [rereadIncome()], { rawInsertOnly: true })
      expect(raw).toMatchObject({ duplicates: 1, enriched_updated: 1 })
      expect(viewer.updates['transactions']).toHaveLength(1)
      expect(mockBestInvoiceMatch).not.toHaveBeenCalled()
    })

    it('never fails the batch on an update that is refused: the row stays as it was, the next row is unaffected', async () => {
      const { supabase, enqueue, updates } = createQueueMockSupabase()
      const stored = storedIncome()
      const fresh = makeRaw({ import_source: 'open_payments', amount: -80, external_id: 'eb_SE1_2026-10-12_-8000_0', date: '2026-10-12' })
      enqueue({ data: [] }, { data: [] }, { data: [] }, { data: [{ id: stored.id, external_id: stored.external_id }] }, { data: [stored] })
      enqueue({ error: { message: 'row locked' } }) // the enrichment update refused
      enqueue({ data: makeTransaction({ id: 'tx-new', external_id: fresh.external_id, amount: -80 }) }) // the fresh row inserts
      mockEvaluateMappingRules.mockResolvedValue(makeMappingResult({ confidence: 0.5 }))

      const result = await ingestTransactions(supabase as never, COMPANY_ID, USER_ID, [rereadIncome(), fresh])

      expect(result).toMatchObject({ imported: 1, duplicates: 1, errors: 0, enriched_updated: 0, transaction_ids: ['tx-new'] })
      expect(updates['transactions']).toHaveLength(1)
      expect(mockBestInvoiceMatch).not.toHaveBeenCalled()
    })
  })

  // -----------------------------------------------------------------------
  // The Bankgirot split (bank_transaction_parts): one part per payer of a
  // deposit or payee of a payout, stored beside the row with the invoice
  // ingest suggests for each (gap 1 of the Open Payments granularity work).
  // -----------------------------------------------------------------------
  describe('the Bankgirot split (bank_transaction_parts)', () => {
    const kundAb = makeCustomer({ id: 'cust-kund', name: 'Kund AB', org_number: '5560160680' })
    // OCR references: the invoice number's digits plus a Luhn check digit (1001 -> 10017).
    const invoice1001 = { ...makeInvoice({ id: 'inv-1001', invoice_number: '1001', status: 'sent', total: 500, remaining_amount: 500, customer_id: kundAb.id }), customer: kundAb }
    const invoice1002 = { ...makeInvoice({ id: 'inv-1002', invoice_number: '1002', status: 'sent', total: 1000, remaining_amount: 1000, customer_id: kundAb.id }), customer: kundAb }
    const part = (overrides: Partial<BankTransactionPartInput> = {}): BankTransactionPartInput => ({
      amount: 500, currency: 'SEK', counterparty_name: 'Kund AB', counterparty_org_number: '5560160680', counterparty_account: '5050-1055',
      reference: null, invoice_numbers: [], message: null, provider_part_id: null, ...overrides,
    })
    const twoParts = () => [part({ amount: 500, reference: '10017', provider_part_id: 'P1' }), part({ amount: 1000, invoice_numbers: ['1002'], provider_part_id: 'P2' })]
    const splitDeposit = (overrides: Partial<RawTransaction> = {}) =>
      makeRaw({ import_source: 'open_payments', bank_connection_id: 'conn-1', amount: 1500, date: '2026-10-12', description: 'Bg-inbetalning', parts: twoParts(), ...overrides })
    const storedRow = (partsOf: { id: string; amount: number }, overrides: Partial<ReturnType<typeof makeTransaction>> = {}) =>
      makeTransaction({
        id: partsOf.id, external_id: `eb_SE1_2026-10-12_${partsOf.amount * 100}_0`, date: '2026-10-12', amount: partsOf.amount, currency: 'SEK',
        description: 'Bg-inbetalning', original_description: 'Bg-inbetalning', merchant_name: 'Kund AB', reference: null, counterparty_account: '5050-1055',
        counterparty_org_number: '5560160680', balance_after: 20500.5, import_source: 'open_payments', bank_connection_id: 'conn-1', is_enriched: true, ...overrides,
      })
    const storedPartRow = (seq: number, amount: number, extra: Record<string, unknown>) =>
      expect.objectContaining({ company_id: COMPANY_ID, transaction_id: 'tx-split', seq, amount, currency: 'SEK', counterparty_name: 'Kund AB', counterparty_org_number: '5560160680', ...extra })

    it('stores the parts of a deposit on insert with the invoice behind each, marks the complete split and skips the single-invoice pass', async () => {
      const { supabase, enqueue, inserts, updates } = createQueueMockSupabase()
      const raw = splitDeposit()
      mockLoadInvoiceMatchPool.mockResolvedValueOnce({ invoices: [invoice1001, invoice1002] })
      enqueue({ data: [] }, { data: [] }, { data: [] }, { data: [] }) // booked map, unbooked map, supplier invoices, external_id dedup
      enqueue({ data: makeTransaction({ id: 'tx-split', external_id: raw.external_id, amount: 1500, potential_invoice_id: null }) }) // insert
      enqueue({ data: null }, { data: null }) // parts: delete, insert
      enqueue({ data: null }, { data: null }) // the split marker, the match log

      const result = await ingestTransactions(supabase as never, COMPANY_ID, USER_ID, [raw])

      expect(result).toMatchObject({ imported: 1, errors: 0, auto_matched_invoices: 1, transaction_ids: ['tx-split'] })
      expect(inserts['bank_transaction_parts']).toEqual([[
        storedPartRow(1, 500, { reference: '10017', invoice_numbers: [], provider_part_id: 'P1', suggested_invoice_id: 'inv-1001', suggested_supplier_invoice_id: null, suggestion_reason: 'ocr_exact' }),
        storedPartRow(2, 1000, { reference: null, invoice_numbers: ['1002'], provider_part_id: 'P2', suggested_invoice_id: 'inv-1002', suggested_supplier_invoice_id: null, suggestion_reason: 'invoice_number' }),
      ]])
      expect(updates['transactions']).toEqual([
        { potential_match_method: 'bankgiro_split', potential_match_confidence: 0.95, potential_invoice_id: null, potential_supplier_invoice_id: null },
      ])
      expect(inserts['payment_match_log']).toEqual([expect.objectContaining({
        action: 'auto_suggested', match_method: 'bankgiro_split', match_confidence: 0.95,
        new_state: { allocations: [{ seq: 1, amount: 500, invoice_id: 'inv-1001' }, { seq: 2, amount: 1000, invoice_id: 'inv-1002' }] },
      })])
      // The row is explained by its parts: no single-invoice hint, no auto-categorisation.
      expect(mockBestInvoiceMatch).not.toHaveBeenCalled()
      expect(mockEvaluateMappingRules).not.toHaveBeenCalled()
    })

    it('books a complete split whose every part names its invoice by OCR, where the company switched auto-booking on (crm#2226)', async () => {
      const { supabase, enqueue } = createQueueMockSupabase()
      const raw = splitDeposit({ parts: [part({ amount: 500, reference: '10017', provider_part_id: 'P1' }), part({ amount: 1000, reference: '10025', provider_part_id: 'P2' })] })
      mockLoadInvoiceMatchPool.mockResolvedValueOnce({ invoices: [invoice1001, invoice1002] })
      mockReadAutoBook.mockResolvedValue(true)
      mockAutoBookSplit.mockResolvedValueOnce({ ok: true, journalEntryId: 'je-split' })
      enqueue({ data: [] }, { data: [] }, { data: [] }, { data: [] }) // booked map, unbooked map, supplier invoices, external_id dedup
      enqueue({ data: makeTransaction({ id: 'tx-split', external_id: raw.external_id, amount: 1500, potential_invoice_id: null }) }) // insert
      enqueue({ data: null }, { data: null }) // parts: delete, insert
      enqueue({ data: null }, { data: null }) // the split marker, the match log

      const result = await ingestTransactions(supabase as never, COMPANY_ID, USER_ID, [raw])

      expect(result).toMatchObject({ imported: 1, errors: 0, auto_matched_invoices: 1, auto_booked_payments: 1 })
      expect(mockAutoBookSplit).toHaveBeenCalledWith(
        expect.objectContaining({ companyId: COMPANY_ID, userId: USER_ID }),
        'tx-split',
        [
          { invoice_id: 'inv-1001', amount: 500 },
          { invoice_id: 'inv-1002', amount: 1000 },
        ],
      )
      expect(mockBestInvoiceMatch).not.toHaveBeenCalled()

      // A part named in a message, not by OCR: the split stays a suggestion.
      const mixed = createQueueMockSupabase()
      mockLoadInvoiceMatchPool.mockResolvedValueOnce({ invoices: [invoice1001, invoice1002] })
      mixed.enqueue({ data: [] }, { data: [] }, { data: [] }, { data: [] })
      mixed.enqueue({ data: makeTransaction({ id: 'tx-split', external_id: raw.external_id, amount: 1500, potential_invoice_id: null }) })
      mixed.enqueue({ data: null }, { data: null }, { data: null }, { data: null })
      const suggested = await ingestTransactions(mixed.supabase as never, COMPANY_ID, USER_ID, [splitDeposit()])
      expect(suggested).toMatchObject({ imported: 1, auto_matched_invoices: 1 })
      expect(suggested.auto_booked_payments).toBeUndefined()
      expect(mockAutoBookSplit).toHaveBeenCalledTimes(1)
    })

    it('stores a single part without a split marker and keeps the single-invoice path, and the parts of a payout against the supplier pool', async () => {
      const { supabase, enqueue, inserts, updates } = createQueueMockSupabase()
      const raw = splitDeposit({ amount: 500, parts: [part({ amount: 500, reference: '10017' })] })
      mockLoadInvoiceMatchPool.mockResolvedValueOnce({ invoices: [invoice1001] })
      mockBestInvoiceMatch.mockReturnValueOnce({ invoice: { id: 'inv-1001' }, confidence: 0.99, matchReason: 'OCR-referens matchar fakturanummer 1001' })
      enqueue({ data: [] }, { data: [] }, { data: [] }, { data: [] })
      enqueue({ data: makeTransaction({ id: 'tx-split', external_id: raw.external_id, amount: 500 }) })
      enqueue({ data: null }, { data: null }) // parts: delete, insert
      enqueue({ data: null }, { data: null }) // the single hint, its match log

      const result = await ingestTransactions(supabase as never, COMPANY_ID, USER_ID, [raw])

      expect(result).toMatchObject({ imported: 1, auto_matched_invoices: 1 })
      expect(inserts['bank_transaction_parts']).toEqual([[storedPartRow(1, 500, { suggested_invoice_id: 'inv-1001', suggestion_reason: 'ocr_exact' })]])
      expect(updates['transactions']).toEqual([{ potential_invoice_id: 'inv-1001' }])
      expect(mockBestInvoiceMatch).toHaveBeenCalledTimes(1)

      // A payout: the parts resolve against the batch's open supplier invoices.
      const supplier = makeSupplier({ id: 'sup-1', name: 'Tele2 Sverige AB', bankgiro: '5020-3103' })
      const supplierInvoice = makeSupplierInvoice({ id: 'si-1', supplier_id: 'sup-1', payment_reference: '4711000000009', total: 1200, remaining_amount: 1200, supplier })
      const other = makeSupplierInvoice({ id: 'si-2', supplier_id: 'sup-1', supplier_invoice_number: 'INV-9', total: 300, remaining_amount: 300, supplier })
      const payout = createQueueMockSupabase()
      const debit = splitDeposit({ amount: -1500, parts: [
        part({ amount: -1200, reference: '4711000000009', counterparty_name: 'TELE2', counterparty_account: '5020-3103' }),
        part({ amount: -300, invoice_numbers: ['INV-9'], counterparty_name: 'TELE2', counterparty_account: '5020-3103' }),
      ] })
      payout.enqueue({ data: [] }, { data: [] }, { data: [supplierInvoice, other] }, { data: [] })
      payout.enqueue({ data: makeTransaction({ id: 'tx-split', external_id: debit.external_id, amount: -1500 }) })
      payout.enqueue({ data: null }, { data: null }, { data: null }, { data: null })
      const debited = await ingestTransactions(payout.supabase as never, COMPANY_ID, USER_ID, [debit])
      expect(debited).toMatchObject({ imported: 1, auto_matched_invoices: 1 })
      expect(payout.inserts['bank_transaction_parts']).toEqual([[
        storedPartRow(1, -1200, { counterparty_name: 'TELE2', suggested_supplier_invoice_id: 'si-1', suggested_invoice_id: null, suggestion_reason: 'ocr_exact' }),
        storedPartRow(2, -300, { counterparty_name: 'TELE2', suggested_supplier_invoice_id: 'si-2', suggested_invoice_id: null, suggestion_reason: 'invoice_number' }),
      ]])
      expect(payout.updates['transactions']).toEqual([
        { potential_match_method: 'bankgiro_split', potential_match_confidence: 0.95, potential_invoice_id: null, potential_supplier_invoice_id: null },
      ])
      expect(mockLoadInvoiceMatchPool).toHaveBeenCalledTimes(1)
    })

    it('suggests a supplier invoice a person has turned down for the row for none of its parts on a re-read', async () => {
      const supplier = makeSupplier({ id: 'sup-1', name: 'Tele2 Sverige AB', bankgiro: '5020-3103' })
      const turnedDown = makeSupplierInvoice({ id: 'si-1', supplier_id: 'sup-1', supplier_invoice_number: 'INV-8', total: 1200, remaining_amount: 1200, supplier })
      const other = makeSupplierInvoice({ id: 'si-2', supplier_id: 'sup-1', supplier_invoice_number: 'INV-9', total: 300, remaining_amount: 300, supplier })
      const raw = splitDeposit({ amount: -1500, parts: [
        part({ amount: -1200, invoice_numbers: ['INV-8'], counterparty_name: 'TELE2', counterparty_account: '5020-3103' }),
        part({ amount: -300, invoice_numbers: ['INV-9'], counterparty_name: 'TELE2', counterparty_account: '5020-3103' }),
      ] })
      const stored = storedRow({ id: 'tx-split', amount: -1500 }, { external_id: raw.external_id })
      const { supabase, enqueue, inserts, updates } = createQueueMockSupabase()
      enqueue({ data: [] }, { data: [] }, { data: [turnedDown, other] }, { data: [{ id: stored.id, external_id: raw.external_id }] }, { data: [stored] })
      // What a person has turned down for the row.
      enqueue({ data: [{ transaction_id: 'tx-split', supplier_invoice_id: 'si-1', previous_state: { potential_supplier_invoice_id: 'si-1' } }] })
      enqueue({ data: null }, { data: null }) // parts: delete, insert

      const result = await ingestTransactions(supabase as never, COMPANY_ID, USER_ID, [raw])

      expect(result).toMatchObject({ imported: 0, duplicates: 1, errors: 0, auto_matched_invoices: 0 })
      expect(inserts['bank_transaction_parts']).toEqual([[
        storedPartRow(1, -1200, { counterparty_name: 'TELE2', suggested_supplier_invoice_id: null, suggestion_reason: null }),
        storedPartRow(2, -300, { counterparty_name: 'TELE2', suggested_supplier_invoice_id: 'si-2', suggestion_reason: 'invoice_number' }),
      ]])
      // One part is left without an invoice: the split does not explain the row.
      expect(updates['transactions']).toBeUndefined()
    })

    it('replaces the parts on an Open Payments re-read, clears the single hint the split contradicts, and never reads a split for an Enable Banking row', async () => {
      const { supabase, enqueue, inserts, updates } = createQueueMockSupabase()
      const raw = splitDeposit()
      // Already enriched: the re-read changes nothing on the row itself, only the split.
      const stored = storedRow({ id: 'tx-split', amount: 1500 }, { external_id: raw.external_id, potential_invoice_id: 'inv-1001' })
      mockLoadInvoiceMatchPool.mockResolvedValueOnce({ invoices: [invoice1001, invoice1002] })
      enqueue({ data: [] }, { data: [] }, { data: [] }, { data: [{ id: stored.id, external_id: raw.external_id }] }, { data: [stored] })
      enqueue({ data: null }, { data: null }) // parts: delete, insert
      enqueue({ data: null }, { data: null }) // the split marker, the match log

      const result = await ingestTransactions(supabase as never, COMPANY_ID, USER_ID, [raw])

      expect(result).toMatchObject({ imported: 0, duplicates: 1, errors: 0, enriched_updated: 0, auto_matched_invoices: 1 })
      expect(inserts['bank_transaction_parts']![0]).toHaveLength(2)
      expect(updates['transactions']).toEqual([
        { potential_match_method: 'bankgiro_split', potential_match_confidence: 0.95, potential_invoice_id: null, potential_supplier_invoice_id: null },
      ])
      expect(mockBestInvoiceMatch).not.toHaveBeenCalled()

      const eb = createQueueMockSupabase()
      const ebRaw = splitDeposit({ import_source: 'enable_banking' })
      eb.enqueue({ data: [] }, { data: [] }, { data: [] }, { data: [] })
      eb.enqueue({ data: makeTransaction({ id: 'tx-eb', external_id: ebRaw.external_id, amount: 1500 }) })
      mockEvaluateMappingRules.mockResolvedValue(makeMappingResult({ confidence: 0.5 }))
      const ebResult = await ingestTransactions(eb.supabase as never, COMPANY_ID, USER_ID, [ebRaw])
      expect(ebResult).toMatchObject({ imported: 1, auto_matched_invoices: 0 })
      expect(eb.inserts['bank_transaction_parts']).toBeUndefined()
      expect(eb.updates['transactions']).toBeUndefined()
    })

    it('stores a booked row\'s parts unsuggested and without a marker, and drops a stale marker when the split no longer explains the row', async () => {
      const { supabase, enqueue, inserts, updates } = createQueueMockSupabase()
      const raw = splitDeposit()
      const booked = storedRow({ id: 'tx-split', amount: 1500 }, { external_id: raw.external_id, journal_entry_id: 'je-1' })
      enqueue({ data: [] }, { data: [] }, { data: [] }, { data: [{ id: booked.id, external_id: raw.external_id }] }, { data: [booked] })
      enqueue({ data: null }, { data: null }) // parts: delete, insert

      const result = await ingestTransactions(supabase as never, COMPANY_ID, USER_ID, [raw])

      expect(result).toMatchObject({ duplicates: 1, enriched_updated: 0, auto_matched_invoices: 0 })
      expect(inserts['bank_transaction_parts']).toEqual([[
        storedPartRow(1, 500, { suggested_invoice_id: null, suggested_supplier_invoice_id: null, suggestion_reason: null }),
        storedPartRow(2, 1000, { suggested_invoice_id: null, suggested_supplier_invoice_id: null, suggestion_reason: null }),
      ]])
      expect(updates['transactions']).toBeUndefined()
      expect(mockLoadInvoiceMatchPool).not.toHaveBeenCalled()

      // Invoice 1002 got paid another way: the second part finds nothing, the
      // row's marker goes, the parts stay (one unsuggested).
      const stale = createQueueMockSupabase()
      const marked = storedRow({ id: 'tx-split', amount: 1500 }, { external_id: raw.external_id, potential_match_method: 'bankgiro_split', potential_match_confidence: 0.95 })
      mockLoadInvoiceMatchPool.mockResolvedValueOnce({ invoices: [invoice1001] })
      stale.enqueue({ data: [] }, { data: [] }, { data: [] }, { data: [{ id: marked.id, external_id: raw.external_id }] }, { data: [marked] })
      stale.enqueue({ data: null }, { data: null }, { data: null }) // parts: delete, insert; the marker cleared
      const staleResult = await ingestTransactions(stale.supabase as never, COMPANY_ID, USER_ID, [raw])
      expect(staleResult).toMatchObject({ duplicates: 1, auto_matched_invoices: 0 })
      expect((stale.inserts['bank_transaction_parts']![0] as unknown[])[1]).toEqual(expect.objectContaining({ seq: 2, suggested_invoice_id: null }))
      expect(stale.updates['transactions']).toEqual([{ potential_match_method: null, potential_match_confidence: null }])
      expect(mockBestInvoiceMatch).not.toHaveBeenCalled()
    })

    it('never fails the batch on a refused parts write: the row is imported and gets the single-invoice pass', async () => {
      const { supabase, enqueue, inserts } = createQueueMockSupabase()
      const raw = splitDeposit()
      mockLoadInvoiceMatchPool.mockResolvedValueOnce({ invoices: [invoice1001, invoice1002] })
      enqueue({ data: [] }, { data: [] }, { data: [] }, { data: [] })
      enqueue({ data: makeTransaction({ id: 'tx-split', external_id: raw.external_id, amount: 1500 }) })
      enqueue({ error: { message: 'permission denied' } }) // the parts delete refused
      mockEvaluateMappingRules.mockResolvedValue(makeMappingResult({ confidence: 0.5 }))

      const result = await ingestTransactions(supabase as never, COMPANY_ID, USER_ID, [raw])

      expect(result).toMatchObject({ imported: 1, errors: 0, auto_matched_invoices: 0, transaction_ids: ['tx-split'] })
      expect(inserts['bank_transaction_parts']).toBeUndefined()
      expect(mockBestInvoiceMatch).toHaveBeenCalledTimes(1)
    })
  })
})

// The active company is one per user, shared by every tab. The insert policy
// on transactions admits a row only in the session's active company
// (company_id = current_active_company_id() AND current_user_can_write(),
// migration 20260702093000), so after a switch in another tab every row left
// in a dashboard import is refused with the database's 42501.
describe('ingestTransactions: the active company switched in another tab mid-batch', () => {
  const refusedByPolicy = { code: '42501', message: 'new row violates row-level security policy for table "transactions"' }
  const fourRows = () => [-100, -200, -300, -400].map((amount) => makeRaw({ amount }))

  beforeEach(() => {
    vi.clearAllMocks()
    mockReadAutoBook.mockResolvedValue(false)
  })

  it('stops at the first refused row for a session that asked to: the rows left are neither imported nor errors', async () => {
    const { supabase, enqueue, inserts } = createQueueMockSupabase()
    enqueue({ data: [] }, { data: [] }, { data: [] }) // booked map, unbooked map, external_id pre-fetch
    enqueue({ data: makeTransaction({ id: 'tx-1' }) }) // the first row goes in
    enqueue({ error: refusedByPolicy }) // the switch: the second row is refused

    const result = await ingestTransactions(supabase as never, COMPANY_ID, USER_ID, fourRows(), {
      rawInsertOnly: true,
      stopAtCompanySwitch: true,
    })

    expect(result).toMatchObject({ imported: 1, errors: 0, transaction_ids: ['tx-1'], rows_left_at_company_switch: 3 })
    expect(result.first_error).toBeUndefined()
    // The third and fourth rows were never tried.
    expect(inserts.transactions).toHaveLength(2)
  })

  it('counts each refused row as an error, as before, for a caller that did not ask to stop', async () => {
    const { supabase, enqueue, inserts } = createQueueMockSupabase()
    enqueue({ data: [] }, { data: [] }, { data: [] })
    enqueue({ data: makeTransaction({ id: 'tx-1' }) })
    enqueue({ error: refusedByPolicy }, { error: refusedByPolicy }, { error: refusedByPolicy })

    const result = await ingestTransactions(supabase as never, COMPANY_ID, USER_ID, fourRows(), { rawInsertOnly: true })

    expect(result).toMatchObject({ imported: 1, errors: 3 })
    expect(result.rows_left_at_company_switch).toBeUndefined()
    expect(result.first_error).toMatchObject(refusedByPolicy)
    expect(inserts.transactions).toHaveLength(4)
  })

  it('still counts a row refused for its own reason and goes on', async () => {
    const { supabase, enqueue, inserts } = createQueueMockSupabase()
    const ownReason = { code: '23514', message: 'new row for relation "transactions" violates check constraint' }
    enqueue({ data: [] }, { data: [] }, { data: [] })
    enqueue({ error: ownReason })
    enqueue({ data: makeTransaction({ id: 'tx-2' }) }, { data: makeTransaction({ id: 'tx-3' }) }, { data: makeTransaction({ id: 'tx-4' }) })

    const result = await ingestTransactions(supabase as never, COMPANY_ID, USER_ID, fourRows(), {
      rawInsertOnly: true,
      stopAtCompanySwitch: true,
    })

    expect(result).toMatchObject({ imported: 3, errors: 1, transaction_ids: ['tx-2', 'tx-3', 'tx-4'] })
    expect(result.rows_left_at_company_switch).toBeUndefined()
    expect(inserts.transactions).toHaveLength(4)
  })
})
