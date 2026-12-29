import { describe, it, expect, vi, beforeEach } from 'vitest'

// Nothing stands unlinked in these tests: unlinked-verifikat.test.ts covers the check itself.
vi.mock('@/lib/invoices/unlinked-verifikat', () => ({
  unlinkedVerifikatRefusal: vi.fn(async () => null),
  unlinkedVerifikat: vi.fn(async () => new Map()),
}))
// The registration-first rule (defer_invoice_booking) has its own suites
// (registration-first.test.ts and the deferred-door tests); here no invoice
// needs its registration booked first.
vi.mock('@/lib/supplier-invoices/registration-first', () => ({
  planRegistrationBeforeSettlement: vi.fn(async () => ({ ok: true, required: false })),
  planRegistrationBeforeSettlementById: vi.fn(async () => ({ ok: true, required: false })),
  bookRegistrationBeforeSettlement: vi.fn(async () => ({
    ok: true,
    journalEntryId: null,
    bookedHere: false,
    warnings: [],
  })),
  planRegistrationsBeforeBatchSettlement: vi.fn(async () => ({ ok: true, plans: [] })),
  bookRegistrationsBeforeBatchSettlement: vi.fn(async () => ({
    ok: true,
    journalEntryIds: {},
    postedJournalEntryIds: {},
    warnings: [],
  })),
}))
import {
  createQueuedMockSupabase,
  createMockRouteParams,
  parseJsonResponse,
} from '@/tests/helpers'
import { AccountsNotInChartError } from '@/lib/bookkeeping/errors'

const { mockLoggerWarn } = vi.hoisted(() => ({ mockLoggerWarn: vi.fn() }))
// The payment-day rate is a network read; null falls back to the invoice's own.
const { mockFetchExchangeRate } = vi.hoisted(() => ({ mockFetchExchangeRate: vi.fn() }))
vi.mock('@/lib/currency/riksbanken', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/currency/riksbanken')>()),
  fetchExchangeRate: mockFetchExchangeRate,
}))

vi.mock('@/lib/logger', () => ({
  createLogger: () => ({
    info: vi.fn(),
    warn: mockLoggerWarn,
    error: vi.fn(),
    child: vi.fn().mockReturnThis(),
  }),
}))

const { supabase: mockSupabase, enqueue, reset, findCalls } = createQueuedMockSupabase()
vi.mock('@/lib/supabase/server', () => ({
  createClient: () => Promise.resolve(mockSupabase),
}))

vi.mock('@/lib/init', () => ({
  ensureInitialized: vi.fn(),
}))

vi.mock('@/lib/company/context', () => ({
  requireCompanyId: vi.fn().mockResolvedValue('company-1'),
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
}))

vi.mock('@/lib/auth/require-write', () => ({
  requireWritePermission: vi.fn().mockResolvedValue({ ok: true }),
}))

vi.mock('@/lib/invoices/match-log', () => ({
  logMatchEvent: vi.fn(),
}))

// Mocked so it consumes no slot in the queued Supabase mock: edited rows'
// accounts all resolve here (the read is pinned by account-validation.test.ts).
vi.mock('@/lib/bookkeeping/account-validation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/bookkeeping/account-validation')>()),
  findUnresolvableAccounts: vi.fn().mockResolvedValue([]),
}))

// Mocked so it consumes no slot in the queued Supabase mock: the helper's own
// query shape is pinned by lib/invoices/__tests__/clear-settled-invoice-suggestions.test.ts.
const mockClearSuggestions = vi.fn()
vi.mock('@/lib/invoices/clear-settled-invoice-suggestions', () => ({
  clearSettledInvoiceSuggestions: (...args: unknown[]) => mockClearSuggestions(...args),
}))

vi.mock('@/lib/events/bus', () => ({
  eventBus: { emit: vi.fn() },
}))

// The accrual branches (pure-SEK clearing and FX) book through the REAL
// createSupplierInvoicePaymentEntry: mockCreatePaymentEntry only records its
// arguments, so the lines it builds reach mockCreateJournalEntry below and the
// tests assert the committed verifikat itself, dimensions included.
const mockCreatePaymentEntry = vi.fn()
const mockCreateCashEntry = vi.fn()
vi.mock('@/lib/bookkeeping/supplier-invoice-entries', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/bookkeeping/supplier-invoice-entries')>()
  return {
    ...actual,
    createSupplierInvoicePaymentEntry: (
      ...args: Parameters<typeof actual.createSupplierInvoicePaymentEntry>
    ) => {
      mockCreatePaymentEntry(...args)
      return actual.createSupplierInvoicePaymentEntry(...args)
    },
    createSupplierInvoiceCashEntry: (...args: unknown[]) => mockCreateCashEntry(...args),
  }
})

// Every generated or hand-edited verifikat ends in createJournalEntry: mock the
// engine so no path hits the queued Supabase mock.
const mockCreateJournalEntry = vi.fn()
const mockFindFiscalPeriod = vi.fn()
const mockReverseEntry = vi.fn()
const mockPropagateUnderlag = vi.hoisted(() => vi.fn(async () => undefined))
vi.mock('@/lib/transactions/inbox-underlag', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/transactions/inbox-underlag')>()),
  propagateUnderlagForBookedTransaction: mockPropagateUnderlag,
}))

vi.mock('@/lib/bookkeeping/engine', () => ({
  createJournalEntry: (...args: unknown[]) => mockCreateJournalEntry(...args),
  findFiscalPeriod: (...args: unknown[]) => mockFindFiscalPeriod(...args),
  reverseEntry: (...args: unknown[]) => mockReverseEntry(...args),
  assertEntryLinesPostable: vi.fn(async () => undefined),
}))

// The ledger duplicate guard (accounted#58): its own queries are pinned by
// lib/transactions/__tests__/booking-duplicate-detection tests; here it is a
// seam so it consumes no slot in the queued Supabase mock.
const mockDetectDuplicate = vi.fn()
vi.mock('@/lib/invoices/duplicate-payment-detection', () => ({
  detectDuplicatePaymentVoucher: (...args: unknown[]) => mockDetectDuplicate(...args),
}))

import { POST } from '../route'
import { eventBus } from '@/lib/events/bus'
import { logMatchEvent } from '@/lib/invoices/match-log'
import {
  bookRegistrationBeforeSettlement,
  planRegistrationBeforeSettlement,
} from '@/lib/supplier-invoices/registration-first'
import { syncInvoiceStatusFromPaymentEntry } from '@/lib/bookkeeping/payment-sync'
import { fetchPaymentsAsOf, outstandingAsOf } from '@/lib/reports/reskontra-payments'

const mockUser = { id: 'user-1', email: 'test@test.se' }

beforeEach(() => {
  vi.clearAllMocks()
  reset()
  mockSupabase.auth.getUser.mockResolvedValue({ data: { user: mockUser } })
  mockCreateCashEntry.mockResolvedValue({ id: 'je-1' })
  mockCreateJournalEntry.mockResolvedValue({ id: 'je-1' })
  mockFindFiscalPeriod.mockResolvedValue('fp-1')
  mockFetchExchangeRate.mockResolvedValue(null)
  mockDetectDuplicate.mockResolvedValue(null)
})

const TX_UUID = '11111111-1111-4111-8111-111111111111'
const SI_UUID = '22222222-2222-4222-8222-222222222222'

function makeReq() {
  return new Request(`http://localhost/api/transactions/${TX_UUID}/match-supplier-invoice`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ supplier_invoice_id: SI_UUID }),
  })
}

function enqueueHappyPath(opts: {
  transaction: {
    amount: number
    currency: string
    amount_sek?: number | null
    cash_account_id?: string | null
    document_id?: string | null
  }
  invoice: {
    currency: string
    exchange_rate?: number | null
    remaining_amount?: number
    paid_amount?: number
    status?: string
    default_dimensions?: Record<string, string>
    /** The invoice's rows: the kontantmetoden payment books them. One by default. */
    items?: unknown[]
  }
  accountingMethod?: string
  // ledger_account returned by the cash_accounts lookup; only enqueued when
  // the transaction carries a cash_account_id.
  cashAccountLedger?: string
  // What the ledger carries for a foreign invoice, when it can say.
  carriedSek?: number
  // A registration booked first: its dry run says, so no ledger read happens.
  noLedgerRead?: boolean
}) {
  // 1. transactions fetch
  enqueue({
    data: {
      id: TX_UUID,
      company_id: 'company-1',
      amount: opts.transaction.amount,
      currency: opts.transaction.currency,
      amount_sek: opts.transaction.amount_sek ?? null,
      supplier_invoice_id: null,
      cash_account_id: opts.transaction.cash_account_id ?? null,
      document_id: opts.transaction.document_id ?? null,
      date: '2026-05-12',
    },
    error: null,
  })
  // 2. supplier_invoices fetch
  enqueue({
    data: {
      id: SI_UUID,
      currency: opts.invoice.currency,
      exchange_rate: opts.invoice.exchange_rate ?? null,
      status: opts.invoice.status ?? 'registered',
      remaining_amount: opts.invoice.remaining_amount ?? 225,
      paid_amount: opts.invoice.paid_amount ?? 0,
      default_dimensions: opts.invoice.default_dimensions ?? {},
      supplier: { supplier_type: 'eu_business' },
      items: opts.invoice.items ?? [{ id: 'item-1', account_number: '5410', line_total: 100, vat_rate: 0, vat_amount: 0 }],
    },
    error: null,
  })
  // 3. transaction_voucher_links: the booked-row gate (accounted#58); no
  // pointer and no links, so the gate asks for posted verifikat booked from
  // the row instead (#203): none.
  enqueue({ data: [], error: null })
  enqueue({ data: [], error: null })
  // 4. company_settings fetch
  enqueue({ data: { accounting_method: opts.accountingMethod ?? 'accrual' }, error: null })
  // 5. cash_accounts lookup: by id when the transaction is linked to one,
  // otherwise the currency-fallback listing (issue #1722), empty here so the
  // 1930 fallback applies.
  if (opts.transaction.cash_account_id) {
    enqueue({ data: { ledger_account: opts.cashAccountLedger ?? '1930', currency: 'SEK' }, error: null })
  } else {
    enqueue({ data: [], error: null })
  }
  // 5b. what the ledger carries for a foreign invoice: nothing linked here
  if (opts.invoice.currency !== 'SEK' && !opts.noLedgerRead) {
    enqueue({
      data: opts.carriedSek !== undefined ? { ok: true, sek: opts.carriedSek } : { ok: false, reason: 'no_registration_voucher' },
      error: null,
    })
  }
  // 6. transactions update: the row claim (CAS), right after the verifikat
  enqueue({ data: [{ id: TX_UUID }], error: null })
  // 7. supplier_invoices update (CAS)
  enqueue({ data: [{ id: SI_UUID }], error: null })
  // 8. supplier_invoice_payments insert
  enqueue({ data: { id: 'pay-1' }, error: null })
}

