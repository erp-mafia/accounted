/**
 * Settlement-account resolution coverage for the agent/MCP match-transaction-
 * to-invoice commit path (`commitMatchTransactionInvoice` in
 * lib/pending-operations/commit.ts).
 *
 * This path books the customer-payment verifikat exactly like the dashboard's
 * POST /api/transactions/[id]/match-invoice route, and previously shared the
 * same gap: the bank leg was unconditionally hardcoded to 1930 instead of
 * being resolved from the matched transaction's own cash_account_id. Mirrors
 * the fix and the regression tests added to that route's test suite.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { eventBus } from '@/lib/events/bus'
import { createQueuedMockSupabase } from '@/tests/helpers'
import type { PendingOperation } from '@/types'

// Nothing stands unlinked in these tests: unlinked-verifikat.test.ts covers the check itself.
vi.mock('@/lib/invoices/unlinked-verifikat', () => ({ unlinkedVerifikatRefusal: vi.fn(async () => null) }))

const mockCreatePaymentEntry = vi.fn()
const mockCreateCashEntry = vi.fn()
vi.mock('@/lib/bookkeeping/invoice-entries', async () => {
  const actual = await vi.importActual<typeof import('@/lib/bookkeeping/invoice-entries')>(
    '@/lib/bookkeeping/invoice-entries',
  )
  return {
    ...actual,
    createInvoicePaymentJournalEntry: (...args: unknown[]) => mockCreatePaymentEntry(...args),
    createInvoiceCashEntry: (...args: unknown[]) => mockCreateCashEntry(...args),
  }
})

// The accrual branch books via findFiscalPeriod + createJournalEntry with
// lines from the shared buildInvoicePaymentClearingLines helper (parity with
// the dashboard/v1 routes); the settlement account shows up as the bank leg's
// account_number.
const mockFindFiscalPeriod = vi.fn()
const mockCreateJournalEntry = vi.fn()
vi.mock('@/lib/bookkeeping/engine', async () => {
  const actual = await vi.importActual<typeof import('@/lib/bookkeeping/engine')>(
    '@/lib/bookkeeping/engine',
  )
  return {
    ...actual,
    findFiscalPeriod: (...args: unknown[]) => mockFindFiscalPeriod(...args),
    createJournalEntry: (...args: unknown[]) => mockCreateJournalEntry(...args),
  }
})

// Riksbanken lookup for cross-currency parity tests: mocked so no network or
// DB call happens; per-test mockResolvedValue supplies the rate.
const mockFetchExchangeRate = vi.fn()
vi.mock('@/lib/currency/riksbanken', async () => {
  const actual = await vi.importActual<typeof import('@/lib/currency/riksbanken')>(
    '@/lib/currency/riksbanken',
  )
  return {
    ...actual,
    fetchExchangeRate: (...args: unknown[]) => mockFetchExchangeRate(...args),
  }
})

// Issue #1259: settling the invoice retires the suggestion pointers at it.
// Mocked so it consumes no slot in the queued Supabase mock; the helper's own
// query shape is pinned by lib/invoices/__tests__/clear-settled-invoice-suggestions.test.ts.
const { mockClearSuggestions } = vi.hoisted(() => ({ mockClearSuggestions: vi.fn() }))
vi.mock('@/lib/invoices/clear-settled-invoice-suggestions', () => ({
  clearSettledInvoiceSuggestions: mockClearSuggestions,
}))

// The soft-duplicate guard runs before the storno (issue #2294). Mocked clean
// so it consumes no slot in the queued Supabase mock; its behaviour is pinned
// by match-transaction-invoice-duplicate-guard.test.ts.
vi.mock('@/lib/invoices/duplicate-payment-detection', () => ({
  detectDuplicatePaymentVoucher: vi.fn(async () => null),
  detectExplainingVoucherSetForTransaction: vi.fn(async () => null),
}))

// Open: the gate has its own suites (is-booked.test.ts, and every shape on real
// Postgres in tests/pg/customer-bank-match-doors.pg.test.ts). Mocked with the
// chart check so neither consumes a slot in the queued Supabase mock.
vi.mock('@/lib/transactions/is-booked', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/transactions/is-booked')>()),
  decideBankRowRebooking: vi.fn(async () => ({ outcome: 'open' })),
}))
vi.mock('@/lib/bookkeeping/account-validation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/bookkeeping/account-validation')>()),
  findUnresolvableAccounts: vi.fn(async () => []),
}))
// No invoice here needs its sale booked first; that rule has its own suites.
vi.mock('@/lib/invoices/sale-first', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/invoices/sale-first')>()),
  planSaleBeforeSettlement: vi.fn(async () => ({ ok: true, required: false })),
}))

import { commitPendingOperation } from '../commit'

function makePendingOp(overrides: Partial<PendingOperation>): PendingOperation {
  return {
    id: 'op-1',
    user_id: 'user-1',
    company_id: 'company-1',
    operation_type: 'match_transaction_invoice',
    status: 'pending',
    title: 'test',
    params: {},
    preview_data: {},
    result_data: null,
    actor_type: 'user',
    actor_id: null,
    actor_label: null,
    risk_level: 'medium',
    created_at: '2026-05-03T00:00:00Z',
    resolved_at: null,
    updated_at: '2026-05-03T00:00:00Z',
    ...overrides,
  } as PendingOperation
}

beforeEach(() => {
  vi.clearAllMocks()
  eventBus.clear()
  mockCreatePaymentEntry.mockResolvedValue({ id: 'je-1' })
  mockCreateCashEntry.mockResolvedValue({ id: 'je-1' })
  mockFindFiscalPeriod.mockResolvedValue('fp-1')
  mockCreateJournalEntry.mockResolvedValue({ id: 'je-1' })
})

describe('commitPendingOperation: match_transaction_invoice settlement account resolution', () => {
  it('rejects a credit note before creating a payment journal entry', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({
      data: {
        id: 'tx-1',
        company_id: 'company-1',
        amount: 12500,
        currency: 'SEK',
        date: '2026-05-12',
        invoice_id: null,
        journal_entry_id: null,
      },
      error: null,
    }) // transaction fetch
    enqueue({
      data: {
        id: 'credit-1',
        invoice_number: 'KR-F-2026001',
        status: 'sent',
        total: -12500,
        credited_invoice_id: 'inv-1',
      },
      error: null,
    }) // invoice fetch
    enqueue({ data: [], error: null }) // hard-duplicate check
    enqueue({ data: null, error: null }) // dispatcher pending_operations update

    const op = makePendingOp({ params: { transaction_id: 'tx-1', invoice_id: 'credit-1' } })
    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).toBe('rejected')
    expect(result.http_status).toBe(409)
    expect(mockCreatePaymentEntry).not.toHaveBeenCalled()
    expect(mockCreateCashEntry).not.toHaveBeenCalled()
  })

  it('a bank account in another currency is refused with its own message, not a server error', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({
      data: { id: 'tx-1', company_id: 'company-1', amount: 100, amount_sek: 1150, exchange_rate: 11.5, currency: 'EUR', date: '2026-05-12', invoice_id: null, journal_entry_id: null, cash_account_id: 'ca-1930' },
      error: null,
    }) // transaction fetch
    enqueue({
      data: { id: 'inv-1', invoice_number: 'F-2026001', status: 'sent', total: 100, remaining_amount: 100, paid_amount: 0, currency: 'EUR', exchange_rate: 11.5, journal_entry_id: 'je-sent', customer: { name: 'Test AB' } },
      error: null,
    }) // invoice fetch
    enqueue({ data: [], error: null }) // hard-duplicate check
    enqueue({ data: { accounting_method: 'accrual', entity_type: 'aktiebolag' }, error: null }) // settings
    enqueue({ data: { ledger_account: '1930', currency: 'SEK' }, error: null }) // cash_accounts lookup
    enqueue({ data: null, error: null }) // dispatcher pending_operations update

    const op = makePendingOp({ params: { transaction_id: 'tx-1', invoice_id: 'inv-1' } })
    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.http_status).toBe(409)
    expect(result.error).toContain('valuta')
    expect(mockCreateJournalEntry).not.toHaveBeenCalled()
  })

  it('credits the payment JE to the transaction\'s own linked cash account, not a hardcoded 1930', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    const matchedHandler = vi.fn()
    eventBus.on('invoice.match_confirmed', matchedHandler)
    const paidHandler = vi.fn()
    eventBus.on('invoice.paid', paidHandler)
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({
      data: {
        id: 'tx-1',
        company_id: 'company-1',
        amount: 12500,
        currency: 'SEK',
        date: '2026-05-12',
        invoice_id: null,
        journal_entry_id: null,
        cash_account_id: 'ca-1940',
      },
      error: null,
    }) // transaction fetch
    enqueue({
      data: {
        id: 'inv-1',
        invoice_number: 'F-2026001',
        status: 'sent',
        total: 12500,
        remaining_amount: 12500,
        paid_amount: 0,
        currency: 'SEK',
        exchange_rate: null,
        journal_entry_id: null,
        customer: { name: 'Test AB' },
      },
      error: null,
    }) // invoice fetch
    enqueue({ data: [], error: null }) // hard-duplicate check
    enqueue({ data: { accounting_method: 'accrual', entity_type: 'aktiebolag' }, error: null }) // settings
    enqueue({ data: { ledger_account: '1940', currency: 'SEK' }, error: null }) // cash_accounts lookup
    enqueue({ data: [{ id: 'tx-1' }], error: null }) // row claim
    enqueue({ data: [{ id: 'inv-1' }], error: null }) // invoice CAS update
    enqueue({ data: { id: 'ip-1' }, error: null }) // invoice_payments insert
    enqueue({ data: null, error: null }) // dispatcher pending_operations update

    const op = makePendingOp({ params: { transaction_id: 'tx-1', invoice_id: 'inv-1' } })
    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).toBe('committed')
    expect(mockCreateJournalEntry).toHaveBeenCalledWith(
      expect.anything(),
      'company-1',
      'user-1',
      expect.objectContaining({
        source_type: 'invoice_paid',
        source_id: 'inv-1',
        entry_date: '2026-05-12',
        lines: expect.arrayContaining([
          expect.objectContaining({ account_number: '1940', debit_amount: 12500 }),
          expect.objectContaining({ account_number: '1510', credit_amount: 12500 }),
        ]),
      }),
      undefined,
      undefined,
    )
    expect(mockCreateCashEntry).not.toHaveBeenCalled()
    const invoiceUpdate = findCalls('invoices', 'update').at(-1)?.[0]
    expect(invoiceUpdate).toMatchObject({ paid_at: '2026-05-12T12:00:00Z' })
    // No residual: the applied amount IS the cash received (#2250).
    expect(findCalls('invoice_payments', 'insert').at(-1)?.[0]).toMatchObject({
      invoice_id: 'inv-1',
      transaction_id: 'tx-1',
      payment_date: '2026-05-12',
      amount: 12500,
      currency: 'SEK',
      journal_entry_id: 'je-1',
    })
    expect(matchedHandler).toHaveBeenCalledWith(
      expect.objectContaining({
        invoice: expect.objectContaining({
          status: 'paid',
          paid_at: '2026-05-12T12:00:00Z',
          paid_amount: 12500,
          remaining_amount: 0,
        }),
        transaction: expect.objectContaining({
          invoice_id: 'inv-1',
          journal_entry_id: 'je-1',
        }),
      }),
    )
    // The agent-approved match settled the invoice in full: invoice.paid
    // fires once, exactly as on the dashboard and v1 match routes.
    expect(paidHandler).toHaveBeenCalledTimes(1)
    expect(paidHandler).toHaveBeenCalledWith({
      invoice: expect.objectContaining({ id: 'inv-1', status: 'paid', remaining_amount: 0 }),
      paymentAmount: 12500,
      paymentDate: '2026-05-12',
      userId: 'user-1',
      companyId: 'company-1',
    })
    // Issue #1259: the invoice is settled, so every OTHER transaction still
    // carrying a suggestion pointer at it is retired; this op's own row is
    // cleared by the link update.
    expect(mockClearSuggestions).toHaveBeenCalledTimes(1)
    expect(mockClearSuggestions).toHaveBeenCalledWith(supabase, 'company-1', 'invoice', 'inv-1', {
      exceptTransactionId: 'tx-1',
    })
  })

  it('leaves the suggestions alone on a partial payment: the invoice is still matchable', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    const matchedHandler = vi.fn()
    eventBus.on('invoice.match_confirmed', matchedHandler)
    const paidHandler = vi.fn()
    eventBus.on('invoice.paid', paidHandler)
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({
      data: {
        id: 'tx-1',
        company_id: 'company-1',
        amount: 5000,
        currency: 'SEK',
        date: '2026-05-12',
        invoice_id: null,
        journal_entry_id: null,
        cash_account_id: null,
      },
      error: null,
    }) // transaction fetch
    enqueue({
      data: {
        id: 'inv-1',
        invoice_number: 'F-2026001',
        status: 'sent',
        total: 12500,
        remaining_amount: 12500,
        paid_amount: 0,
        currency: 'SEK',
        exchange_rate: null,
        journal_entry_id: null,
        customer: { name: 'Test AB' },
      },
      error: null,
    }) // invoice fetch
    enqueue({ data: [], error: null }) // hard-duplicate check
    enqueue({ data: { accounting_method: 'accrual', entity_type: 'aktiebolag' }, error: null }) // settings
    enqueue({ data: [], error: null }) // resolveSettlementAccount: no enabled cash accounts -> 1930
    enqueue({ data: [{ id: 'tx-1' }], error: null }) // row claim
    enqueue({ data: [{ id: 'inv-1' }], error: null }) // invoice CAS update
    enqueue({ data: { id: 'ip-1' }, error: null }) // invoice_payments insert
    enqueue({ data: null, error: null }) // dispatcher pending_operations update

    const op = makePendingOp({ params: { transaction_id: 'tx-1', invoice_id: 'inv-1' } })
    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).toBe('committed')
    expect(result.data).toMatchObject({ invoice_status: 'partially_paid' })
    expect(mockClearSuggestions).not.toHaveBeenCalled()
    // Money is still owed: the match is confirmed, the invoice is not paid.
    expect(matchedHandler).toHaveBeenCalledTimes(1)
    expect(paidHandler).not.toHaveBeenCalled()
  })

  it('defaults to 1930 when the transaction has no linked cash account', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({
      data: {
        id: 'tx-1',
        company_id: 'company-1',
        amount: 12500,
        currency: 'SEK',
        date: '2026-05-12',
        invoice_id: null,
        journal_entry_id: null,
        cash_account_id: null,
      },
      error: null,
    }) // transaction fetch
    enqueue({
      data: {
        id: 'inv-1',
        invoice_number: 'F-2026001',
        status: 'sent',
        total: 12500,
        remaining_amount: 12500,
        paid_amount: 0,
        currency: 'SEK',
        exchange_rate: null,
        journal_entry_id: null,
        customer: { name: 'Test AB' },
      },
      error: null,
    }) // invoice fetch
    enqueue({ data: [], error: null }) // hard-duplicate check
    enqueue({ data: { accounting_method: 'accrual', entity_type: 'aktiebolag' }, error: null }) // settings
    // With cash_account_id null, resolveSettlementAccount lists the company's
    // enabled cash accounts for the currency (issue #1722); no rows here, so
    // it keeps the 1930 fallback.
    enqueue({ data: [], error: null }) // resolveSettlementAccount: no enabled cash accounts
    enqueue({ data: [{ id: 'tx-1' }], error: null }) // row claim
    enqueue({ data: [{ id: 'inv-1' }], error: null }) // invoice CAS update
    enqueue({ data: { id: 'ip-1' }, error: null }) // invoice_payments insert
    enqueue({ data: null, error: null }) // dispatcher pending_operations update

    const op = makePendingOp({ params: { transaction_id: 'tx-1', invoice_id: 'inv-1' } })
    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).toBe('committed')
    expect(mockCreateJournalEntry).toHaveBeenCalledWith(
      expect.anything(),
      'company-1',
      'user-1',
      expect.objectContaining({
        lines: expect.arrayContaining([
          expect.objectContaining({ account_number: '1930', debit_amount: 12500 }),
          expect.objectContaining({ account_number: '1510', credit_amount: 12500 }),
        ]),
      }),
      undefined,
      undefined,
    )
  })

  it('rejects the operation (mutates nothing) when the cash_accounts lookup errors', async () => {
    // Regression: an explicit cash_account_id almost certainly resolves to a
    // non-1930 account, so a transient lookup failure must not silently
    // degrade to 1930 -- the same misbooking risk this fix exists to close,
    // just triggered by infra flakiness instead of a stale setting.
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({
      data: {
        id: 'tx-1',
        company_id: 'company-1',
        amount: 12500,
        currency: 'SEK',
        date: '2026-05-12',
        invoice_id: null,
        journal_entry_id: null,
        cash_account_id: 'ca-broken',
      },
      error: null,
    }) // transaction fetch
    enqueue({
      data: {
        id: 'inv-1',
        invoice_number: 'F-2026001',
        status: 'sent',
        total: 12500,
        remaining_amount: 12500,
        paid_amount: 0,
        currency: 'SEK',
        exchange_rate: null,
        journal_entry_id: null,
        customer: { name: 'Test AB' },
      },
      error: null,
    }) // invoice fetch
    enqueue({ data: [], error: null }) // hard-duplicate check
    enqueue({ data: { accounting_method: 'accrual', entity_type: 'aktiebolag' }, error: null }) // settings
    enqueue({ data: null, error: { message: 'connection reset' } }) // cash_accounts lookup errors
    enqueue({ data: null, error: null }) // dispatcher marks the op 'rejected'

    const op = makePendingOp({ params: { transaction_id: 'tx-1', invoice_id: 'inv-1' } })
    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).toBe('failed')
    expect(mockCreatePaymentEntry).not.toHaveBeenCalled()
    expect(mockCreateCashEntry).not.toHaveBeenCalled()
  })

  it('settles a whole-krona payment of an öre-carrying invoice in full (3740 absorbs the residual)', async () => {
    // gnubok_feedback 2026-07-24: a bank tx exactly matching the invoice's
    // rounded "Att betala" was rejected as MATCH_AMOUNT_EXCEEDS_REMAINING
    // because this path called planInvoicePayment without absorbOreRounding.
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({
      data: {
        id: 'tx-1',
        company_id: 'company-1',
        amount: 12500,
        currency: 'SEK',
        date: '2026-05-12',
        invoice_id: null,
        journal_entry_id: null,
        cash_account_id: null,
      },
      error: null,
    }) // transaction fetch
    enqueue({
      data: {
        id: 'inv-1',
        invoice_number: 'F-2026001',
        status: 'sent',
        total: 12499.63,
        remaining_amount: 12499.63,
        paid_amount: 0,
        currency: 'SEK',
        exchange_rate: null,
        journal_entry_id: null,
        customer: { name: 'Test AB' },
      },
      error: null,
    }) // invoice fetch
    enqueue({ data: [], error: null }) // hard-duplicate check
    enqueue({ data: { accounting_method: 'accrual', entity_type: 'aktiebolag' }, error: null }) // settings
    enqueue({ data: [], error: null }) // resolveSettlementAccount: no enabled cash accounts -> 1930
    enqueue({ data: [{ id: 'tx-1' }], error: null }) // row claim
    enqueue({ data: [{ id: 'inv-1' }], error: null }) // invoice CAS update
    enqueue({ data: { id: 'ip-1' }, error: null }) // invoice_payments insert
    enqueue({ data: null, error: null }) // dispatcher pending_operations update

    const op = makePendingOp({ params: { transaction_id: 'tx-1', invoice_id: 'inv-1' } })
    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).toBe('committed')
    expect(mockCreateJournalEntry).toHaveBeenCalledWith(
      expect.anything(),
      'company-1',
      'user-1',
      expect.objectContaining({
        lines: expect.arrayContaining([
          expect.objectContaining({ account_number: '1930', debit_amount: 12500 }),
          expect.objectContaining({ account_number: '1510', credit_amount: 12499.63 }),
          expect.objectContaining({ account_number: '3740' }),
        ]),
      }),
      undefined,
      undefined,
    )
    const invoiceUpdate = findCalls('invoices', 'update').at(-1)?.[0]
    expect(invoiceUpdate).toMatchObject({
      status: 'paid',
      paid_amount: 12499.63,
      remaining_amount: 0,
    })
  })

  it('kontantmetod: the cash entry books 1930 at the bank row and the öre on 3740 (cash-bank-match-ore)', async () => {
    // The real cash entry generator, fed the transaction the executor passes:
    // 12 500 on a never-booked 12 499,63 invoice.
    const actual = await vi.importActual<typeof import('@/lib/bookkeeping/invoice-entries')>(
      '@/lib/bookkeeping/invoice-entries',
    )
    mockCreateCashEntry.mockImplementationOnce(actual.createInvoiceCashEntry)
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({
      data: {
        id: 'tx-1',
        company_id: 'company-1',
        amount: 12500,
        currency: 'SEK',
        date: '2026-05-12',
        invoice_id: null,
        journal_entry_id: null,
        cash_account_id: null,
      },
      error: null,
    }) // transaction fetch
    enqueue({
      data: {
        id: 'inv-1',
        invoice_number: 'F-2026001',
        status: 'sent',
        total: 12499.63,
        subtotal: 9999.7,
        vat_amount: 2499.93,
        vat_treatment: 'standard_25',
        remaining_amount: 12499.63,
        paid_amount: 0,
        currency: 'SEK',
        exchange_rate: null,
        journal_entry_id: null,
        customer: { name: 'Test AB' },
      },
      error: null,
    }) // invoice fetch
    enqueue({ data: [], error: null }) // hard-duplicate check
    enqueue({ data: { accounting_method: 'cash', entity_type: 'aktiebolag' }, error: null }) // settings
    enqueue({ data: [], error: null }) // resolveSettlementAccount: no enabled cash accounts -> 1930
    enqueue({ data: [{ id: 'tx-1' }], error: null }) // row claim
    enqueue({ data: [{ id: 'inv-1' }], error: null }) // invoice CAS update
    enqueue({ data: { id: 'ip-1' }, error: null }) // invoice_payments insert
    enqueue({ data: null, error: null }) // dispatcher pending_operations update

    const op = makePendingOp({ params: { transaction_id: 'tx-1', invoice_id: 'inv-1' } })
    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).toBe('committed')
    expect(mockCreateCashEntry).toHaveBeenCalledTimes(1)
    const input = mockCreateJournalEntry.mock.calls[0][3] as {
      source_type: string
      lines: Array<{ account_number: string; debit_amount: number; credit_amount: number }>
    }
    expect(input.source_type).toBe('invoice_cash_payment')
    expect(input.lines.map((l) => [l.account_number, l.debit_amount, l.credit_amount])).toEqual([
      ['1930', 12500, 0],
      ['3001', 0, 9999.7],
      ['2611', 0, 2499.93],
      ['3740', 0, 0.37],
    ])
    expect(findCalls('invoices', 'update').at(-1)?.[0]).toMatchObject({
      status: 'paid',
      paid_amount: 12499.63,
      remaining_amount: 0,
    })
  })

  it('3740 residual: the invoice_payments row carries the applied amount, not the cash received (#2250)', async () => {
    // Remaining 999.60 settled by a whole-krona 1 000.00 bank line: 3740
    // absorbs the 0.40 and paid_amount advances by the remaining only, so the
    // AR sub-ledger row must be 999.60 as well (parity with the dashboard and
    // v1 routes; the #2236 definition every reader relies on).
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({
      data: {
        id: 'tx-1',
        company_id: 'company-1',
        amount: 1000,
        currency: 'SEK',
        date: '2026-05-12',
        invoice_id: null,
        journal_entry_id: null,
        cash_account_id: null,
      },
      error: null,
    }) // transaction fetch
    enqueue({
      data: {
        id: 'inv-1',
        invoice_number: 'F-2026002',
        status: 'sent',
        total: 999.6,
        remaining_amount: 999.6,
        paid_amount: 0,
        currency: 'SEK',
        exchange_rate: null,
        journal_entry_id: null,
        customer: { name: 'Test AB' },
      },
      error: null,
    }) // invoice fetch
    enqueue({ data: [], error: null }) // hard-duplicate check
    enqueue({ data: { accounting_method: 'accrual', entity_type: 'aktiebolag' }, error: null }) // settings
    enqueue({ data: [], error: null }) // resolveSettlementAccount: no enabled cash accounts -> 1930
    enqueue({ data: [{ id: 'tx-1' }], error: null }) // row claim
    enqueue({ data: [{ id: 'inv-1' }], error: null }) // invoice CAS update
    enqueue({ data: { id: 'ip-1' }, error: null }) // invoice_payments insert
    enqueue({ data: null, error: null }) // dispatcher pending_operations update

    const op = makePendingOp({ params: { transaction_id: 'tx-1', invoice_id: 'inv-1' } })
    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).toBe('committed')
    expect(mockCreateJournalEntry).toHaveBeenCalledWith(
      expect.anything(),
      'company-1',
      'user-1',
      expect.objectContaining({
        lines: expect.arrayContaining([
          expect.objectContaining({ account_number: '1930', debit_amount: 1000 }),
          expect.objectContaining({ account_number: '1510', credit_amount: 999.6 }),
          expect.objectContaining({ account_number: '3740', credit_amount: 0.4 }),
        ]),
      }),
      undefined,
      undefined,
    )
    expect(findCalls('invoices', 'update').at(-1)?.[0]).toMatchObject({
      status: 'paid',
      paid_amount: 999.6,
      remaining_amount: 0,
    })
    expect(findCalls('invoice_payments', 'insert').at(-1)?.[0]).toMatchObject({
      invoice_id: 'inv-1',
      transaction_id: 'tx-1',
      payment_date: '2026-05-12',
      amount: 999.6,
      currency: 'SEK',
      journal_entry_id: 'je-1',
    })
  })

  it('converts a cross-currency payment into the invoice currency before recording it', async () => {
    // Parity with the dashboard/v1 routes: feeding the raw SEK amount into a
    // USD invoice corrupts the units of paid_amount / remaining_amount and
    // the invoice_payments row.
    mockFetchExchangeRate.mockResolvedValue({ currency: 'USD', rate: 10, date: '2026-05-12' })
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({
      data: {
        id: 'tx-1',
        company_id: 'company-1',
        amount: 12500,
        amount_sek: 12500,
        currency: 'SEK',
        date: '2026-05-12',
        invoice_id: null,
        journal_entry_id: null,
        cash_account_id: null,
      },
      error: null,
    }) // transaction fetch
    enqueue({
      data: {
        id: 'inv-1',
        invoice_number: 'F-2026001',
        status: 'sent',
        total: 1250,
        remaining_amount: 1250,
        paid_amount: 0,
        currency: 'USD',
        exchange_rate: 10,
        journal_entry_id: null,
        customer: { name: 'US Inc' },
      },
      error: null,
    }) // invoice fetch
    enqueue({ data: [], error: null }) // hard-duplicate check
    enqueue({ data: { accounting_method: 'accrual', entity_type: 'aktiebolag' }, error: null }) // settings
    enqueue({ data: [], error: null }) // resolveSettlementAccount: no enabled cash accounts -> 1930
    enqueue({ data: { ok: false, reason: 'no_registration_voucher' }, error: null }) // what 1510 carries
    enqueue({ data: [{ id: 'tx-1' }], error: null }) // row claim
    enqueue({ data: [{ id: 'inv-1' }], error: null }) // invoice CAS update
    enqueue({ data: { id: 'ip-1' }, error: null }) // invoice_payments insert
    enqueue({ data: null, error: null }) // dispatcher pending_operations update

    const op = makePendingOp({ params: { transaction_id: 'tx-1', invoice_id: 'inv-1' } })
    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).toBe('committed')
    // paid/remaining accumulate in INVOICE currency (1250 USD), not 12500 SEK.
    const invoiceUpdate = findCalls('invoices', 'update').at(-1)?.[0]
    expect(invoiceUpdate).toMatchObject({
      status: 'paid',
      paid_amount: 1250,
      remaining_amount: 0,
    })
    const paymentInsert = findCalls('invoice_payments', 'insert').at(-1)?.[0]
    expect(paymentInsert).toMatchObject({ amount: 1250, currency: 'USD', exchange_rate: 10 })
  })

  it('rejects a cross-currency match when no exchange rate is available', async () => {
    mockFetchExchangeRate.mockResolvedValue(null)
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({
      data: {
        id: 'tx-1',
        company_id: 'company-1',
        amount: 12500,
        amount_sek: 12500,
        currency: 'SEK',
        date: '2026-05-12',
        invoice_id: null,
        journal_entry_id: null,
        cash_account_id: null,
      },
      error: null,
    }) // transaction fetch
    enqueue({
      data: {
        id: 'inv-1',
        invoice_number: 'F-2026001',
        status: 'sent',
        total: 1250,
        remaining_amount: 1250,
        paid_amount: 0,
        currency: 'USD',
        exchange_rate: 10,
        journal_entry_id: null,
        customer: { name: 'US Inc' },
      },
      error: null,
    }) // invoice fetch
    enqueue({ data: [], error: null }) // hard-duplicate check
    enqueue({ data: null, error: null }) // dispatcher pending_operations update

    const op = makePendingOp({ params: { transaction_id: 'tx-1', invoice_id: 'inv-1' } })
    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    // 400 (unlike 404/409 auto-rejects) surfaces as a plain failure; the op
    // row itself is released as 'rejected' with the error payload.
    expect(result.status).toBe('failed')
    expect(result.http_status).toBe(400)
    expect(mockCreateJournalEntry).not.toHaveBeenCalled()
  })

  it('stays the authority on an overshoot of 1 kr or more: refused before anything is posted (crm#253)', async () => {
    // Staging refuses this now too (planTransactionInvoiceMatch, shared), but
    // an op staged before that, or one whose invoice changed since, still hits
    // the same guard here with the same threshold.
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({
      data: {
        id: 'tx-1',
        company_id: 'company-1',
        amount: 814,
        currency: 'SEK',
        date: '2026-09-30',
        invoice_id: null,
        journal_entry_id: 'je-categorized',
        cash_account_id: null,
      },
      error: null,
    }) // transaction fetch (categorized: a storno would follow a pass)
    enqueue({
      data: {
        id: 'inv-1',
        invoice_number: 'F-2026001',
        status: 'sent',
        total: 812.40,
        remaining_amount: 812.40,
        paid_amount: 0,
        currency: 'SEK',
        exchange_rate: null,
        journal_entry_id: null,
        customer: { name: 'Test AB' },
      },
      error: null,
    }) // invoice fetch
    enqueue({ data: [], error: null }) // hard-duplicate check
    enqueue({ data: null, error: null }) // dispatcher pending_operations update

    const op = makePendingOp({ params: { transaction_id: 'tx-1', invoice_id: 'inv-1' } })
    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).toBe('failed')
    expect(result.http_status).toBe(400)
    expect(result.error).toContain('Transaktionsbeloppet är större än fakturans återstående belopp')
    expect(result.code).toBe('MATCH_AMOUNT_EXCEEDS_REMAINING')
    expect(mockCreateJournalEntry).not.toHaveBeenCalled()
    expect(mockCreateCashEntry).not.toHaveBeenCalled()
    expect(mockFetchExchangeRate).not.toHaveBeenCalled()
    // The op row keeps the code and the amounts for the approver and agent.
    const rejected = findCalls('pending_operations', 'update').at(-1)?.[0] as {
      status: string
      result_data: Record<string, unknown>
    }
    expect(rejected.status).toBe('rejected')
    expect(rejected.result_data).toMatchObject({
      error_code: 'MATCH_AMOUNT_EXCEEDS_REMAINING',
      details: { currency: 'SEK', transaction_amount: 814, remaining_amount: 812.40, excess: 1.60 },
    })
  })
})

describe('commitPendingOperation: match_transaction_invoice with overpayment_account (crm#253)', () => {
  function enqueueCommit(
    enqueue: (r: { data?: unknown; error?: unknown }) => void,
    tx: Record<string, unknown>,
    invoice: Record<string, unknown>,
    accountingMethod: 'accrual' | 'cash',
    carriedSek?: number,
  ) {
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({
      data: { id: 'tx-1', company_id: 'company-1', currency: 'SEK', date: '2026-09-30', invoice_id: null, journal_entry_id: null, cash_account_id: null, ...tx },
      error: null,
    }) // transaction fetch
    enqueue({
      data: { id: 'inv-1', invoice_number: 'F-2026001', status: 'sent', paid_amount: 0, currency: 'SEK', exchange_rate: null, journal_entry_id: null, customer: { name: 'Test AB' }, ...invoice },
      error: null,
    }) // invoice fetch
    enqueue({ data: [], error: null }) // hard-duplicate check
    enqueue({ data: { accounting_method: accountingMethod, entity_type: 'aktiebolag' }, error: null }) // settings
    enqueue({ data: [], error: null }) // resolveSettlementAccount: no enabled cash accounts -> 1930
    if (carriedSek !== undefined) enqueue({ data: { ok: true, sek: carriedSek }, error: null }) // what 1510 carries
    enqueue({ data: [{ id: 'tx-1' }], error: null }) // row claim
    enqueue({ data: [{ id: 'inv-1' }], error: null }) // invoice CAS update
    enqueue({ data: { id: 'ip-1' }, error: null }) // invoice_payments insert
    enqueue({ data: null, error: null }) // dispatcher pending_operations update
  }

  const rows = (lines: Array<{ account_number: string; debit_amount: number; credit_amount: number }>) =>
    lines.map((l) => [l.account_number, l.debit_amount, l.credit_amount])

  it('kontantmetod RUT invoice paid 340 on 337,50: 1930 takes the bank row, 3740 the 2,50', async () => {
    const actual = await vi.importActual<typeof import('@/lib/bookkeeping/invoice-entries')>(
      '@/lib/bookkeeping/invoice-entries',
    )
    mockCreateCashEntry.mockImplementationOnce(actual.createInvoiceCashEntry)
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    // 540 + 135 moms = 675; RUT 50 % = 337,50 from Skatteverket, 337,50 from the customer.
    enqueueCommit(enqueue, { amount: 340 }, {
      total: 675,
      subtotal: 540,
      vat_amount: 135,
      vat_treatment: 'standard_25',
      remaining_amount: 337.5,
      items: [{
        id: 'item-1', invoice_id: 'inv-1', description: 'Städning', quantity: 1, unit: 'tim',
        unit_price: 540, line_total: 540, vat_rate: 25, vat_amount: 135, sort_order: 0,
        // Saved before the whole-krona rule: the stored öre amount is what books.
        deduction_type: 'rut', work_type: 'STAD', deduction_amount: 337.5,
      }],
    }, 'cash')

    const op = makePendingOp({
      params: { transaction_id: 'tx-1', invoice_id: 'inv-1', overpayment_account: '3740', overpayment_amount: 2.5 },
    })
    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).toBe('committed')
    const input = mockCreateJournalEntry.mock.calls[0][3] as {
      lines: Array<{ account_number: string; debit_amount: number; credit_amount: number }>
    }
    const booked = rows(input.lines)
    // Kontantmetoden: the customer's share only (ML 2023:200 7 kap. 16 §);
    // the 337,50 RUT-avdrag (270 + 67,50 moms) waits for the payout.
    expect(booked).toContainEqual(['1930', 340, 0])
    expect(booked.some(([account]) => account === '1513')).toBe(false)
    expect(booked).toContainEqual(['3001', 0, 270])
    expect(booked).toContainEqual(['2611', 0, 67.5])
    expect(booked).toContainEqual(['3740', 0, 2.5])
    const debit = input.lines.reduce((s, l) => s + l.debit_amount, 0)
    const credit = input.lines.reduce((s, l) => s + l.credit_amount, 0)
    expect(Math.round((debit - credit) * 100)).toBe(0)
    expect(findCalls('invoices', 'update').at(-1)?.[0]).toMatchObject({
      status: 'paid',
      paid_amount: 337.5,
      remaining_amount: 0,
    })
  })

  it('faktureringsmetod: 1510 is credited the remaining and 2420 the excess', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueueCommit(enqueue, { amount: 1312.4 }, { total: 812.4, remaining_amount: 812.4, journal_entry_id: 'je-sent' }, 'accrual', 812.4)

    const op = makePendingOp({
      params: { transaction_id: 'tx-1', invoice_id: 'inv-1', overpayment_account: '2420', overpayment_amount: 500 },
    })
    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).toBe('committed')
    const input = mockCreateJournalEntry.mock.calls[0][3] as {
      lines: Array<{ account_number: string; debit_amount: number; credit_amount: number }>
    }
    expect(rows(input.lines)).toEqual([
      ['1930', 1312.4, 0],
      ['1510', 0, 812.4],
      ['2420', 0, 500],
    ])
  })

  it('refuses when the excess differs from the one staged, before anything is posted', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({
      data: { id: 'tx-1', company_id: 'company-1', amount: 1312.4, currency: 'SEK', date: '2026-09-30', invoice_id: null, journal_entry_id: 'je-categorized', cash_account_id: null },
      error: null,
    }) // transaction fetch
    enqueue({
      data: { id: 'inv-1', invoice_number: 'F-2026001', status: 'partially_paid', total: 812.4, paid_amount: 312.4, remaining_amount: 500, currency: 'SEK', exchange_rate: null, journal_entry_id: 'je-sent', customer: { name: 'Test AB' } },
      error: null,
    }) // invoice fetch: a payment landed after staging
    enqueue({ data: null, error: null }) // dispatcher pending_operations update

    const op = makePendingOp({
      params: { transaction_id: 'tx-1', invoice_id: 'inv-1', overpayment_account: '2420', overpayment_amount: 500 },
    })
    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).toBe('rejected')
    expect(result.code).toBe('MATCH_OVERPAYMENT_CHANGED')
    expect(mockCreateJournalEntry).not.toHaveBeenCalled()
    const rejected = findCalls('pending_operations', 'update').at(-1)?.[0] as { result_data: Record<string, unknown> }
    expect(rejected.result_data).toMatchObject({ details: { shown_excess: 500, current_excess: 812.4 } })
  })

  it('refuses 3740 for an excess at or above the cap at approval too', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({
      data: { id: 'tx-1', company_id: 'company-1', amount: 822.4, currency: 'SEK', date: '2026-09-30', invoice_id: null, journal_entry_id: null, cash_account_id: null },
      error: null,
    }) // transaction fetch
    enqueue({
      data: { id: 'inv-1', invoice_number: 'F-2026001', status: 'sent', total: 812.4, paid_amount: 0, remaining_amount: 812.4, currency: 'SEK', exchange_rate: null, journal_entry_id: null, customer: { name: 'Test AB' } },
      error: null,
    }) // invoice fetch
    enqueue({ data: [], error: null }) // hard-duplicate check
    enqueue({ data: null, error: null }) // dispatcher pending_operations update

    const op = makePendingOp({
      params: { transaction_id: 'tx-1', invoice_id: 'inv-1', overpayment_account: '3740', overpayment_amount: 10 },
    })
    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).toBe('failed')
    expect(result.code).toBe('MATCH_OVERPAYMENT_ROUNDING_CAP')
    expect(mockCreateJournalEntry).not.toHaveBeenCalled()
  })
})

// crm#1364: the customer paid in full by card, the provider paid out net of
// its fee. The approved match books the fee on 6570 and settles in full.
describe('commitPendingOperation: match_transaction_invoice with fee_account (crm#1364)', () => {
  function enqueueCommit(
    enqueue: (r: { data?: unknown; error?: unknown }) => void,
    tx: Record<string, unknown>,
    invoice: Record<string, unknown>,
    accountingMethod: 'accrual' | 'cash',
  ) {
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({
      data: { id: 'tx-1', company_id: 'company-1', currency: 'SEK', date: '2026-10-21', invoice_id: null, journal_entry_id: null, cash_account_id: null, ...tx },
      error: null,
    }) // transaction fetch
    enqueue({
      data: { id: 'inv-1', invoice_number: '001', status: 'sent', paid_amount: 0, currency: 'SEK', exchange_rate: null, journal_entry_id: null, customer: { name: 'Test AB' }, ...invoice },
      error: null,
    }) // invoice fetch
    enqueue({ data: [], error: null }) // hard-duplicate check
    enqueue({ data: { accounting_method: accountingMethod, entity_type: 'aktiebolag' }, error: null }) // settings
    enqueue({ data: [], error: null }) // resolveSettlementAccount: no enabled cash accounts -> 1930
    enqueue({ data: [{ id: 'tx-1' }], error: null }) // row claim
    enqueue({ data: [{ id: 'inv-1' }], error: null }) // invoice CAS update
    enqueue({ data: { id: 'ip-1' }, error: null }) // invoice_payments insert
    enqueue({ data: null, error: null }) // dispatcher pending_operations update
  }

  const rows = (lines: Array<{ account_number: string; debit_amount: number; credit_amount: number }>) =>
    lines.map((l) => [l.account_number, l.debit_amount, l.credit_amount])

  // 8 000 + 2 000 moms = 10 000, never booked; the payout is 9 809,50.
  const cashInvoice = {
    total: 10000,
    subtotal: 8000,
    vat_amount: 2000,
    vat_treatment: 'standard_25',
    remaining_amount: 10000,
    items: [{
      id: 'item-1', invoice_id: 'inv-1', description: 'Skyltar', quantity: 1, unit: 'st',
      unit_price: 8000, line_total: 8000, vat_rate: 25, vat_amount: 2000, sort_order: 0,
    }],
  }

  it('kontantmetod: revenue and moms on the whole invoice, 1930 the payout, 6570 the fee, invoice paid', async () => {
    const actual = await vi.importActual<typeof import('@/lib/bookkeeping/invoice-entries')>(
      '@/lib/bookkeeping/invoice-entries',
    )
    mockCreateCashEntry.mockImplementationOnce(actual.createInvoiceCashEntry)
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueueCommit(enqueue, { amount: 9809.5 }, cashInvoice, 'cash')

    const op = makePendingOp({
      params: { transaction_id: 'tx-1', invoice_id: 'inv-1', fee_account: '6570', fee_amount: 190.5 },
    })
    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).toBe('committed')
    const input = mockCreateJournalEntry.mock.calls[0][3] as {
      source_type: string
      lines: Array<{ account_number: string; debit_amount: number; credit_amount: number }>
    }
    expect(input.source_type).toBe('invoice_cash_payment')
    expect(rows(input.lines)).toEqual([
      ['1930', 9809.5, 0],
      ['3001', 0, 8000],
      ['2611', 0, 2000],
      ['6570', 190.5, 0],
    ])
    expect(findCalls('invoices', 'update').at(-1)?.[0]).toMatchObject({
      status: 'paid',
      paid_amount: 10000,
      remaining_amount: 0,
    })
    // The AR sub-ledger row carries what the customer paid, not the payout.
    expect(findCalls('invoice_payments', 'insert').at(-1)?.[0]).toMatchObject({ amount: 10000 })
  })

  it('faktureringsmetod: 1510 is credited the whole remaining and 6570 debited the fee', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueueCommit(enqueue, { amount: 9809.5 }, { total: 10000, remaining_amount: 10000, journal_entry_id: 'je-sent' }, 'accrual')

    const op = makePendingOp({
      params: { transaction_id: 'tx-1', invoice_id: 'inv-1', fee_account: '6570', fee_amount: 190.5 },
    })
    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).toBe('committed')
    const input = mockCreateJournalEntry.mock.calls[0][3] as {
      lines: Array<{ account_number: string; debit_amount: number; credit_amount: number }>
    }
    expect(rows(input.lines)).toEqual([
      ['1930', 9809.5, 0],
      ['1510', 0, 10000],
      ['6570', 190.5, 0],
    ])
  })

  it('refuses when the fee differs from the one staged, before anything is posted', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({
      data: { id: 'tx-1', company_id: 'company-1', amount: 9809.5, currency: 'SEK', date: '2026-10-21', invoice_id: null, journal_entry_id: null, cash_account_id: null },
      error: null,
    }) // transaction fetch
    enqueue({
      data: { id: 'inv-1', invoice_number: '001', status: 'sent', total: 10000, paid_amount: 0, remaining_amount: 9900, currency: 'SEK', exchange_rate: null, journal_entry_id: 'je-sent', customer: { name: 'Test AB' } },
      error: null,
    }) // invoice fetch: the remaining moved after staging
    enqueue({ data: [], error: null }) // hard-duplicate check
    enqueue({ data: null, error: null }) // dispatcher pending_operations update

    const op = makePendingOp({
      params: { transaction_id: 'tx-1', invoice_id: 'inv-1', fee_account: '6570', fee_amount: 190.5 },
    })
    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).toBe('rejected')
    expect(result.code).toBe('MATCH_PAYMENT_FEE_CHANGED')
    expect(mockCreateJournalEntry).not.toHaveBeenCalled()
    const rejected = findCalls('pending_operations', 'update').at(-1)?.[0] as { result_data: Record<string, unknown> }
    expect(rejected.result_data).toMatchObject({ details: { shown_fee: 190.5, current_fee: 90.5 } })
  })

  it('without fee_account a kontantmetod payout short of the invoice stays refused at approval', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({
      data: { id: 'tx-1', company_id: 'company-1', amount: 9809.5, currency: 'SEK', date: '2026-10-21', invoice_id: null, journal_entry_id: null, cash_account_id: null },
      error: null,
    }) // transaction fetch
    enqueue({
      data: { id: 'inv-1', invoice_number: '001', status: 'sent', currency: 'SEK', exchange_rate: null, journal_entry_id: null, customer: { name: 'Test AB' }, paid_amount: 0, ...cashInvoice },
      error: null,
    }) // invoice fetch
    enqueue({ data: [], error: null }) // hard-duplicate check
    enqueue({ data: { accounting_method: 'cash', entity_type: 'aktiebolag' }, error: null }) // settings
    enqueue({ data: null, error: null }) // dispatcher pending_operations update

    const op = makePendingOp({ params: { transaction_id: 'tx-1', invoice_id: 'inv-1' } })
    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).not.toBe('committed')
    expect(mockCreateJournalEntry).not.toHaveBeenCalled()
    expect(mockCreateCashEntry).not.toHaveBeenCalled()
  })
})