describe('POST /api/transactions/[id]/match-supplier-invoice: FX residual', () => {
  it('requires authentication before matching', async () => {
    mockSupabase.auth.getUser.mockResolvedValue({ data: { user: null } })
    expect((await POST(makeReq(), createMockRouteParams({ id: TX_UUID }))).status).toBe(401)
    expect(mockCreateJournalEntry).not.toHaveBeenCalled()
  })

  it('rejects an invalid invoice id', async () => {
    const request = new Request(`http://localhost/api/transactions/${TX_UUID}/match-supplier-invoice`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ supplier_invoice_id: 'invalid' }),
    })
    expect((await POST(request, createMockRouteParams({ id: TX_UUID }))).status).toBe(400)
    expect(mockCreateJournalEntry).not.toHaveBeenCalled()
  })

  it('returns 404 when the transaction does not exist', async () => {
    enqueue({ data: null, error: null })
    expect((await POST(makeReq(), createMockRouteParams({ id: TX_UUID }))).status).toBe(404)
    expect(mockCreateJournalEntry).not.toHaveBeenCalled()
  })

  it.each([
    [11231.25, 11231, 0],
    [11231.75, 11232, 0],
    [11231.25, 11231, 500],
    [11231.75, 11232, 500],
    [11231, 11231, 500],
    [11231.25, 10000, 500],
  ])('records the settled debt for reports and reversal (remaining %s, bank %s, earlier payments %s)', async (remaining, cash, earlierPaid) => {
    enqueueHappyPath({
      transaction: { amount: -cash, currency: 'SEK' },
      invoice: { currency: 'SEK', remaining_amount: remaining, paid_amount: earlierPaid },
    })
    const res = await POST(makeReq(), createMockRouteParams({ id: TX_UUID }))
    const { status, body } = await parseJsonResponse<{ paid_amount: number; remaining_amount: number }>(res)
    expect(status).toBe(200)
    const payment = findCalls('supplier_invoice_payments', 'insert').at(-1)![0] as {
      amount: number; payment_date: string; supplier_invoice_id: string
    }
    const input = mockCreateJournalEntry.mock.calls[0][3] as {
      lines: Array<{ account_number: string; debit_amount: number; credit_amount: number }>
    }
    const applied = input.lines.find(l => l.account_number === '2440')!.debit_amount
    expect(input.lines.find(l => l.account_number === '1930')!.credit_amount).toBe(cash)
    const rounding = input.lines.find(l => l.account_number === '3740')
    if (applied !== cash) {
      expect(rounding).toMatchObject({
        debit_amount: Math.max(0, cash - applied),
        credit_amount: Math.max(0, applied - cash),
      })
    } else {
      expect(rounding).toBeUndefined()
    }

    // A pre-fix partial payment stored cash, which equals its settled debt.
    // Reconstruct both sides of the new final payment from the real dated rows.
    for (const [date, expected] of [
      ['2026-05-11', remaining], ['2026-05-12', body.remaining_amount],
    ] as const) {
      const history = createQueuedMockSupabase()
      history.enqueue({ data: [
        { supplier_invoice_id: SI_UUID, amount: earlierPaid, payment_date: '2026-05-01' },
        payment,
      ] })
      const payments = await fetchPaymentsAsOf(
        history.supabase as never, 'supplier_invoice_payments', 'supplier_invoice_id', 'company-1', date,
      )
      expect(outstandingAsOf(
        { id: SI_UUID }, remaining + earlierPaid, body.remaining_amount, payments, date,
      )).toBe(expected)
    }
    expect(payment.amount).toBe(applied)

    // Feed the actual saved row into the real reversal helper. Earlier payments
    // must survive, including when this payment rounded UP rather than down.
    const reversal = createQueuedMockSupabase()
    reversal.enqueueMany([
      { data: { total: remaining + earlierPaid, paid_amount: body.paid_amount, due_date: '2099-01-01' } },
      { data: null },
      { data: null },
      { data: [] },
    ])
    await syncInvoiceStatusFromPaymentEntry(reversal.supabase as never, 'company-1', {
      id: 'je-1', source_id: SI_UUID, source_type: 'supplier_invoice_paid',
    }, {
      paymentRows: [{ id: 'payment-1', amount: payment.amount, transaction_id: TX_UUID }],
      transactionIds: [TX_UUID],
    })
    // The happy path's invoice was never attested: unpaid again, it waits for attest (crm#2165).
    expect(reversal.findCalls('supplier_invoices', 'update').at(-1)![0]).toMatchObject({
      paid_amount: earlierPaid, remaining_amount: remaining,
      status: earlierPaid > 0 ? 'partially_paid' : 'registered',
    })
  })

  it.each([[11231.25, 11231], [11231.75, 11232]])(
    'can reverse an older partial payment after a new rounded settlement (%s debt, %s cash)',
    async (remaining, cash) => {
      const earlierPaid = 500.25
      enqueueHappyPath({
        transaction: { amount: -cash, currency: 'SEK' },
        invoice: { currency: 'SEK', remaining_amount: remaining, paid_amount: earlierPaid },
      })
      const response = await POST(makeReq(), createMockRouteParams({ id: TX_UUID }))
      const { status, body } = await parseJsonResponse<{ paid_amount: number }>(response)
      expect(status).toBe(200)
      const payment = findCalls('supplier_invoice_payments', 'insert').at(-1)![0] as { amount: number }
      const reversal = createQueuedMockSupabase()
      reversal.enqueueMany([
        { data: { total: remaining + earlierPaid, paid_amount: body.paid_amount, due_date: '2099-01-01' } },
        { data: null }, { data: null }, { data: [] },
      ])
      await syncInvoiceStatusFromPaymentEntry(reversal.supabase as never, 'company-1', {
        id: 'legacy-je', source_id: SI_UUID, source_type: 'supplier_invoice_paid',
      }, {
        paymentRows: [{ id: 'legacy-partial', amount: earlierPaid, transaction_id: 'legacy-tx' }],
        transactionIds: ['legacy-tx'],
      })
      expect(reversal.findCalls('supplier_invoices', 'update').at(-1)![0]).toMatchObject({
        paid_amount: payment.amount, remaining_amount: earlierPaid, status: 'partially_paid',
      })
      expect(reversal.findCalls('supplier_invoice_payments', 'in')).toContainEqual(['id', ['legacy-partial']])
    },
  )

  it('books a clean SEK clearing entry (no FX) for a SEK tx paying a SEK invoice', async () => {
    // SEK/SEK books through createSupplierInvoicePaymentEntry in its clearing
    // mode (the debt is the 12th argument), whose lines come from
    // buildSupplierPaymentClearingLines. An exact payment yields just
    // Dr 2440 / Cr 1930: no 3960/7960 FX line, no 3740.
    enqueueHappyPath({
      transaction: { amount: -2390, currency: 'SEK' },
      invoice: { currency: 'SEK', remaining_amount: 2390 },
    })
    await POST(makeReq(), createMockRouteParams({ id: TX_UUID }))
    expect(mockCreatePaymentEntry).toHaveBeenCalledTimes(1)
    const args = mockCreatePaymentEntry.mock.calls[0]
    expect(args[4]).toBe(2390) // the SEK that left the bank
    expect(args[6]).toBeUndefined() // no kursdifferens on a pure-SEK match
    expect(args[11]).toBe(2390) // the debt cleared off 2440
    expect(mockCreateJournalEntry).toHaveBeenCalledTimes(1)
    const input = mockCreateJournalEntry.mock.calls[0][3] as {
      lines: Array<{ account_number: string; debit_amount: number; credit_amount: number }>
    }
    expect(input.lines).toHaveLength(2)
    expect(input.lines.find((l) => l.account_number === '2440')?.debit_amount).toBe(2390)
    expect(input.lines.find((l) => l.account_number === '1930')?.credit_amount).toBe(2390)
    expect(
      input.lines.some((l) => ['3960', '7960', '3740'].includes(l.account_number)),
    ).toBe(false)
  })

  it('computes a loss when the SEK paid exceeds the AP booked SEK (EUR invoice)', async () => {
    // Invoice: 225 EUR @ rate 10.6254 → AP booked at 2390.72 SEK.
    // Bank: paid 2400 SEK out of a SEK account.
    // → diff = 2390.72 − 2400 = −9.28 (loss, debit 7960).
    enqueueHappyPath({
      transaction: { amount: -2400, currency: 'SEK' },
      invoice: { currency: 'EUR', exchange_rate: 10.6254, remaining_amount: 225 },
    })
    await POST(makeReq(), createMockRouteParams({ id: TX_UUID }))
    const args = mockCreatePaymentEntry.mock.calls[0]
    expect(args[4]).toBeCloseTo(2390.72, 2) // paymentAmountSek = originalBookedSek
    expect(args[6]).toBeCloseTo(-9.28, 2) // exchangeRateDifference (loss)
  })

  it('computes a gain when the SEK paid is less than the AP booked SEK', async () => {
    // Invoice: 100 EUR @ rate 11 → AP booked at 1100 SEK.
    // Bank: paid 1080 SEK (rate had dipped) → diff = 1100 − 1080 = +20 (gain → credit 3960).
    enqueueHappyPath({
      transaction: { amount: -1080, currency: 'SEK' },
      invoice: { currency: 'EUR', exchange_rate: 11, remaining_amount: 100 },
    })
    await POST(makeReq(), createMockRouteParams({ id: TX_UUID }))
    const args = mockCreatePaymentEntry.mock.calls[0]
    expect(args[4]).toBeCloseTo(1100, 2)
    expect(args[6]).toBeCloseTo(20, 2)
  })

  it('uses transaction.amount_sek for a foreign-currency bank transaction', async () => {
    // Reverse case: SEK invoice for 1000 kr, paid from a EUR card that
    // showed amount_sek = 1063 (rate had moved).
    // → diff = 1000 − 1063 = −63 (loss).
    enqueueHappyPath({
      transaction: { amount: -100, currency: 'EUR', amount_sek: -1063 },
      invoice: { currency: 'SEK', remaining_amount: 1000 },
    })
    await POST(makeReq(), createMockRouteParams({ id: TX_UUID }))
    const args = mockCreatePaymentEntry.mock.calls[0]
    // SEK invoice: originalBookedSek = remaining = 1000, FX diff = 1000 - 1063 = -63
    expect(args[4]).toBe(1000)
    expect(args[6]).toBeCloseTo(-63, 2)
  })

  it('falls back to bank SEK when the invoice has no exchange_rate on file', async () => {
    // Foreign-currency invoice but exchange_rate is null on the row.
    // Without a rate we can't compute the AP-booked SEK precisely, so we
    // pass the actual bank SEK and skip the FX diff. The payment day's rate
    // says 239 kr is the 25 USD.
    mockFetchExchangeRate.mockResolvedValue({ currency: 'USD', rate: 9.56, date: '2026-05-12' })
    enqueueHappyPath({
      transaction: { amount: -239, currency: 'SEK' },
      invoice: { currency: 'USD', exchange_rate: null, remaining_amount: 25 },
    })
    await POST(makeReq(), createMockRouteParams({ id: TX_UUID }))
    const args = mockCreatePaymentEntry.mock.calls[0]
    expect(args[4]).toBe(239)
    expect(args[6]).toBeUndefined()
  })
})

describe('POST /api/transactions/[id]/match-supplier-invoice: settlement account resolution', () => {
  // Regression for a real misbooking: a company whose last few supplier
  // invoices were paid privately (mark-paid sets company_settings
  // .last_supplier_payment_account = '2893') later matched a genuine bank
  // transaction to a supplier invoice. The route used to default
  // paymentAccount from that sticky setting, so the payment credited 2893
  // (shareholder loan) instead of the transaction's real 1930 bank account.
  it('credits the account this transaction is linked to, even with a stale last_supplier_payment_account on file', async () => {
    enqueue({
      data: {
        id: TX_UUID,
        company_id: 'company-1',
        amount: -1001,
        currency: 'SEK',
        amount_sek: null,
        supplier_invoice_id: null,
        cash_account_id: 'ca-1930',
        date: '2026-02-01',
      },
      error: null,
    })
    enqueue({
      data: {
        id: SI_UUID,
        currency: 'SEK',
        exchange_rate: null,
        status: 'registered',
        remaining_amount: 1001,
        paid_amount: 0,
        supplier: { supplier_type: 'swedish_business' },
        items: [],
      },
      error: null,
    })
    // Stale sticky setting from an earlier private-funds payment: must be
    // ignored now that the route no longer selects it.
    enqueue({ data: [], error: null }) // transaction_voucher_links (booked-row gate)
    enqueue({ data: [], error: null }) // posted verifikat booked from the row: none
    enqueue({ data: { accounting_method: 'accrual', last_supplier_payment_account: '2893' }, error: null })
    enqueue({ data: { ledger_account: '1930', currency: 'SEK' }, error: null }) // cash_accounts lookup
    enqueue({ data: [{ id: TX_UUID }], error: null }) // transactions claim (CAS)
    enqueue({ data: [{ id: SI_UUID }], error: null })
    enqueue({ data: null, error: null })

    await POST(makeReq(), createMockRouteParams({ id: TX_UUID }))

    expect(mockCreateJournalEntry).toHaveBeenCalledTimes(1)
    const input = mockCreateJournalEntry.mock.calls[0][3] as {
      lines: Array<{ account_number: string; debit_amount: number; credit_amount: number }>
    }
    expect(input.lines.find((l) => l.account_number === '1930')?.credit_amount).toBe(1001)
    expect(input.lines.some((l) => l.account_number === '2893')).toBe(false)
  })

  it('credits the transaction\'s own linked cash account when it is not the primary 1930', async () => {
    enqueue({
      data: {
        id: TX_UUID,
        company_id: 'company-1',
        amount: -500,
        currency: 'SEK',
        amount_sek: null,
        supplier_invoice_id: null,
        cash_account_id: 'ca-1940',
        date: '2026-02-01',
      },
      error: null,
    })
    enqueue({
      data: {
        id: SI_UUID,
        currency: 'SEK',
        exchange_rate: null,
        status: 'registered',
        remaining_amount: 500,
        paid_amount: 0,
        supplier: { supplier_type: 'swedish_business' },
        items: [],
      },
      error: null,
    })
    enqueue({ data: [], error: null }) // transaction_voucher_links (booked-row gate)
    enqueue({ data: [], error: null }) // posted verifikat booked from the row: none
    enqueue({ data: { accounting_method: 'accrual' }, error: null })
    enqueue({ data: { ledger_account: '1940', currency: 'SEK' }, error: null }) // cash_accounts lookup
    enqueue({ data: [{ id: TX_UUID }], error: null }) // transactions claim (CAS)
    enqueue({ data: [{ id: SI_UUID }], error: null })
    enqueue({ data: null, error: null })

    await POST(makeReq(), createMockRouteParams({ id: TX_UUID }))

    const input = mockCreateJournalEntry.mock.calls[0][3] as {
      lines: Array<{ account_number: string; debit_amount: number; credit_amount: number }>
    }
    expect(input.lines.find((l) => l.account_number === '1940')?.credit_amount).toBe(500)
  })

  it('defaults to 1930 when the transaction has no linked cash account', async () => {
    enqueueHappyPath({
      transaction: { amount: -750, currency: 'SEK' },
      invoice: { currency: 'SEK', remaining_amount: 750 },
    })
    await POST(makeReq(), createMockRouteParams({ id: TX_UUID }))
    const input = mockCreateJournalEntry.mock.calls[0][3] as {
      lines: Array<{ account_number: string; debit_amount: number; credit_amount: number }>
    }
    expect(input.lines.find((l) => l.account_number === '1930')?.credit_amount).toBe(750)
  })

  it('aborts with 500 BOOKKEEPING_DATABASE_ERROR (mutates nothing) when the cash_accounts lookup errors', async () => {
    // Regression: an explicit cash_account_id almost certainly resolves to a
    // non-1930 account, so a transient lookup failure must not silently
    // degrade to 1930 (same misbooking risk this whole fix exists to close,
    // just triggered by infra flakiness instead of a stale setting). The
    // request should fail before any state mutation, not book to a guessed
    // account.
    enqueue({
      data: {
        id: TX_UUID,
        company_id: 'company-1',
        amount: -600,
        currency: 'SEK',
        amount_sek: null,
        supplier_invoice_id: null,
        cash_account_id: 'ca-broken',
        date: '2026-02-01',
      },
      error: null,
    })
    enqueue({
      data: {
        id: SI_UUID,
        currency: 'SEK',
        exchange_rate: null,
        status: 'registered',
        remaining_amount: 600,
        paid_amount: 0,
        supplier: { supplier_type: 'swedish_business' },
        items: [],
      },
      error: null,
    })
    enqueue({ data: [], error: null }) // transaction_voucher_links (booked-row gate)
    enqueue({ data: [], error: null }) // posted verifikat booked from the row: none
    enqueue({ data: { accounting_method: 'accrual' }, error: null })
    enqueue({ data: null, error: { message: 'connection reset' } }) // cash_accounts lookup errors

    const res = await POST(makeReq(), createMockRouteParams({ id: TX_UUID }))
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(res)

    expect(status).toBe(500)
    expect(body.error.code).toBe('BOOKKEEPING_DATABASE_ERROR')
    expect(mockCreateJournalEntry).not.toHaveBeenCalled()
  })
})

describe('POST /api/transactions/[id]/match-supplier-invoice: settlement account on FX and cash-method branches', () => {
  // Regression locks for #1000: the FX branch (createSupplierInvoicePaymentEntry)
  // and cash-method branch (createSupplierInvoiceCashEntry) must receive the
  // resolved settlement account, not fall back to their internal 1930 default
  // whenever the transaction is linked to a different cash account.
  it('FX branch: passes the linked non-1930 account to createSupplierInvoicePaymentEntry', async () => {
    enqueueHappyPath({
      transaction: { amount: -2400, currency: 'SEK', cash_account_id: 'ca-1940' },
      invoice: { currency: 'EUR', exchange_rate: 10.6254, remaining_amount: 225 },
      cashAccountLedger: '1940',
    })
    const res = await POST(makeReq(), createMockRouteParams({ id: TX_UUID }))
    expect(res.status).toBe(200)
    expect(mockCreatePaymentEntry).toHaveBeenCalledTimes(1)
    const args = mockCreatePaymentEntry.mock.calls[0]
    // Confirm the FX branch actually ran: booked 2390.72, paid 2400 -> loss 9.28.
    expect(args[6]).toBeCloseTo(-9.28, 2)
    expect(args[8]).toBe('1940')
  })

  it('FX branch: falls back to 1930 when the transaction has no linked cash account', async () => {
    enqueueHappyPath({
      transaction: { amount: -2400, currency: 'SEK' },
      invoice: { currency: 'EUR', exchange_rate: 10.6254, remaining_amount: 225 },
    })
    const res = await POST(makeReq(), createMockRouteParams({ id: TX_UUID }))
    expect(res.status).toBe(200)
    expect(mockCreatePaymentEntry.mock.calls[0][8]).toBe('1930')
  })

  it('cash-method branch: passes the linked non-1930 account to createSupplierInvoiceCashEntry', async () => {
    enqueueHappyPath({
      transaction: { amount: -500, currency: 'SEK', cash_account_id: 'ca-1940' },
      invoice: { currency: 'SEK', remaining_amount: 500 },
      accountingMethod: 'cash',
      cashAccountLedger: '1940',
    })
    const res = await POST(makeReq(), createMockRouteParams({ id: TX_UUID }))
    expect(res.status).toBe(200)
    expect(mockCreateCashEntry).toHaveBeenCalledTimes(1)
    expect(mockCreatePaymentEntry).not.toHaveBeenCalled()
    const args = mockCreateCashEntry.mock.calls[0]
    expect(args[8]).toBe('1940')
    // Pure SEK settlement: the bank amount is handed over so a sub-krona
    // difference to the invoice total can land on 3740 (#2852). An exact
    // amount, as here, books exactly as before.
    expect(args[9]).toBe(500)
  })

  it('cash-method branch: falls back to 1930 when the transaction has no linked cash account', async () => {
    enqueueHappyPath({
      transaction: { amount: -500, currency: 'SEK' },
      invoice: { currency: 'SEK', remaining_amount: 500 },
      accountingMethod: 'cash',
    })
    const res = await POST(makeReq(), createMockRouteParams({ id: TX_UUID }))
    expect(res.status).toBe(200)
    expect(mockCreateCashEntry.mock.calls[0][8]).toBe('1930')
  })
})

describe('POST /api/transactions/[id]/match-supplier-invoice: non-FX paths', () => {
  it('returns 200 with the expected body shape on the happy path', async () => {
    enqueueHappyPath({
      transaction: { amount: -1000, currency: 'SEK' },
      invoice: { currency: 'SEK', remaining_amount: 1000 },
    })
    const res = await POST(makeReq(), createMockRouteParams({ id: TX_UUID }))
    const { status, body } = await parseJsonResponse<{
      success: boolean
      paid_amount: number
      remaining_amount: number
    }>(res)
    expect(status).toBe(200)
    expect(body.success).toBe(true)
    expect(body.paid_amount).toBe(1000)
    expect(body.remaining_amount).toBe(0)
    const invoiceUpdate = findCalls('supplier_invoices', 'update').at(-1)?.[0]
    expect(invoiceUpdate).toMatchObject({ paid_at: '2026-05-12T12:00:00Z' })
    expect(vi.mocked(eventBus.emit)).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'supplier_invoice.match_confirmed',
        payload: expect.objectContaining({
          supplierInvoice: expect.objectContaining({
            status: 'paid',
            paid_at: '2026-05-12T12:00:00Z',
            paid_amount: 1000,
            remaining_amount: 0,
          }),
          transaction: expect.objectContaining({
            supplier_invoice_id: SI_UUID,
            journal_entry_id: 'je-1',
          }),
        }),
      }),
    )
    // The match settled the supplier invoice in full: supplier_invoice.paid
    // fires exactly once, with the debt settled.
    const paidEmits = vi
      .mocked(eventBus.emit)
      .mock.calls.filter(([event]) => event.type === 'supplier_invoice.paid')
    expect(paidEmits).toHaveLength(1)
    expect(paidEmits[0][0]).toEqual({
      type: 'supplier_invoice.paid',
      payload: {
        supplierInvoice: expect.objectContaining({ id: SI_UUID, status: 'paid', remaining_amount: 0 }),
        paymentAmount: 1000,
        userId: 'user-1',
        companyId: 'company-1',
      },
    })
  })

  // The suggestion pointer must not survive the match that consumes it: this
  // request marks the invoice paid, so a surviving hint would point at a
  // settled invoice. The customer-invoice route has always cleared its own
  // field; this one did not.
  it('clears potential_supplier_invoice_id when it links the matched transaction', async () => {
    enqueueHappyPath({
      transaction: { amount: -1000, currency: 'SEK' },
      invoice: { currency: 'SEK', remaining_amount: 1000 },
    })
    await POST(makeReq(), createMockRouteParams({ id: TX_UUID }))

    const txUpdate = findCalls('transactions', 'update').at(-1)?.[0]
    expect(txUpdate).toMatchObject({
      supplier_invoice_id: SI_UUID,
      potential_supplier_invoice_id: null,
      is_business: true,
    })
  })

  // Issue #1259: the settled invoice's pointer must also be retired from every
  // OTHER transaction that still carries it as an import-time suggestion.
  it('retires the settled invoice suggestion on the other transactions', async () => {
    enqueueHappyPath({
      transaction: { amount: -1000, currency: 'SEK' },
      invoice: { currency: 'SEK', remaining_amount: 1000 },
    })
    await POST(makeReq(), createMockRouteParams({ id: TX_UUID }))

    expect(mockClearSuggestions).toHaveBeenCalledTimes(1)
    expect(mockClearSuggestions).toHaveBeenCalledWith(
      mockSupabase,
      'company-1',
      'supplier_invoice',
      SI_UUID,
      { exceptTransactionId: TX_UUID },
    )
  })

  it('leaves the suggestions alone on a partial payment: the invoice is still matchable', async () => {
    enqueueHappyPath({
      transaction: { amount: -400, currency: 'SEK' },
      invoice: { currency: 'SEK', remaining_amount: 1000 },
    })
    const res = await POST(makeReq(), createMockRouteParams({ id: TX_UUID }))
    const { body } = await parseJsonResponse<{ invoice_status: string }>(res)
    expect(body.invoice_status).toBe('partially_paid')
    expect(mockClearSuggestions).not.toHaveBeenCalled()
    // Still owed money: the match is confirmed, the invoice is not paid.
    const types = vi.mocked(eventBus.emit).mock.calls.map(([event]) => event.type)
    expect(types).toContain('supplier_invoice.match_confirmed')
    expect(types).not.toContain('supplier_invoice.paid')
  })

  it('öresavrundning: a whole-krona Bankgiro payment settles an öre-bearing invoice in full via 3740', async () => {
    // The reported bug: invoice 11 231,25, bank paid 11 231 → previously left
    // 0,25 stranded as partially_paid. Now → paid, with 0,25 booked to 3740.
    enqueueHappyPath({
      transaction: { amount: -11231, currency: 'SEK' },
      invoice: { currency: 'SEK', remaining_amount: 11231.25 },
    })
    const res = await POST(makeReq(), createMockRouteParams({ id: TX_UUID }))
    const { status, body } = await parseJsonResponse<{
      invoice_status: string
      paid_amount: number
      remaining_amount: number
    }>(res)
    expect(status).toBe(200)
    expect(body.invoice_status).toBe('paid')
    expect(body.remaining_amount).toBe(0)
    expect(body.paid_amount).toBe(11231.25)
    expect(mockCreatePaymentEntry.mock.calls[0][11]).toBe(11231.25)
    const input = mockCreateJournalEntry.mock.calls[0][3] as {
      lines: Array<{ account_number: string; debit_amount: number; credit_amount: number }>
    }
    expect(input.lines.find((l) => l.account_number === '2440')?.debit_amount).toBe(11231.25)
    expect(input.lines.find((l) => l.account_number === '1930')?.credit_amount).toBe(11231)
    expect(input.lines.find((l) => l.account_number === '3740')?.credit_amount).toBe(0.25)
  })

  it('returns 400 MATCH_SI_AMOUNT_EXCEEDS_REMAINING when tx exceeds invoice remaining past the bank fee cap', async () => {
    // Tx pays out 12 000 SEK, invoice has 5 000 SEK remaining. The 7 000 kr
    // excess is above RESIDUAL_MAX_AMOUNT, so it is a missing booking rather
    // than a bank fee: the guard rejects so the user routes the excess through
    // the split-payment flow instead of pushing paid_amount past the total.
    enqueue({
      data: {
        id: TX_UUID,
        company_id: 'company-1',
        amount: -12000,
        currency: 'SEK',
        amount_sek: null,
        supplier_invoice_id: null,
        date: '2026-05-12',
      },
      error: null,
    })
    enqueue({
      data: {
        id: SI_UUID,
        currency: 'SEK',
        exchange_rate: null,
        status: 'registered',
        remaining_amount: 5000,
        paid_amount: 0,
        supplier: { supplier_type: 'swedish_business' },
        items: [],
      },
      error: null,
    })
    enqueue({ data: [], error: null }) // transaction_voucher_links (booked-row gate)
    enqueue({ data: [], error: null }) // posted verifikat booked from the row: none
    enqueue({ data: { accounting_method: 'accrual' }, error: null })

    const res = await POST(makeReq(), createMockRouteParams({ id: TX_UUID }))
    const { status, body } = await parseJsonResponse<{ error: unknown }>(res)
    expect(status).toBe(400)
    expect((body.error as { code: string }).code).toBe('MATCH_SI_AMOUNT_EXCEEDS_REMAINING')
    const details = (body.error as { details: Record<string, number> }).details
    expect(details.transaction_amount).toBe(12000)
    expect(details.remaining_amount).toBe(5000)
    expect(details.excess).toBe(7000)
  })

  it('succeeds for an overdue invoice (status is a valid CAS target)', async () => {
    // Regression: CAS guard previously omitted 'overdue', so selecting an overdue
    // invoice from SupplierInvoicePicker would commit a JE, fail the update, orphan
    // the voucher, and return MATCH_SI_NOT_OPEN.
    enqueueHappyPath({
      transaction: { amount: -1000, currency: 'SEK' },
      invoice: { currency: 'SEK', remaining_amount: 1000, status: 'overdue' },
    })
    const res = await POST(makeReq(), createMockRouteParams({ id: TX_UUID }))
    expect(res.status).toBe(200)
  })

  it('does NOT trigger the overshoot guard on a cross-currency row inside the limit', async () => {
    // SEK transaction paying a EUR invoice, 4 % over the rate: a card rate.
    // The band reads it as the whole remainder, so the guard must not fire.
    enqueueHappyPath({
      transaction: { amount: -2400, currency: 'SEK' },
      invoice: { currency: 'EUR', remaining_amount: 200, exchange_rate: 11.5 },
    })
    const res = await POST(makeReq(), createMockRouteParams({ id: TX_UUID }))
    expect(res.status).toBe(200)
  })

  it('refuses a SEK row past the limit of a foreign remainder: never a kursförlust of 7 700 kr', async () => {
    enqueueHappyPath({
      transaction: { amount: -10000, currency: 'SEK' },
      invoice: { currency: 'EUR', remaining_amount: 200, exchange_rate: 11.5 },
    })
    const res = await POST(makeReq(), createMockRouteParams({ id: TX_UUID }))
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(res)
    expect(status).toBe(400)
    expect(body.error.code).toBe('MATCH_SI_AMOUNT_EXCEEDS_REMAINING')
    expect(mockCreatePaymentEntry).not.toHaveBeenCalled()
  })

  it('asks for the payment-day rate of the invoice currency on a cross-currency row, and only then', async () => {
    enqueueHappyPath({
      transaction: { amount: -2400, currency: 'SEK' },
      invoice: { currency: 'EUR', remaining_amount: 200, exchange_rate: 11.5 },
    })
    await POST(makeReq(), createMockRouteParams({ id: TX_UUID }))
    expect(mockFetchExchangeRate).toHaveBeenCalledWith('EUR', new Date('2026-05-12'), expect.anything())

    mockFetchExchangeRate.mockClear()
    enqueueHappyPath({
      transaction: { amount: -500, currency: 'SEK' },
      invoice: { currency: 'SEK', remaining_amount: 500 },
    })
    await POST(makeReq(), createMockRouteParams({ id: TX_UUID }))
    expect(mockFetchExchangeRate).not.toHaveBeenCalled()
  })

  it('reads a part of the remainder at the payment-day rate: half a payment is a partial, not a gain', async () => {
    mockFetchExchangeRate.mockResolvedValue({ currency: 'EUR', rate: 11.4, date: '2026-05-12' })
    enqueueHappyPath({
      transaction: { amount: -5700, currency: 'SEK' },
      invoice: { currency: 'EUR', remaining_amount: 1000, exchange_rate: 11.3 },
    })
    const res = await POST(makeReq(), createMockRouteParams({ id: TX_UUID }))
    expect(res.status).toBe(200)
    const args = mockCreatePaymentEntry.mock.calls[0]
    // 500 EUR at the booking rate off 2440, 5 700 kr off the bank, 50 kr the loss.
    expect(args[4]).toBe(5650)
    expect(args[6]).toBeCloseTo(-50, 2)
    expect(findCalls('supplier_invoices', 'update').at(-1)![0]).toMatchObject({ status: 'partially_paid', remaining_amount: 500 })
  })

  it('clears what 2440 carries on a full settlement, not the rate', async () => {
    // The carried figure comes through the door's ledger read, in the queue.
    enqueueHappyPath({
      transaction: { amount: -1965.43, currency: 'SEK' },
      invoice: { currency: 'EUR', remaining_amount: 176.7, exchange_rate: 11.123 },
      carriedSek: 1965.44,
    })
    const res = await POST(makeReq(), createMockRouteParams({ id: TX_UUID }))
    expect(res.status).toBe(200)
    const args = mockCreatePaymentEntry.mock.calls[0]
    expect(args[4]).toBe(1965.44)
    expect(args[6]).toBeCloseTo(0.01, 2)
  })
})

describe('POST /api/transactions/[id]/match-supplier-invoice: kontantmetoden invoice without rows', () => {
  // A registered SEK invoice that holds only a header (no supplier_invoice_items)
  // paid by a bank row of the same amount. The cash verifikat books the
  // purchase from the rows, so it had no amounts: the engine refused it at
  // posting and the route answered JOURNAL_ENTRY_NOT_BALANCED ("debits (0) !=
  // credits (0)"). Refused before anything is written instead.
  function enqueueRowless(opts: { lines?: boolean } = {}) {
    enqueue({
      data: {
        id: TX_UUID, company_id: 'company-1', amount: -1250, currency: 'SEK', amount_sek: null,
        supplier_invoice_id: null, journal_entry_id: null, cash_account_id: null, document_id: null,
        date: '2026-05-12',
      },
      error: null,
    })
    enqueue({
      data: {
        id: SI_UUID, currency: 'SEK', exchange_rate: null, status: 'registered', total: 1250,
        subtotal: 1250, vat_amount: 0, remaining_amount: 1250, paid_amount: 0,
        registration_journal_entry_id: null, supplier: { supplier_type: 'swedish_business' }, items: [],
      },
      error: null,
    })
    enqueue({ data: [], error: null }) // transaction_voucher_links (booked-row gate)
    enqueue({ data: [], error: null }) // posted verifikat booked from the row: none
    enqueue({ data: { accounting_method: 'cash' }, error: null })
    enqueue({ data: [], error: null }) // cash_accounts: the 1930 fallback
    if (opts.lines) {
      enqueue({ data: [{ id: TX_UUID }], error: null }) // the row claim
      enqueue({ data: [{ id: SI_UUID }], error: null }) // the invoice CAS
      enqueue({ data: { id: 'pay-1' }, error: null }) // supplier_invoice_payments
    }
  }

  it('answers 409 SI_CASH_NO_ROWS and writes nothing', async () => {
    enqueueRowless()
    const res = await POST(makeReq(), createMockRouteParams({ id: TX_UUID }))
    const { status, body } = await parseJsonResponse<{ error: { code: string; message: string } }>(res)
    expect(status).toBe(409)
    expect(body.error.code).toBe('SI_CASH_NO_ROWS')
    expect(body.error.message).toMatch(/saknar rader/)
    expect(mockCreateCashEntry).not.toHaveBeenCalled()
    expect(mockCreateJournalEntry).not.toHaveBeenCalled()
    expect(findCalls('transactions', 'update')).toHaveLength(0)
    expect(findCalls('supplier_invoices', 'update')).toHaveLength(0)
    expect(findCalls('supplier_invoice_payments', 'insert')).toHaveLength(0)
  })

  it('books the person\'s own rows for it', async () => {
    enqueueRowless({ lines: true })
    const lines = [
      { account_number: '6540', debit_amount: 1250, credit_amount: 0 },
      { account_number: '1930', debit_amount: 0, credit_amount: 1250 },
    ]
    const req = new Request(`http://localhost/api/transactions/${TX_UUID}/match-supplier-invoice`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ supplier_invoice_id: SI_UUID, lines }),
    })
    const res = await POST(req, createMockRouteParams({ id: TX_UUID }))
    expect(res.status).toBe(200)
    expect(mockCreateCashEntry).not.toHaveBeenCalled()
    expect(mockCreateJournalEntry).toHaveBeenCalledTimes(1)
    const input = mockCreateJournalEntry.mock.calls[0][3] as { source_type: string; lines: Array<{ account_number: string }> }
    expect(input.source_type).toBe('supplier_invoice_cash_payment')
    expect(input.lines.map((l) => l.account_number)).toEqual(['6540', '1930'])
  })
})

describe('POST /api/transactions/[id]/match-supplier-invoice: cash method + FX', () => {
  it('full cross-currency settlement books at the payment rate (no FX-unsupported error)', async () => {
    // Cash method, SEK account paying a 25 USD invoice. The invoice's stored
    // rate (9.20 → 230 SEK) differs from the 239 SEK that actually left the
    // bank: previously this was blocked. It must now succeed and hand the
    // cash builder the real bank SEK so 1930 matches the bank line.
    enqueueHappyPath({
      transaction: { amount: -239, currency: 'SEK' },
      invoice: { currency: 'USD', exchange_rate: 9.20, remaining_amount: 25 },
      accountingMethod: 'cash',
    })
    const res = await POST(makeReq(), createMockRouteParams({ id: TX_UUID }))
    expect(res.status).toBe(200)
    expect(mockCreateCashEntry).toHaveBeenCalledTimes(1)
    expect(mockCreatePaymentEntry).not.toHaveBeenCalled()
    // settledBankSek is the 10th positional arg (index 9).
    expect(mockCreateCashEntry.mock.calls[0][9]).toBe(239)
  })

  it('full same-currency foreign settlement passes the actual bank SEK to the cash builder', async () => {
    // 19 USD invoice paid from a USD card showing amount_sek = 175.28, while
    // the invoice was captured at 9.20 (174.80). Full settlement → booked at
    // the payment rate (175.28), no kursdifferens.
    enqueueHappyPath({
      transaction: { amount: -19, currency: 'USD', amount_sek: -175.28 },
      invoice: { currency: 'USD', exchange_rate: 9.20, remaining_amount: 19 },
      accountingMethod: 'cash',
    })
    const res = await POST(makeReq(), createMockRouteParams({ id: TX_UUID }))
    expect(res.status).toBe(200)
    expect(mockCreateCashEntry.mock.calls[0][9]).toBe(175.28)
  })

  it('foreign tx with no amount_sek books at the invoice rate, not the raw foreign amount', async () => {
    // The bank line carries no stored SEK (amount_sek null). The old fallback
    // treated 19 USD as 19 SEK → "19 kr". We must instead use the invoice's
    // rate (≈175 kr): no settledBankSek override is passed (FX diff is 0,
    // there's no independent bank figure) and the entry is NOT blocked.
    enqueueHappyPath({
      transaction: { amount: -19, currency: 'USD', amount_sek: null },
      invoice: { currency: 'USD', exchange_rate: 9.225, remaining_amount: 19 },
      accountingMethod: 'cash',
    })
    const res = await POST(makeReq(), createMockRouteParams({ id: TX_UUID }))
    expect(res.status).toBe(200)
    expect(mockCreateCashEntry).toHaveBeenCalledTimes(1)
    // No bogus settledBankSek=19 override: the builder uses the invoice rate.
    expect(mockCreateCashEntry.mock.calls[0][9]).toBeUndefined()
  })

  it('PARTIAL foreign payment under the cash method is still rejected', async () => {
    // Paying only 10 of 19 USD remaining. The cash builder books the whole
    // invoice, so a partial bank amount cannot pin the entry: still blocked.
    enqueueHappyPath({
      transaction: { amount: -10, currency: 'USD', amount_sek: -92.25 },
      invoice: { currency: 'USD', exchange_rate: 9.20, remaining_amount: 19 },
      accountingMethod: 'cash',
    })
    const res = await POST(makeReq(), createMockRouteParams({ id: TX_UUID }))
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(res)
    expect(status).toBe(400)
    expect(body.error.code).toBe('MATCH_SI_CASH_FX_UNSUPPORTED')
    expect(mockCreateCashEntry).not.toHaveBeenCalled()
  })

  // #2852: the öre band used to be accrual-only, because the cash builder
  // credited the payment account with the exact öre total: absorbing would
  // have marked the invoice paid while 1930 silently drifted from the bank row.
  // The builder now credits the bank amount and books the residual on 3740,
  // so a whole-krona payment settles a kontantmetoden invoice in full too.
  it('absorbs öre under the cash method: a rounded-DOWN whole-krona row settles in full and hands the builder the bank amount', async () => {
    enqueueHappyPath({
      transaction: { amount: -11231, currency: 'SEK' },
      invoice: { currency: 'SEK', remaining_amount: 11231.25 },
      accountingMethod: 'cash',
    })
    const res = await POST(makeReq(), createMockRouteParams({ id: TX_UUID }))
    const { status, body } = await parseJsonResponse<{
      invoice_status: string
      remaining_amount: number
      paid_amount: number
    }>(res)
    expect(status).toBe(200)
    expect(mockCreateCashEntry).toHaveBeenCalledTimes(1)
    expect(mockCreateCashEntry.mock.calls[0][9]).toBe(11231)
    expect(body.invoice_status).toBe('paid')
    expect(body.remaining_amount).toBe(0)
    // The debt settled, not the cash moved: the 0,25 lives on 3740.
    expect(body.paid_amount).toBe(11231.25)
  })

  it('absorbs öre under the cash method: a rounded-UP whole-krona row is not an overshoot', async () => {
    enqueueHappyPath({
      transaction: { amount: -1235, currency: 'SEK' },
      invoice: { currency: 'SEK', remaining_amount: 1234.56 },
      accountingMethod: 'cash',
    })
    const res = await POST(makeReq(), createMockRouteParams({ id: TX_UUID }))
    expect(res.status).toBe(200)
    expect(mockCreateCashEntry.mock.calls[0][9]).toBe(1235)
  })

  it('a shortfall of a krona or more under the cash method is still a partial, and still rejected', async () => {
    enqueueHappyPath({
      transaction: { amount: -11230, currency: 'SEK' },
      invoice: { currency: 'SEK', remaining_amount: 11231.25 },
      accountingMethod: 'cash',
    })
    const res = await POST(makeReq(), createMockRouteParams({ id: TX_UUID }))
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(res)
    expect(status).toBe(400)
    expect(body.error.code).toBe('SI_CASH_PARTIAL_UNSUPPORTED')
    expect(mockCreateCashEntry).not.toHaveBeenCalled()
    expect(mockCreateJournalEntry).not.toHaveBeenCalled()
  })

  it('an overshoot of a krona or more under the cash method settles in full with the excess as a bank fee', async () => {
    enqueueHappyPath({
      transaction: { amount: -1236, currency: 'SEK' },
      invoice: { currency: 'SEK', remaining_amount: 1234.56 },
      accountingMethod: 'cash',
    })
    const res = await POST(makeReq(), createMockRouteParams({ id: TX_UUID }))
    expect(res.status).toBe(200)
    const args = mockCreateCashEntry.mock.calls[0]
    expect(args[9]).toBe(1234.56) // settledBankSek: the invoice part
    expect(args[11]).toBe(1.44) // bankFeeSek
  })

  it('a previously part-paid kontantmetoden invoice stays blocked even when the row is within the öre band', async () => {
    // The rounding residual belongs to the one settling payment of a fully
    // unpaid invoice; the cash builder books the whole invoice and cannot
    // complete a partial.
    enqueueHappyPath({
      transaction: { amount: -500, currency: 'SEK' },
      invoice: { currency: 'SEK', paid_amount: 500, remaining_amount: 500.4 },
      accountingMethod: 'cash',
    })
    const res = await POST(makeReq(), createMockRouteParams({ id: TX_UUID }))
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(res)
    expect(status).toBe(400)
    expect(body.error.code).toBe('SI_CASH_PARTIAL_UNSUPPORTED')
    expect(mockCreateCashEntry).not.toHaveBeenCalled()
  })
})

describe('POST /api/transactions/[id]/match-supplier-invoice: the row\'s underlag', () => {
  it('runs the one underlag step on the payment verifikat', async () => {
    enqueueHappyPath({
      transaction: { amount: -1000, currency: 'SEK', document_id: '33333333-3333-4333-8333-333333333333' },
      invoice: { currency: 'SEK', remaining_amount: 1000 },
    })

    const res = await POST(makeReq(), createMockRouteParams({ id: TX_UUID }))
    const { body } = await parseJsonResponse<{ journal_entry_id: string }>(res)

    expect(res.status).toBe(200)
    expect(mockPropagateUnderlag).toHaveBeenCalledTimes(1)
    expect(mockPropagateUnderlag).toHaveBeenCalledWith(mockSupabase, 'company-1', TX_UUID, body.journal_entry_id)
  })
})

describe('POST /api/transactions/[id]/match-supplier-invoice: payment JE failure aborts', () => {
  // Regression: the route used to catch a JE-creation failure and proceed:   // marking the invoice paid with NO payment voucher. That half-state is
  // unrecoverable (mark-paid rejects 'paid', match rejects linked txs), so a
  // failed voucher must now fail the whole match before any state mutation.

  it('returns 500 MATCH_SI_JE_FAILED and mutates nothing when the engine throws (pure-SEK path)', async () => {
    // Only the 3 reads enqueued: if the route (incorrectly) proceeded to the
    // invoice update, the empty queue would surface as MATCH_SI_NOT_OPEN.
    enqueueHappyPath({
      transaction: { amount: -29890, currency: 'SEK' },
      invoice: { currency: 'SEK', remaining_amount: 29890 },
    })
    mockCreateJournalEntry.mockRejectedValue(new Error('boom'))

    const res = await POST(makeReq(), createMockRouteParams({ id: TX_UUID }))
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(res)
    expect(status).toBe(500)
    expect(body.error.code).toBe('MATCH_SI_JE_FAILED')
  })

  it('maps a bookkeeping error (missing account) to its structured code and aborts', async () => {
    enqueueHappyPath({
      transaction: { amount: -11231, currency: 'SEK' },
      invoice: { currency: 'SEK', remaining_amount: 11231.25 },
    })
    mockCreateJournalEntry.mockRejectedValue(new AccountsNotInChartError(['3740']))

    const res = await POST(makeReq(), createMockRouteParams({ id: TX_UUID }))
    const { status, body } = await parseJsonResponse<{
      error: { code: string; details?: { account_numbers?: string[] } }
    }>(res)
    expect(status).toBeGreaterThanOrEqual(400)
    expect(body.error.code).toBe(new AccountsNotInChartError(['3740']).code)
    expect(body.error.details?.account_numbers).toEqual(['3740'])
  })

  it('returns MATCH_SI_JE_FAILED when the engine resolves without an entry', async () => {
    enqueueHappyPath({
      transaction: { amount: -100, currency: 'SEK' },
      invoice: { currency: 'SEK', remaining_amount: 100 },
    })
    mockCreateJournalEntry.mockResolvedValue(null)

    const res = await POST(makeReq(), createMockRouteParams({ id: TX_UUID }))
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(res)
    expect(status).toBe(500)
    expect(body.error.code).toBe('MATCH_SI_JE_FAILED')
  })
})

describe('POST /api/transactions/[id]/match-supplier-invoice: bank fee on top of the invoice', () => {
  it('settles a EUR invoice in full and passes the card fee to the payment entry', async () => {
    // Invoice 1 739,43 EUR booked at 11,055 (19 229,40 kr on 2440). The card
    // drew 1 749,70 EUR = 19 382,30 kr: the invoice plus a 10,27 EUR fee.
    // Fee at the bank row's rate: 19 382,30 × 10,27 / 1 749,70 = 113,77 kr.
    // Invoice part: 19 268,53 kr, so kursförlust 19 229,40 − 19 268,53 = −39,13.
    enqueueHappyPath({
      transaction: { amount: -1749.7, currency: 'EUR', amount_sek: -19382.3 },
      invoice: { currency: 'EUR', exchange_rate: 11.055, remaining_amount: 1739.43 },
    })
    const res = await POST(makeReq(), createMockRouteParams({ id: TX_UUID }))
    const { status, body } = await parseJsonResponse<{
      invoice_status: string
      paid_amount: number
      remaining_amount: number
    }>(res)
    expect(status).toBe(200)
    expect(body.invoice_status).toBe('paid')
    expect(body.paid_amount).toBe(1739.43)
    expect(body.remaining_amount).toBe(0)
    const args = mockCreatePaymentEntry.mock.calls[0]
    expect(args[4]).toBe(19229.4) // 2440 at the booked SEK
    expect(args[6]).toBe(-39.13) // kursförlust on the invoice part only
    expect(args[10]).toBe(113.77) // bank fee
    expect(findCalls('supplier_invoice_payments', 'insert').at(-1)?.[0]).toMatchObject({
      amount: 1739.43,
    })
  })

  it('books a SEK overpayment as 2440 in full, the whole bank row on 1930 and the excess on 6570', async () => {
    enqueueHappyPath({
      transaction: { amount: -1050, currency: 'SEK' },
      invoice: { currency: 'SEK', remaining_amount: 1000 },
    })
    const res = await POST(makeReq(), createMockRouteParams({ id: TX_UUID }))
    expect(res.status).toBe(200)
    const input = mockCreateJournalEntry.mock.calls[0][3] as {
      lines: Array<{ account_number: string; debit_amount: number; credit_amount: number }>
    }
    expect(input.lines).toEqual([
      expect.objectContaining({ account_number: '2440', debit_amount: 1000, credit_amount: 0 }),
      expect.objectContaining({ account_number: '1930', debit_amount: 0, credit_amount: 1050 }),
      expect.objectContaining({ account_number: '6570', debit_amount: 50, credit_amount: 0 }),
    ])
  })
})

describe('POST /api/transactions/[id]/match-supplier-invoice: the settled invoice dimensions', () => {
  // The payment verifikat re-propagates the invoice's default_dimensions onto
  // every leg, as the v1 door always did: the pure-SEK branch used to hand-build
  // its lines and drop them, 2440, 3740 and the 6570 bank fee alike.
  const BAG = { '6': 'P1', '1': 'KS1' }

  type BookedLine = {
    account_number: string
    debit_amount: number
    credit_amount: number
    dimensions?: Record<string, string>
  }

  it.each([
    ['öresavrundning', 11231.25, 11231, ['2440', '1930', '3740']],
    ['a bank fee on top of the invoice', 1000, 1050, ['2440', '1930', '6570']],
    ['an exact payment', 1000, 1000, ['2440', '1930']],
    ['a partial payment', 1000, 400, ['2440', '1930']],
  ])('tags every leg of a pure-SEK settlement (%s)', async (_label, remaining, cash, accounts) => {
    enqueueHappyPath({
      transaction: { amount: -cash, currency: 'SEK' },
      invoice: { currency: 'SEK', remaining_amount: remaining, default_dimensions: BAG },
    })
    const res = await POST(makeReq(), createMockRouteParams({ id: TX_UUID }))
    expect(res.status).toBe(200)
    const { lines } = mockCreateJournalEntry.mock.calls[0][3] as { lines: BookedLine[] }
    expect(lines.map((l) => l.account_number)).toEqual(accounts)
    for (const line of lines) expect(line.dimensions).toEqual(BAG)
  })

  it('tags the kursvinst leg of a foreign invoice paid from a SEK account', async () => {
    // 100 EUR booked at 11.00 = 1 100 kr on 2440; the bank paid 1 080 kr.
    enqueueHappyPath({
      transaction: { amount: -1080, currency: 'SEK' },
      invoice: { currency: 'EUR', exchange_rate: 11, remaining_amount: 100, default_dimensions: BAG },
    })
    const res = await POST(makeReq(), createMockRouteParams({ id: TX_UUID }))
    expect(res.status).toBe(200)
    const { lines } = mockCreateJournalEntry.mock.calls[0][3] as { lines: BookedLine[] }
    expect(lines.map((l) => [l.account_number, l.debit_amount, l.credit_amount, l.dimensions])).toEqual([
      ['2440', 1100, 0, BAG],
      ['1930', 0, 1080, BAG],
      ['3960', 0, 20, BAG],
    ])
  })

  it('books an untagged invoice with untagged lines, as before', async () => {
    enqueueHappyPath({
      transaction: { amount: -11231, currency: 'SEK' },
      invoice: { currency: 'SEK', remaining_amount: 11231.25 },
    })
    const res = await POST(makeReq(), createMockRouteParams({ id: TX_UUID }))
    expect(res.status).toBe(200)
    const { lines } = mockCreateJournalEntry.mock.calls[0][3] as { lines: BookedLine[] }
    expect(lines).toHaveLength(3)
    for (const line of lines) expect(line.dimensions).toBeUndefined()
  })

  it.each([
    ['a pure-SEK settlement', 'SEK', null],
    ['a foreign settlement', 'EUR', 11],
  ])('answers 400 INVOICE_PAID_NO_FISCAL_PERIOD for %s outside an open period, booking nothing', async (_label, currency, rate) => {
    enqueueHappyPath({
      transaction: { amount: -1000, currency: 'SEK' },
      invoice: { currency, exchange_rate: rate, remaining_amount: currency === 'SEK' ? 1000 : 91 },
    })
    // The answers queued for the booking are dropped: the next read finds no recorded year to follow.
    mockFindFiscalPeriod.mockImplementation(async () => {
      reset()
      return null
    })
    const res = await POST(makeReq(), createMockRouteParams({ id: TX_UUID }))
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(res)
    expect(status).toBe(400)
    expect(body.error.code).toBe('INVOICE_PAID_NO_FISCAL_PERIOD')
    expect(mockCreatePaymentEntry).not.toHaveBeenCalled()
    expect(mockCreateJournalEntry).not.toHaveBeenCalled()
    expect(findCalls('supplier_invoices', 'update')).toHaveLength(0)
  })
})

describe('POST /api/transactions/[id]/match-supplier-invoice: user-edited lines', () => {
  function makeLinesReq(lines: unknown[]) {
    return new Request(`http://localhost/api/transactions/${TX_UUID}/match-supplier-invoice`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ supplier_invoice_id: SI_UUID, lines }),
    })
  }

  it('books each edited line with its own dimensions', async () => {
    enqueueHappyPath({
      transaction: { amount: -1000, currency: 'SEK' },
      invoice: { currency: 'SEK', remaining_amount: 1000 },
    })
    const res = await POST(
      makeLinesReq([
        { account_number: '2440', debit_amount: 1000, credit_amount: 0, dimensions: { '6': 'P1' } },
        { account_number: '1930', debit_amount: 0, credit_amount: 1000, dimensions: { '1': 'KS1' } },
      ]),
      createMockRouteParams({ id: TX_UUID }),
    )
    expect(res.status).toBe(200)
    const input = mockCreateJournalEntry.mock.calls[0][3] as {
      source_type: string
      lines: Array<{ account_number: string; dimensions?: Record<string, string> }>
    }
    expect(input.source_type).toBe('supplier_invoice_paid')
    expect(input.lines.map((l) => [l.account_number, l.dimensions])).toEqual([
      ['2440', { '6': 'P1' }],
      ['1930', { '1': 'KS1' }],
    ])
  })

  it('refuses an edited line whose dimension bag is invalid with 400, booking nothing', async () => {
    const res = await POST(
      makeLinesReq([
        { account_number: '2440', debit_amount: 1000, credit_amount: 0, dimensions: { projekt: 'P1' } },
        { account_number: '1930', debit_amount: 0, credit_amount: 1000 },
      ]),
      createMockRouteParams({ id: TX_UUID }),
    )
    expect(res.status).toBe(400)
    expect(mockCreateJournalEntry).not.toHaveBeenCalled()
  })
})

describe('POST /api/transactions/[id]/match-supplier-invoice: a deferred invoice paid before Bokför', () => {
  const registrationEntry = {
    entry_date: '2026-05-02',
    description: 'Leverantörsfaktura',
    lines: [
      { account_number: '6110', debit_amount: 1912, credit_amount: 0, line_description: null },
      { account_number: '2641', debit_amount: 478, credit_amount: 0, line_description: null },
      { account_number: '2440', debit_amount: 0, credit_amount: 2390, line_description: null },
    ],
    total_debit: 2390,
    total_credit: 2390,
    balanced: true,
    note: '',
  }
  const requiredPlan = {
    ok: true as const,
    required: true as const,
    supplierInvoiceId: SI_UUID,
    entry: registrationEntry,
    payableSek: 2390,
    createsAccrualSchedules: false,
  }

  it('books the registration first, then the 2440 clearing, and names the registration', async () => {
    enqueueHappyPath({
      transaction: { amount: -2390, currency: 'SEK' },
      invoice: { currency: 'SEK', remaining_amount: 2390 },
    })
    vi.mocked(planRegistrationBeforeSettlement).mockResolvedValueOnce(requiredPlan)
    vi.mocked(bookRegistrationBeforeSettlement).mockResolvedValueOnce({
      ok: true,
      journalEntryId: 'je-registration',
      bookedHere: true,
      warnings: [{ code: 'ACCRUAL_SCHEDULE_FAILED', message_sv: 'Periodiseringen saknas.', message_en: 'No accrual schedule.' }],
    })

    const res = await POST(makeReq(), createMockRouteParams({ id: TX_UUID }))
    const { status, body } = await parseJsonResponse<{
      journal_entry_id: string
      registration_journal_entry_id?: string
      warnings?: unknown
    }>(res)

    expect(status).toBe(200)
    expect(body.registration_journal_entry_id).toBe('je-registration')
    // What the registration left undone is said by the match that booked it.
    expect(body.warnings).toEqual([{ code: 'ACCRUAL_SCHEDULE_FAILED', message: 'Periodiseringen saknas.', message_en: 'No accrual schedule.' }])
    expect(vi.mocked(planRegistrationBeforeSettlement)).toHaveBeenCalledWith(
      expect.objectContaining({ companyId: 'company-1', userId: 'user-1' }),
      expect.objectContaining({ id: SI_UUID }),
      { settlementDate: '2026-05-12' },
    )
    const bookOrder = vi.mocked(bookRegistrationBeforeSettlement).mock.invocationCallOrder[0]
    expect(bookOrder).toBeLessThan(mockCreatePaymentEntry.mock.invocationCallOrder[0])
    const input = mockCreateJournalEntry.mock.calls[0][3] as {
      lines: Array<{ account_number: string; debit_amount: number }>
    }
    expect(input.lines.find((l) => l.account_number === '2440')?.debit_amount).toBe(2390)
  })

  it('a payment refused after the registration was booked still says what the registration left undone', async () => {
    enqueueHappyPath({
      transaction: { amount: -2390, currency: 'SEK' },
      invoice: { currency: 'SEK', remaining_amount: 2390 },
    })
    vi.mocked(planRegistrationBeforeSettlement).mockResolvedValueOnce(requiredPlan)
    vi.mocked(bookRegistrationBeforeSettlement).mockResolvedValueOnce({
      ok: true,
      journalEntryId: 'je-registration',
      bookedHere: true,
      warnings: [{ code: 'ACCRUAL_SCHEDULE_FAILED', message_sv: 'Periodiseringen saknas.', message_en: 'No accrual schedule.' }],
    })
    mockCreateJournalEntry.mockRejectedValueOnce(new Error('engine down'))

    const res = await POST(makeReq(), createMockRouteParams({ id: TX_UUID }))
    const { status, body } = await parseJsonResponse<{ error: { code: string }; warnings?: unknown }>(res)

    expect(status).toBeGreaterThanOrEqual(400)
    expect(body.error.code).toBe('MATCH_SI_JE_FAILED')
    // The same match again finds the registration booked, so nothing says it later.
    expect(body.warnings).toEqual([{ code: 'ACCRUAL_SCHEDULE_FAILED', message: 'Periodiseringen saknas.', message_en: 'No accrual schedule.' }])
  })

  it('clears what the registration will leave on 2440, off its dry run: no voucher holds it yet', async () => {
    // 141.36 + 35.34 EUR at 11.123: the registration credits 1965.44, the rate says 1965.43.
    mockFetchExchangeRate.mockResolvedValue({ currency: 'EUR', rate: 11.123, date: '2026-05-12' })
    enqueueHappyPath({
      transaction: { amount: -1965.43, currency: 'SEK' },
      invoice: { currency: 'EUR', exchange_rate: 11.123, remaining_amount: 176.7 },
      noLedgerRead: true,
    })
    vi.mocked(planRegistrationBeforeSettlement).mockResolvedValueOnce({ ...requiredPlan, payableSek: 1965.44 })
    vi.mocked(bookRegistrationBeforeSettlement).mockResolvedValueOnce({
      ok: true,
      journalEntryId: 'je-registration',
      bookedHere: true,
      warnings: [],
    })

    const res = await POST(makeReq(), createMockRouteParams({ id: TX_UUID }))

    expect(res.status).toBe(200)
    const args = mockCreatePaymentEntry.mock.calls[0]
    expect(args[4]).toBe(1965.44)
    expect(args[6]).toBeCloseTo(0.01, 2)
  })

  it('a refused registration refuses the match: no payment verifikat, no ledger update, no link', async () => {
    enqueueHappyPath({
      transaction: { amount: -2390, currency: 'SEK' },
      invoice: { currency: 'SEK', remaining_amount: 2390 },
    })
    vi.mocked(planRegistrationBeforeSettlement).mockResolvedValueOnce({
      ok: false,
      code: 'SI_ACCRUED_COST_PERIOD_LOCKED',
      details: { registration_first: true, supplier_invoice_id: SI_UUID },
    })

    const res = await POST(makeReq(), createMockRouteParams({ id: TX_UUID }))
    const { status, body } = await parseJsonResponse<{
      error: { code: string; details?: Record<string, unknown> }
    }>(res)

    expect(status).toBe(400)
    expect(body.error.code).toBe('SI_ACCRUED_COST_PERIOD_LOCKED')
    expect(body.error.details).toMatchObject({ registration_first: true })
    expect(vi.mocked(bookRegistrationBeforeSettlement)).not.toHaveBeenCalled()
    expect(mockCreatePaymentEntry).not.toHaveBeenCalled()
    expect(mockCreateJournalEntry).not.toHaveBeenCalled()
    expect(findCalls('supplier_invoices', 'update')).toHaveLength(0)
    expect(findCalls('transactions', 'update')).toHaveLength(0)
  })

  it('a refusal at booking time (a concurrent change) books no payment', async () => {
    enqueueHappyPath({
      transaction: { amount: -2390, currency: 'SEK' },
      invoice: { currency: 'SEK', remaining_amount: 2390 },
    })
    vi.mocked(planRegistrationBeforeSettlement).mockResolvedValueOnce(requiredPlan)
    vi.mocked(bookRegistrationBeforeSettlement).mockResolvedValueOnce({
      ok: false,
      code: 'SI_BOOK_CONFLICT',
      details: { registration_first: true, supplier_invoice_id: SI_UUID },
    })

    const res = await POST(makeReq(), createMockRouteParams({ id: TX_UUID }))
    expect(res.status).toBe(409)
    expect(mockCreateJournalEntry).not.toHaveBeenCalled()
  })

  it('a booked or kontantmetoden invoice matches as before, with no registration id', async () => {
    enqueueHappyPath({
      transaction: { amount: -2390, currency: 'SEK' },
      invoice: { currency: 'SEK', remaining_amount: 2390 },
    })

    const res = await POST(makeReq(), createMockRouteParams({ id: TX_UUID }))
    const { status, body } = await parseJsonResponse<Record<string, unknown>>(res)

    expect(status).toBe(200)
    expect(body).not.toHaveProperty('registration_journal_entry_id')
    expect(mockCreateJournalEntry).toHaveBeenCalledTimes(1)
  })
})

// accounted#58: matching a row that is already booked posted a second payment
// verifikat. The refusal names the verifikat; the dialog's "Återför och
// matcha" resends with storno_existing, which reverses the row's own
// categorization first.
describe('POST /api/transactions/[id]/match-supplier-invoice: a bank row that is already booked', () => {
  const OWN_ENTRY = {
    id: 'je-own', status: 'posted', source_type: 'bank_transaction', source_id: TX_UUID,
    voucher_series: 'A', voucher_number: 12,
  }

  function enqueueBookedRow() {
    enqueue({
      data: {
        id: TX_UUID, company_id: 'company-1', amount: -225, currency: 'SEK', amount_sek: null,
        supplier_invoice_id: null, journal_entry_id: 'je-own', reconciliation_method: null,
        cash_account_id: null, document_id: null, date: '2026-05-12',
      },
    })
    enqueue({
      data: {
        id: SI_UUID, currency: 'SEK', exchange_rate: null, status: 'registered', remaining_amount: 225,
        paid_amount: 0, supplier: { supplier_type: 'swedish_business' }, items: [],
      },
    })
    enqueue({ data: [] }) // transaction_voucher_links
    enqueue({ data: [OWN_ENTRY] }) // journal_entries: the pointer's verifikat
  }

  function makeStornoReq(body: Record<string, unknown>) {
    return new Request(`http://localhost/api/transactions/${TX_UUID}/match-supplier-invoice`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ supplier_invoice_id: SI_UUID, ...body }),
    })
  }

  it('answers 409 MATCH_SI_TX_ALREADY_BOOKED naming the verifikat, and books nothing', async () => {
    enqueueBookedRow()

    const res = await POST(makeReq(), createMockRouteParams({ id: TX_UUID }))
    const { status, body } = await parseJsonResponse<{
      error: { code: string; message: string; details: Record<string, unknown> }
    }>(res)

    expect(status).toBe(409)
    expect(body.error.code).toBe('MATCH_SI_TX_ALREADY_BOOKED')
    expect(body.error.details).toEqual({ journal_entry_id: 'je-own', voucher: 'A12', via: 'pointer', storno_allowed: true })
    expect(body.error.message).toContain('verifikat A12')
    expect(mockCreateJournalEntry).not.toHaveBeenCalled()
    expect(mockReverseEntry).not.toHaveBeenCalled()
    expect(findCalls('supplier_invoices', 'update')).toEqual([])
    expect(findCalls('transactions', 'update')).toEqual([])
  })

  it('with storno_existing reverses the row\'s own categorization, then books the payment on the row', async () => {
    enqueueBookedRow()
    enqueue({ data: [OWN_ENTRY] }) // posted verifikat booked from the row: the pointer's only (#203)
    enqueue({ data: { accounting_method: 'accrual' } }) // company_settings
    enqueue({ data: [] }) // cash_accounts listing: 1930
    enqueue({ data: { bookkeeping_locked_through: null } }) // the payment day's lock date, before the storno
    enqueue({ data: [{ id: 'fp-1', is_closed: false, locked_at: null }] }) // and its fiscal year
    enqueue({ data: [{ id: TX_UUID }] }) // transactions claim (CAS)
    enqueue({ data: [{ id: SI_UUID }] }) // supplier_invoices update (CAS)
    enqueue({ data: { id: 'pay-1' } }) // supplier_invoice_payments insert
    mockReverseEntry.mockResolvedValue({ id: 'je-storno' })

    const res = await POST(makeStornoReq({ storno_existing: true }), createMockRouteParams({ id: TX_UUID }))
    const { status, body } = await parseJsonResponse<{ journal_entry_id: string }>(res)

    expect(status).toBe(200)
    expect(body.journal_entry_id).toBe('je-1')
    expect(mockReverseEntry).toHaveBeenCalledTimes(1)
    expect(mockReverseEntry.mock.calls[0].slice(1, 4)).toEqual(['company-1', 'user-1', 'je-own'])
    expect(mockReverseEntry.mock.invocationCallOrder[0]).toBeLessThan(mockCreateJournalEntry.mock.invocationCallOrder[0])
    expect(logMatchEvent).toHaveBeenCalledWith(expect.anything(), 'user-1', TX_UUID, 'storno_conflict_resolved', expect.anything())
    // The claim accepts the pointer it read, or the null the storno released:
    // literal compare-and-sets, no interpolated .or().
    expect(findCalls('transactions', 'or')).toEqual([])
    expect(findCalls('transactions', 'eq')).toContainEqual(['journal_entry_id', 'je-own'])
    expect(findCalls('transactions', 'update')[0][0]).toMatchObject({ supplier_invoice_id: SI_UUID, journal_entry_id: 'je-1' })
  })

  it('rejects a storno_existing that is not a boolean with 400', async () => {
    const res = await POST(makeStornoReq({ storno_existing: 'yes' }), createMockRouteParams({ id: TX_UUID }))
    expect(res.status).toBe(400)
    expect(mockCreateJournalEntry).not.toHaveBeenCalled()
  })
})

describe('POST /api/transactions/[id]/match-supplier-invoice: a verifikat already books the payment (accounted#58)', () => {
  const CANDIDATE_ID = '33333333-3333-4333-8333-333333333333'
  const OTHER_ID = '44444444-4444-4444-8444-444444444444'
  const candidate = {
    journal_entry_id: CANDIDATE_ID,
    voucher_label: 'A7',
    entry_date: '2026-05-11',
    description: 'Betalning leverantör',
    amount: 225,
    bank_account_number: '1930',
    reason: 'exact_amount_within_window',
    amount_verified: true,
    unverified_reason: null,
  }

  function makeBodyReq(body: Record<string, unknown>) {
    return new Request(`http://localhost/api/transactions/${TX_UUID}/match-supplier-invoice`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ supplier_invoice_id: SI_UUID, ...body }),
    })
  }

  function enqueueOpenRow() {
    enqueue({
      data: {
        id: TX_UUID, company_id: 'company-1', amount: -225, currency: 'SEK', amount_sek: null,
        exchange_rate: null, supplier_invoice_id: null, journal_entry_id: null, cash_account_id: 'ca-1',
        document_id: null, date: '2026-05-12',
      },
    })
    enqueue({
      data: {
        id: SI_UUID, currency: 'SEK', exchange_rate: null, status: 'registered', remaining_amount: 225,
        paid_amount: 0, supplier: { supplier_type: 'swedish_business' }, items: [],
      },
    })
    enqueue({ data: [] }) // transaction_voucher_links: the booked-row gate
    enqueue({ data: [] }) // posted verifikat booked from the row: none
  }

  function expectNothingBooked() {
    expect(mockCreateJournalEntry).not.toHaveBeenCalled()
    expect(mockReverseEntry).not.toHaveBeenCalled()
    expect(findCalls('supplier_invoices', 'update')).toEqual([])
    expect(findCalls('transactions', 'update')).toEqual([])
    expect(findCalls('supplier_invoice_payments', 'insert')).toEqual([])
  }

  it('answers 409 MATCH_SI_POSSIBLE_DUPLICATE naming the verifikat, and books nothing', async () => {
    enqueueOpenRow()
    mockDetectDuplicate.mockResolvedValue(candidate)

    const res = await POST(makeReq(), createMockRouteParams({ id: TX_UUID }))
    const { status, body } = await parseJsonResponse<{ error: { code: string; details: { candidate: unknown } } }>(res)

    expect(status).toBe(409)
    expect(body.error.code).toBe('MATCH_SI_POSSIBLE_DUPLICATE')
    expect(body.error.details.candidate).toEqual(candidate)
    // The row as the door read it: its own currency and settlement account.
    expect(mockDetectDuplicate).toHaveBeenCalledWith(mockSupabase, expect.objectContaining({
      companyId: 'company-1',
      transactionId: TX_UUID,
      transactionDate: '2026-05-12',
      transactionAmount: -225,
      transactionCurrency: 'SEK',
      cashAccountId: 'ca-1',
    }), { skipClaimed: true }) // the supplier reading: another invoice's payment is never named
    expectNothingBooked()
  })

  it('books with force bound to the verifikat it named, and logs the dismissed verifikat', async () => {
    enqueueHappyPath({
      transaction: { amount: -225, currency: 'SEK' },
      invoice: { currency: 'SEK', remaining_amount: 225 },
    })
    mockDetectDuplicate.mockResolvedValue(candidate)

    const res = await POST(
      makeBodyReq({ force: true, expected_journal_entry_id: CANDIDATE_ID }),
      createMockRouteParams({ id: TX_UUID }),
    )

    expect(res.status).toBe(200)
    expect(mockCreateJournalEntry).toHaveBeenCalledTimes(1)
    expect(vi.mocked(logMatchEvent)).toHaveBeenCalledWith(
      expect.anything(), 'user-1', TX_UUID, 'matched',
      expect.objectContaining({
        newState: expect.objectContaining({ dismissed_duplicate_journal_entry_id: CANDIDATE_ID }),
      }),
    )
  })

  it('refuses force naming another verifikat with 409 MATCH_SI_FORCE_CANDIDATE_MISMATCH, booking nothing', async () => {
    enqueueOpenRow()
    mockDetectDuplicate.mockResolvedValue(candidate)

    const res = await POST(
      makeBodyReq({ force: true, expected_journal_entry_id: OTHER_ID }),
      createMockRouteParams({ id: TX_UUID }),
    )
    const { status, body } = await parseJsonResponse<{ error: { code: string; details: Record<string, unknown> } }>(res)

    expect(status).toBe(409)
    expect(body.error.code).toBe('MATCH_SI_FORCE_CANDIDATE_MISMATCH')
    expect(body.error.details).toEqual({ expected_journal_entry_id: OTHER_ID, detected_journal_entry_id: CANDIDATE_ID })
    expectNothingBooked()
  })

  it('refuses force when nothing is detected any more (the caller retries without force)', async () => {
    enqueueOpenRow()

    const res = await POST(
      makeBodyReq({ force: true, expected_journal_entry_id: CANDIDATE_ID }),
      createMockRouteParams({ id: TX_UUID }),
    )
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(res)

    expect(status).toBe(409)
    expect(body.error.code).toBe('MATCH_SI_FORCE_CANDIDATE_MISMATCH')
    expectNothingBooked()
  })

  it('rejects force without expected_journal_entry_id (400) before reading anything', async () => {
    const res = await POST(makeBodyReq({ force: true }), createMockRouteParams({ id: TX_UUID }))
    expect(res.status).toBe(400)
    expect(mockDetectDuplicate).not.toHaveBeenCalled()
    expect(mockCreateJournalEntry).not.toHaveBeenCalled()
  })

  it('a failed detection lets the match through without force, as on the customer match', async () => {
    enqueueHappyPath({
      transaction: { amount: -225, currency: 'SEK' },
      invoice: { currency: 'SEK', remaining_amount: 225 },
    })
    mockDetectDuplicate.mockRejectedValue(new Error('read failed'))

    const res = await POST(makeReq(), createMockRouteParams({ id: TX_UUID }))

    expect(res.status).toBe(200)
    expect(mockCreateJournalEntry).toHaveBeenCalledTimes(1)
  })

  it('a failed detection refuses force: it needs the verifikat it names', async () => {
    enqueueOpenRow()
    mockDetectDuplicate.mockRejectedValue(new Error('read failed'))

    const res = await POST(
      makeBodyReq({ force: true, expected_journal_entry_id: CANDIDATE_ID }),
      createMockRouteParams({ id: TX_UUID }),
    )

    expect(res.status).toBe(500)
    expectNothingBooked()
  })
})
