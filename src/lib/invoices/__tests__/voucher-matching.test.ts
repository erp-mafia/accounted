import { describe, it, expect, beforeEach, vi } from 'vitest'

// The refund of a kreditfaktura's own credit is read in its own module, tested
// in credit-note-voucher-use.test.ts; no voucher here is a credit note's.
vi.mock('@/lib/invoices/credit-note-voucher-use', () => ({ creditNoteVoucherUses: vi.fn(async () => new Map()) }))
// The sale-first rule (defer_invoice_booking) has its own suites
// (lib/invoices/__tests__/sale-first.test.ts and the deferred-door tests);
// here no invoice needs its sale booked first.
vi.mock('@/lib/invoices/sale-first', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/invoices/sale-first')>()),
  planSaleBeforeSettlement: vi.fn(async () => ({ ok: true, required: false })),
  planSaleBeforeSettlementById: vi.fn(async () => ({ ok: true, required: false })),
  planSalesBeforeBatchSettlement: vi.fn(async () => ({ ok: true, plans: [] })),
}))
import {
  findMatchingVouchersForInvoice,
  validateVoucherForInvoiceLink,
  linkInvoiceToVoucher,
} from '../voucher-matching'
import {
  makeInvoice,
  createQueuedMockSupabase,
} from '@/tests/helpers'
import { eventBus } from '@/lib/events/bus'

// invoice_settlement_side rows (supabase.rpc consumes a queue slot like a
// table read). The rule itself is pinned in invoice-settlement-side tests.
const AR_CREDIT_ROW = { settlement_side: 'ar_credit', account_prefix: '151', entry_side: 'credit' }
const BANK_DEBIT_ROW = { settlement_side: 'bank_debit', account_prefix: '19', entry_side: 'debit' }

// Issue #1259: settling the invoice retires the suggestion pointers at it.
// Mocked so it consumes no slot in the queued Supabase mock; the helper's own
// query shape is pinned by ./clear-settled-invoice-suggestions.test.ts.
const { mockClearSuggestions } = vi.hoisted(() => ({ mockClearSuggestions: vi.fn() }))
vi.mock('@/lib/invoices/clear-settled-invoice-suggestions', () => ({
  clearSettledInvoiceSuggestions: mockClearSuggestions,
}))

// The archived-PDF anchoring after a link: mocked so it takes no slot in the
// queued Supabase mock; its query shape is pinned by
// lib/core/documents/__tests__/customer-invoice-underlag.test.ts.
const { mockAnchorCustomerDoc } = vi.hoisted(() => ({ mockAnchorCustomerDoc: vi.fn() }))
vi.mock('@/lib/core/documents/customer-invoice-underlag', () => ({
  anchorCustomerInvoiceDocument: mockAnchorCustomerDoc,
}))

// The befarad kundförlust reserve release after a payment: mocked so it takes
// no slot in the queued Supabase mock; its own behaviour is pinned by
// lib/customer-loss/__tests__/services.test.ts.
const { mockReleaseReserve } = vi.hoisted(() => ({ mockReleaseReserve: vi.fn() }))
vi.mock('@/lib/customer-loss/doubtful', () => ({
  releaseDoubtfulReserveAfterChange: mockReleaseReserve,
}))

// ============================================================
// validateVoucherForInvoiceLink: happy path + reject codes
// ============================================================

describe('validateVoucherForInvoiceLink', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  function setup(invoice = makeInvoice({ remaining_amount: 1000, total: 1000, currency: 'SEK' })) {
    return invoice
  }

  it('rejects when the invoice has nothing remaining', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    const invoice = setup(
      makeInvoice({ remaining_amount: 0, paid_amount: 1000, total: 1000, currency: 'SEK' }),
    )
    enqueue({ data: null }) // unused: we short-circuit before querying
    const result = await validateVoucherForInvoiceLink(
      supabase as never,
      'company-1',
      invoice as never,
      'je-1',
    )
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).toBe('LINK_VOUCHER_INVOICE_FULLY_PAID')
  })

  // What an invoice still owes is the stored remaining_amount, read as the RPC
  // and the supplier validator read it: a stored 0 is paid, never total minus
  // paid_amount (a paid ROT invoice owes no deduction, drift owes no öre).
  it.each([
    ['a paid ROT invoice: paid 17 500 of 25 000, the rest is Skatteverket\'s share', { total: 25000, paid_amount: 17500, remaining_amount: 0 }],
    ['rounding drift across payments', { total: 1000, paid_amount: 999.99, remaining_amount: 0 }],
  ])('rejects %s', async (_label, amounts) => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: AR_CREDIT_ROW })
    enqueue({ data: null, error: null })
    const result = await validateVoucherForInvoiceLink(
      supabase as never,
      'company-1',
      makeInvoice({ ...amounts, currency: 'SEK' }) as never,
      'je-1',
    )
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).toBe('LINK_VOUCHER_INVOICE_FULLY_PAID')
  })

  it('answers a failed voucher read as LINK_VOUCHER_DB_ERROR, not as a missing voucher', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: AR_CREDIT_ROW }) // invoice_settlement_side
    enqueue({ data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } })
    const result = await validateVoucherForInvoiceLink(supabase as never, 'company-1', setup() as never, 'je-1')
    expect(result).toMatchObject({ ok: false, code: 'LINK_VOUCHER_DB_ERROR' })
  })

  it('rejects when the voucher is missing', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    const invoice = setup()
    enqueue({ data: AR_CREDIT_ROW }) // invoice_settlement_side
    enqueue({ data: null, error: null }) // journal_entries.maybeSingle → null
    const result = await validateVoucherForInvoiceLink(
      supabase as never,
      'company-1',
      invoice as never,
      'je-missing',
    )
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).toBe('LINK_VOUCHER_VOUCHER_NOT_FOUND')
  })

  it('rejects when the voucher is not posted', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    const invoice = setup()
    enqueue({ data: AR_CREDIT_ROW }) // invoice_settlement_side
    enqueue({
      data: {
        id: 'je-1',
        voucher_series: 'A',
        voucher_number: 5,
        entry_date: '2026-05-01',
        description: '',
        status: 'draft',
        source_type: 'manual',
        fiscal_period_id: 'fp-1',
        company_id: 'company-1',
      },
    })
    const result = await validateVoucherForInvoiceLink(
      supabase as never,
      'company-1',
      invoice as never,
      'je-1',
    )
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).toBe('LINK_VOUCHER_NOT_POSTED')
  })

  it('rejects when the voucher has no AR credit (accrual)', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    const invoice = setup()
    enqueue({ data: AR_CREDIT_ROW }) // invoice_settlement_side
    enqueue({
      data: {
        id: 'je-1',
        voucher_series: 'A',
        voucher_number: 5,
        entry_date: '2026-05-01',
        description: '',
        status: 'posted',
        source_type: 'manual',
        fiscal_period_id: 'fp-1',
        company_id: 'company-1',
      },
    })
    enqueue({
      data: [
        { account_number: '1930', debit_amount: 1000, credit_amount: 0, currency: 'SEK' },
        { account_number: '3001', debit_amount: 0, credit_amount: 1000, currency: 'SEK' },
      ],
    })
    const result = await validateVoucherForInvoiceLink(
      supabase as never,
      'company-1',
      invoice as never,
      'je-1',
    )
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).toBe('LINK_VOUCHER_NO_AR_CREDIT')
  })

  it('cash method: accepts the same 1930-debit voucher that accrual rejects', async () => {
    // Kontantmetoden books debit 19xx / credit 30xx and never touches 1510, so
    // the matcher keys on the bank/cash debit instead of an AR credit.
    const { supabase, enqueue } = createQueuedMockSupabase()
    const invoice = setup()
    enqueue({ data: BANK_DEBIT_ROW }) // invoice_settlement_side
    enqueue({
      data: {
        id: 'je-1',
        voucher_series: 'A',
        voucher_number: 5,
        entry_date: '2026-05-01',
        description: '',
        status: 'posted',
        source_type: 'manual',
        fiscal_period_id: 'fp-1',
        company_id: 'company-1',
      },
    })
    enqueue({
      data: [
        { account_number: '1930', debit_amount: 1000, credit_amount: 0, currency: 'SEK' },
        { account_number: '3001', debit_amount: 0, credit_amount: 1000, currency: 'SEK' },
      ],
    })
    enqueue({ data: [] }) // invoice_payments already-linked lookup
    const result = await validateVoucherForInvoiceLink(
      supabase as never,
      'company-1',
      invoice as never,
      'je-1',
    )
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.arCreditAmount).toBe(1000)
      expect(result.paymentAmount).toBe(1000)
      expect(result.isFullyPaid).toBe(true)
    }
  })

  it('cash method: accepts a sale the customer paid to the owner privately (Dr 2013, crm#1580)', async () => {
    // An enskild firma whose customer paid a private account or wallet books
    // the sale Dr 2013 / Cr 30xx: the same booking a 1930 receipt is.
    const { supabase, enqueue } = createQueuedMockSupabase()
    const invoice = setup()
    enqueue({ data: BANK_DEBIT_ROW }) // invoice_settlement_side
    enqueue({
      data: {
        id: 'je-1',
        voucher_series: 'A',
        voucher_number: 21,
        entry_date: '2026-10-29',
        description: '',
        status: 'posted',
        source_type: 'manual',
        fiscal_period_id: 'fp-1',
        company_id: 'company-1',
      },
    })
    enqueue({
      data: [
        { account_number: '2013', debit_amount: 1000, credit_amount: 0, currency: 'SEK' },
        { account_number: '3308', debit_amount: 0, credit_amount: 1000, currency: 'SEK' },
      ],
    })
    enqueue({ data: [] }) // invoice_payments already-linked lookup
    const result = await validateVoucherForInvoiceLink(
      supabase as never,
      'company-1',
      invoice as never,
      'je-1',
    )
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.arCreditAmount).toBe(1000)
      expect(result.isFullyPaid).toBe(true)
    }
  })

  // #146: on the 19xx side the verifikat must book the invoice's sale or its
  // receivable; the rule is voucherBooksSale (invoice-settlement-side.ts).
  function bankDebitVoucher() {
    return {
      id: 'je-1',
      voucher_series: 'A',
      voucher_number: 9,
      entry_date: '2026-05-01',
      description: '',
      status: 'posted',
      source_type: 'manual',
      fiscal_period_id: 'fp-1',
      company_id: 'company-1',
    }
  }

  it.each([
    ['a private withdrawal', [
      { account_number: '2013', debit_amount: 1000, credit_amount: 0, currency: 'SEK' },
      { account_number: '1930', debit_amount: 0, credit_amount: 1000, currency: 'SEK' },
    ]],
    ['an owner deposit', [
      { account_number: '1930', debit_amount: 1000, credit_amount: 0, currency: 'SEK' },
      { account_number: '2018', debit_amount: 0, credit_amount: 1000, currency: 'SEK' },
    ]],
  ])('cash method: refuses %s as the payment (LINK_VOUCHER_NO_SALE)', async (_label, lines) => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: BANK_DEBIT_ROW }) // invoice_settlement_side
    enqueue({ data: bankDebitVoucher() })
    enqueue({ data: lines })
    enqueue({ data: [{ id: 'it-1', revenue_account: null }] }) // invoice_items: no line account
    const result = await validateVoucherForInvoiceLink(supabase as never, 'company-1', setup() as never, 'je-1')
    expect(result).toEqual({ ok: false, code: 'LINK_VOUCHER_NO_SALE' })
  })

  it.each(['1686', '1580'])('cash method: accepts a card sale booked on the claim on the card acquirer (Dr %s)', async (account) => {
    // Under kontantmetoden a card sale is booked when the card is charged,
    // Dr 1686 (1580 in a BAS 2025 ledger) / Cr 30xx + 26xx: the customer has
    // paid, so that verifikat is the invoice's payment.
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: BANK_DEBIT_ROW }) // invoice_settlement_side
    enqueue({ data: bankDebitVoucher() })
    enqueue({
      data: [
        { account_number: account, debit_amount: 1000, credit_amount: 0, currency: 'SEK' },
        { account_number: '3001', debit_amount: 0, credit_amount: 800, currency: 'SEK' },
        { account_number: '2611', debit_amount: 0, credit_amount: 200, currency: 'SEK' },
      ],
    })
    enqueue({ data: [] }) // invoice_payments
    enqueue({ data: [] }) // already-linked lookup
    const result = await validateVoucherForInvoiceLink(supabase as never, 'company-1', setup() as never, 'je-1')
    expect(result).toMatchObject({ ok: true, arCreditAmount: 1000, paymentAmount: 1000, isFullyPaid: true })
    expect(findCalls('invoice_items', 'select')).toEqual([])
  })

  it('cash method: refuses the card acquirer\'s payout (Dr 1930 / Cr 1686) as the payment', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: BANK_DEBIT_ROW }) // invoice_settlement_side
    enqueue({ data: bankDebitVoucher() })
    enqueue({
      data: [
        { account_number: '1930', debit_amount: 1000, credit_amount: 0, currency: 'SEK' },
        { account_number: '1686', debit_amount: 0, credit_amount: 1000, currency: 'SEK' },
      ],
    })
    enqueue({ data: [] }) // invoice_items: no line account
    const result = await validateVoucherForInvoiceLink(supabase as never, 'company-1', setup() as never, 'je-1')
    expect(result).toEqual({ ok: false, code: 'LINK_VOUCHER_NO_SALE' })
  })

  it('cash method: refuses a verifikat that books the card sale and its payout together, even with a stated share', async () => {
    // Dr 1686 and Dr 1930 are the same money: summed they would read 2 470 and
    // leave capacity to mark a second invoice paid whose sale was never booked.
    const lines = [
      { account_number: '1686', debit_amount: 1250, credit_amount: 0, currency: 'SEK' },
      { account_number: '3001', debit_amount: 0, credit_amount: 1000, currency: 'SEK' },
      { account_number: '2611', debit_amount: 0, credit_amount: 250, currency: 'SEK' },
      { account_number: '1930', debit_amount: 1220, credit_amount: 0, currency: 'SEK' },
      { account_number: '6570', debit_amount: 30, credit_amount: 0, currency: 'SEK' },
      { account_number: '1686', debit_amount: 0, credit_amount: 1250, currency: 'SEK' },
    ]
    const invoice = makeInvoice({ remaining_amount: 1250, total: 1250, currency: 'SEK' })
    for (const share of [null, 1250]) {
      const { supabase, enqueue } = createQueuedMockSupabase()
      enqueue({ data: BANK_DEBIT_ROW }) // invoice_settlement_side
      enqueue({ data: bankDebitVoucher() })
      enqueue({ data: lines })
      enqueue({ data: [] }) // invoice_items: no line account
      const result = await validateVoucherForInvoiceLink(supabase as never, 'company-1', invoice as never, 'je-1', share)
      expect(result).toEqual({ ok: false, code: 'LINK_VOUCHER_NO_SALE' })
    }
  })

  it('cash method: refuses a sale debited to another 168x receivable', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: BANK_DEBIT_ROW }) // invoice_settlement_side
    enqueue({ data: bankDebitVoucher() })
    enqueue({
      data: [
        { account_number: '1685', debit_amount: 1000, credit_amount: 0, currency: 'SEK' },
        { account_number: '3001', debit_amount: 0, credit_amount: 1000, currency: 'SEK' },
      ],
    })
    const result = await validateVoucherForInvoiceLink(supabase as never, 'company-1', setup() as never, 'je-1')
    expect(result).toEqual({ ok: false, code: 'LINK_VOUCHER_NO_AR_CREDIT' })
  })

  // A webshop store books Klarna to the company's own claim account 1687
  // (webshop_store_settings.payment_method_account_map), as the RPC reads it
  // through card_acquirer_receivable_accounts(company).
  const STORE_ROWS = [{ payment_method_account_map: { klarna: { mode: 'book', account: '1687' }, swish: { mode: 'book', account: '1930' } } }]

  it('cash method: accepts a sale on an account the company\'s webshop store books a payment method to', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: BANK_DEBIT_ROW }) // invoice_settlement_side
    enqueue({ data: bankDebitVoucher() })
    enqueue({
      data: [
        { account_number: '1687', debit_amount: 1000, credit_amount: 0, currency: 'SEK' },
        { account_number: '3001', debit_amount: 0, credit_amount: 800, currency: 'SEK' },
        { account_number: '2611', debit_amount: 0, credit_amount: 200, currency: 'SEK' },
      ],
    })
    enqueue({ data: STORE_ROWS }) // webshop_store_settings
    enqueue({ data: [] }) // invoice_payments
    enqueue({ data: [] }) // already-linked lookup
    const result = await validateVoucherForInvoiceLink(supabase as never, 'company-1', setup() as never, 'je-1')
    expect(result).toMatchObject({ ok: true, arCreditAmount: 1000, paymentAmount: 1000, isFullyPaid: true })
    expect(findCalls('webshop_store_settings', 'eq')).toEqual([['company_id', 'company-1']])
  })

  it('cash method: still refuses an account no store of the company maps', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: BANK_DEBIT_ROW }) // invoice_settlement_side
    enqueue({ data: bankDebitVoucher() })
    enqueue({
      data: [
        { account_number: '1688', debit_amount: 1000, credit_amount: 0, currency: 'SEK' },
        { account_number: '3001', debit_amount: 0, credit_amount: 1000, currency: 'SEK' },
      ],
    })
    enqueue({ data: STORE_ROWS }) // webshop_store_settings
    const result = await validateVoucherForInvoiceLink(supabase as never, 'company-1', setup() as never, 'je-1')
    expect(result).toEqual({ ok: false, code: 'LINK_VOUCHER_NO_AR_CREDIT' })
  })

  it('cash method: refuses the store account\'s sale and payout in one verifikat, even with a stated share', async () => {
    const lines = [
      { account_number: '1687', debit_amount: 1250, credit_amount: 0, currency: 'SEK' },
      { account_number: '3001', debit_amount: 0, credit_amount: 1000, currency: 'SEK' },
      { account_number: '2611', debit_amount: 0, credit_amount: 250, currency: 'SEK' },
      { account_number: '1930', debit_amount: 1220, credit_amount: 0, currency: 'SEK' },
      { account_number: '6570', debit_amount: 30, credit_amount: 0, currency: 'SEK' },
      { account_number: '1687', debit_amount: 0, credit_amount: 1250, currency: 'SEK' },
    ]
    const invoice = makeInvoice({ remaining_amount: 1250, total: 1250, currency: 'SEK' })
    for (const share of [null, 1250]) {
      const { supabase, enqueue } = createQueuedMockSupabase()
      enqueue({ data: BANK_DEBIT_ROW }) // invoice_settlement_side
      enqueue({ data: bankDebitVoucher() })
      enqueue({ data: lines })
      enqueue({ data: STORE_ROWS }) // webshop_store_settings
      enqueue({ data: [] }) // invoice_items: no line account
      const result = await validateVoucherForInvoiceLink(supabase as never, 'company-1', invoice as never, 'je-1', share)
      expect(result).toEqual({ ok: false, code: 'LINK_VOUCHER_NO_SALE' })
    }
  })

  it('cash method: answers LINK_VOUCHER_DB_ERROR when the stores cannot be read', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: BANK_DEBIT_ROW }) // invoice_settlement_side
    enqueue({ data: bankDebitVoucher() })
    enqueue({
      data: [
        { account_number: '1687', debit_amount: 1000, credit_amount: 0, currency: 'SEK' },
        { account_number: '3001', debit_amount: 0, credit_amount: 1000, currency: 'SEK' },
      ],
    })
    enqueue({ data: null, error: { message: 'boom' } }) // webshop_store_settings
    const result = await validateVoucherForInvoiceLink(supabase as never, 'company-1', setup() as never, 'je-1')
    expect(result).toMatchObject({ ok: false, code: 'LINK_VOUCHER_DB_ERROR' })
  })

  it('cash method: refuses a sale next to a withdrawal from the bank (the 2013 debit is not the customer\'s)', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: BANK_DEBIT_ROW }) // invoice_settlement_side
    enqueue({ data: bankDebitVoucher() })
    enqueue({
      data: [
        { account_number: '2013', debit_amount: 1000, credit_amount: 0, currency: 'SEK' },
        { account_number: '3001', debit_amount: 0, credit_amount: 800, currency: 'SEK' },
        { account_number: '1930', debit_amount: 0, credit_amount: 200, currency: 'SEK' },
      ],
    })
    enqueue({ data: [] }) // invoice_items: no line account
    const result = await validateVoucherForInvoiceLink(supabase as never, 'company-1', setup() as never, 'je-1')
    expect(result).toEqual({ ok: false, code: 'LINK_VOUCHER_NO_SALE' })
  })

  it('cash method: accepts a receivable booked elsewhere (Dr 1930 / Cr 1510) and reads no invoice lines', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: BANK_DEBIT_ROW }) // invoice_settlement_side
    enqueue({ data: bankDebitVoucher() })
    enqueue({
      data: [
        { account_number: '1930', debit_amount: 1000, credit_amount: 0, currency: 'SEK' },
        { account_number: '1510', debit_amount: 0, credit_amount: 1000, currency: 'SEK' },
      ],
    })
    enqueue({ data: [] }) // invoice_payments
    enqueue({ data: [] }) // already-linked lookup
    const result = await validateVoucherForInvoiceLink(supabase as never, 'company-1', setup() as never, 'je-1')
    expect(result).toMatchObject({ ok: true, paymentAmount: 1000, isFullyPaid: true })
    expect(findCalls('invoice_items', 'select')).toEqual([])
  })

  it('cash method: accepts an outlay credited to the account the invoice line posts to', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: BANK_DEBIT_ROW }) // invoice_settlement_side
    enqueue({ data: bankDebitVoucher() })
    enqueue({
      data: [
        { account_number: '1930', debit_amount: 1000, credit_amount: 0, currency: 'SEK' },
        { account_number: '3740', debit_amount: 0.4, credit_amount: 0, currency: 'SEK' },
        { account_number: '1680', debit_amount: 0, credit_amount: 1000.4, currency: 'SEK' },
      ],
    })
    enqueue({ data: [] }) // webshop_store_settings: 1680 could be a store's claim account; no store
    enqueue({ data: [{ id: 'it-1', revenue_account: '1680' }] }) // invoice_items
    enqueue({ data: [] }) // invoice_payments
    enqueue({ data: [] }) // already-linked lookup
    const result = await validateVoucherForInvoiceLink(supabase as never, 'company-1', setup() as never, 'je-1')
    expect(result).toMatchObject({ ok: true, paymentAmount: 1000 })
  })

  it('cash method: answers LINK_VOUCHER_DB_ERROR when the invoice lines cannot be read', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: BANK_DEBIT_ROW }) // invoice_settlement_side
    enqueue({ data: bankDebitVoucher() })
    enqueue({
      data: [
        { account_number: '1930', debit_amount: 1000, credit_amount: 0, currency: 'SEK' },
        { account_number: '2420', debit_amount: 0, credit_amount: 1000, currency: 'SEK' },
      ],
    })
    enqueue({ data: null, error: { message: 'boom' } }) // invoice_items
    const result = await validateVoucherForInvoiceLink(supabase as never, 'company-1', setup() as never, 'je-1')
    expect(result).toMatchObject({ ok: false, code: 'LINK_VOUCHER_DB_ERROR' })
  })

  it('cash method: rejects when the voucher has no bank/cash debit', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    const invoice = setup()
    enqueue({ data: BANK_DEBIT_ROW }) // invoice_settlement_side
    enqueue({
      data: {
        id: 'je-1',
        voucher_series: 'A',
        voucher_number: 5,
        entry_date: '2026-05-01',
        description: '',
        status: 'posted',
        source_type: 'manual',
        fiscal_period_id: 'fp-1',
        company_id: 'company-1',
      },
    })
    enqueue({
      data: [
        // An AR-clearing voucher (1510 credit): valid on accrual, but on cash
        // there is no 19xx debit so it must not match.
        { account_number: '1510', debit_amount: 0, credit_amount: 1000, currency: 'SEK' },
        { account_number: '3001', debit_amount: 1000, credit_amount: 0, currency: 'SEK' },
      ],
    })
    const result = await validateVoucherForInvoiceLink(
      supabase as never,
      'company-1',
      invoice as never,
      'je-1',
    )
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).toBe('LINK_VOUCHER_NO_AR_CREDIT')
  })

  it('rejects when the voucher amount exceeds the remaining', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    const invoice = setup()
    enqueue({ data: AR_CREDIT_ROW }) // invoice_settlement_side
    enqueue({
      data: {
        id: 'je-1',
        voucher_series: 'A',
        voucher_number: 5,
        entry_date: '2026-05-01',
        description: '',
        status: 'posted',
        source_type: 'manual',
        fiscal_period_id: 'fp-1',
        company_id: 'company-1',
      },
    })
    enqueue({
      data: [
        { account_number: '1930', debit_amount: 5000, credit_amount: 0, currency: 'SEK' },
        { account_number: '1510', debit_amount: 0, credit_amount: 5000, currency: 'SEK' },
      ],
    })
    const result = await validateVoucherForInvoiceLink(
      supabase as never,
      'company-1',
      invoice as never,
      'je-1',
    )
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).toBe('LINK_VOUCHER_AMOUNT_EXCEEDS_REMAINING')
  })

  it('rejects when the line currency does not match the invoice', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    const invoice = setup(makeInvoice({ remaining_amount: 1000, total: 1000, currency: 'EUR' }))
    enqueue({ data: AR_CREDIT_ROW }) // invoice_settlement_side
    enqueue({
      data: {
        id: 'je-1',
        voucher_series: 'A',
        voucher_number: 5,
        entry_date: '2026-05-01',
        description: '',
        status: 'posted',
        source_type: 'manual',
        fiscal_period_id: 'fp-1',
        company_id: 'company-1',
      },
    })
    enqueue({
      data: [
        { account_number: '1510', debit_amount: 0, credit_amount: 1000, currency: 'SEK' },
      ],
    })
    const result = await validateVoucherForInvoiceLink(
      supabase as never,
      'company-1',
      invoice as never,
      'je-1',
    )
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).toBe('LINK_VOUCHER_CURRENCY_MISMATCH')
  })

  it('rejects when the voucher is already linked to this invoice', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    const invoice = setup()
    enqueue({ data: AR_CREDIT_ROW }) // invoice_settlement_side
    enqueue({
      data: {
        id: 'je-1',
        voucher_series: 'A',
        voucher_number: 5,
        entry_date: '2026-05-01',
        description: '',
        status: 'posted',
        source_type: 'manual',
        fiscal_period_id: 'fp-1',
        company_id: 'company-1',
      },
    })
    enqueue({
      data: [
        { account_number: '1510', debit_amount: 0, credit_amount: 1000, currency: 'SEK' },
      ],
    })
    // The rows on the voucher: only this invoice's own (capacity skips it).
    enqueue({ data: [{ invoice_id: invoice.id, amount: 1000, currency: 'SEK' }] })
    enqueue({ data: [{ id: 'pmt-1' }] })
    const result = await validateVoucherForInvoiceLink(
      supabase as never,
      'company-1',
      invoice as never,
      'je-1',
    )
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).toBe('LINK_VOUCHER_ALREADY_LINKED')
  })

  describe('refuses on a read that fails instead of reading it as no rows', () => {
    const timeout = { code: '57014', message: 'canceling statement due to statement timeout' }
    function enqueueVoucher(enqueue: ReturnType<typeof createQueuedMockSupabase>['enqueue']) {
      enqueue({ data: AR_CREDIT_ROW }) // invoice_settlement_side
      enqueue({
        data: {
          id: 'je-1',
          voucher_series: 'A',
          voucher_number: 5,
          entry_date: '2026-05-01',
          description: '',
          status: 'posted',
          source_type: 'manual',
          fiscal_period_id: 'fp-1',
          company_id: 'company-1',
        },
      })
      enqueue({ data: [{ account_number: '1510', debit_amount: 0, credit_amount: 1000, currency: 'SEK' }] })
    }

    it("when the voucher's payment rows cannot be read, so another invoice's share is not counted as free", async () => {
      const { supabase, enqueue } = createQueuedMockSupabase()
      const invoice = setup()
      enqueueVoucher(enqueue)
      enqueue({ data: null, error: timeout }) // the rows on the voucher
      enqueue({ data: [] }) // invoice_payments already-linked lookup
      const result = await validateVoucherForInvoiceLink(supabase as never, 'company-1', invoice as never, 'je-1')
      expect(result).toMatchObject({ ok: false, code: 'LINK_VOUCHER_DB_ERROR' })
    })

    it('when the already-linked lookup cannot be read', async () => {
      const { supabase, enqueue } = createQueuedMockSupabase()
      const invoice = setup()
      enqueueVoucher(enqueue)
      enqueue({ data: [] }) // the rows on the voucher
      enqueue({ data: null, error: timeout }) // invoice_payments already-linked lookup
      const result = await validateVoucherForInvoiceLink(supabase as never, 'company-1', invoice as never, 'je-1')
      expect(result).toMatchObject({ ok: false, code: 'LINK_VOUCHER_DB_ERROR' })
    })
  })

  it('returns ok=true with full-pay flag when amount equals remaining', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    const invoice = setup()
    enqueue({ data: AR_CREDIT_ROW }) // invoice_settlement_side
    enqueue({
      data: {
        id: 'je-1',
        voucher_series: 'A',
        voucher_number: 5,
        entry_date: '2026-05-01',
        description: '',
        status: 'posted',
        source_type: 'manual',
        fiscal_period_id: 'fp-1',
        company_id: 'company-1',
      },
    })
    enqueue({
      data: [
        { account_number: '1930', debit_amount: 1000, credit_amount: 0, currency: 'SEK' },
        { account_number: '1510', debit_amount: 0, credit_amount: 1000, currency: 'SEK' },
      ],
    })
    enqueue({ data: [] })
    const result = await validateVoucherForInvoiceLink(
      supabase as never,
      'company-1',
      invoice as never,
      'je-1',
    )
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.arCreditAmount).toBe(1000)
      expect(result.paymentAmount).toBe(1000)
      expect(result.isFullyPaid).toBe(true)
      expect(result.remainingAfter).toBe(0)
    }
  })

  it('returns ok=true with partial-pay flag when amount is less than remaining', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    const invoice = setup(makeInvoice({ remaining_amount: 1000, total: 1000, currency: 'SEK' }))
    enqueue({ data: AR_CREDIT_ROW }) // invoice_settlement_side
    enqueue({
      data: {
        id: 'je-1',
        voucher_series: 'A',
        voucher_number: 5,
        entry_date: '2026-05-01',
        description: '',
        status: 'posted',
        source_type: 'manual',
        fiscal_period_id: 'fp-1',
        company_id: 'company-1',
      },
    })
    enqueue({
      data: [
        { account_number: '1510', debit_amount: 0, credit_amount: 400, currency: 'SEK' },
      ],
    })
    enqueue({ data: [] })
    const result = await validateVoucherForInvoiceLink(
      supabase as never,
      'company-1',
      invoice as never,
      'je-1',
    )
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.paymentAmount).toBe(400)
      expect(result.isFullyPaid).toBe(false)
      expect(result.remainingAfter).toBe(600)
    }
  })
})

// ============================================================
// findMatchingVouchersForInvoice: empty + ranking smoke test
// ============================================================

/**
 * Enqueue the two pages the shared voucher search reads through the two-step
 * entry-lines fetch (lib/bookkeeping/entry-lines.ts): the parent entries
 * first, then their bare lines keyed by journal_entry_id. Fixtures stay
 * embed-shaped for readability.
 */
function enqueueVouchers(
  enqueue: (r: { data?: unknown; error?: unknown }) => void,
  vouchers: Array<Record<string, unknown> & { id: string; journal_entry_lines: Array<Record<string, unknown>> }>,
) {
  enqueue({ data: vouchers.map(({ journal_entry_lines: _lines, ...entry }) => entry) })
  if (vouchers.length === 0) return
  enqueue({
    data: vouchers.flatMap((v) => v.journal_entry_lines.map((line) => ({ ...line, journal_entry_id: v.id }))),
  })
}

describe('findMatchingVouchersForInvoice', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('returns empty when the invoice has nothing remaining', async () => {
    const { supabase } = createQueuedMockSupabase()
    const invoice = makeInvoice({ remaining_amount: 0, paid_amount: 1000, total: 1000 })
    const result = await findMatchingVouchersForInvoice(
      supabase as never,
      'company-1',
      invoice as never,
    )
    expect(result).toEqual([])
  })

  it('returns empty when the journal lines query errors', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    const invoice = makeInvoice({
      remaining_amount: 1000,
      total: 1000,
      due_date: '2026-05-01',
    })
    enqueue({ data: AR_CREDIT_ROW }) // invoice_settlement_side
    enqueue({ data: null, error: { message: 'db error' } })
    const result = await findMatchingVouchersForInvoice(
      supabase as never,
      'company-1',
      invoice as never,
    )
    expect(result).toEqual([])
  })

  it('cash method: surfaces a verifikat that debits a bank account (19xx), no 1510 needed', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    const invoice = makeInvoice({
      remaining_amount: 1000,
      total: 1000,
      currency: 'SEK',
      due_date: '2026-05-01',
      invoice_number: 'F-1',
    })
    enqueue({ data: BANK_DEBIT_ROW }) // invoice_settlement_side
    enqueue({ data: [] }) // webshop_store_settings: no store
    // the voucher search (kontantmetoden: 19xx debit > 0)
    enqueueVouchers(enqueue, [
        {
          id: 'je-1',
          voucher_series: 'A',
          voucher_number: 7,
          entry_date: '2026-05-01',
          description: 'Betalning faktura F-1',
          status: 'posted',
          source_type: 'manual',
          fiscal_period_id: 'fp-1',
          company_id: 'company-1',
          journal_entry_lines: [
            {
              id: 'l1',
              account_number: '1930',
              debit_amount: 1000,
              credit_amount: 0,
              currency: 'SEK',
            },
            {
              id: 'l2',
              account_number: '3001',
              debit_amount: 0,
              credit_amount: 1000,
              currency: 'SEK',
            },
          ],
        },
    ])
    enqueue({ data: [{ journal_entry_id: 'je-1', account_number: '3001', debit_amount: 0, credit_amount: 1000 }] })
    enqueue({ data: [] }) // invoice_payments already-linked lookup
    enqueue({ data: [] }) // fiscal_periods lock lookup
    const result = await findMatchingVouchersForInvoice(
      supabase as never,
      'company-1',
      invoice as never,
    )
    expect(result).toHaveLength(1)
    expect(result[0].journal_entry_id).toBe('je-1')
    expect(result[0].ar_credit_amount).toBe(1000)
  })

  it('cash method: offers no private withdrawal or owner deposit that fits the amount (#146)', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    const invoice = makeInvoice({
      remaining_amount: 1000,
      total: 1000,
      currency: 'SEK',
      due_date: '2026-05-01',
      invoice_number: 'F-1',
    })
    const voucherRow = (id: string, number: number) => ({
      id,
      voucher_series: 'A',
      voucher_number: number,
      entry_date: '2026-05-01',
      description: 'Överföring',
      status: 'posted',
      source_type: 'manual',
      fiscal_period_id: 'fp-1',
      company_id: 'company-1',
    })
    enqueue({ data: BANK_DEBIT_ROW }) // invoice_settlement_side
    enqueue({ data: [] }) // webshop_store_settings: no store
    enqueueVouchers(enqueue, [
      { ...voucherRow('je-sale', 7), journal_entry_lines: [
        { id: 'l1', account_number: '1930', debit_amount: 1000, credit_amount: 0, currency: 'SEK' },
      ] },
      { ...voucherRow('je-deposit', 8), journal_entry_lines: [
        { id: 'l2', account_number: '1930', debit_amount: 1000, credit_amount: 0, currency: 'SEK' },
      ] },
      { ...voucherRow('je-withdrawal', 9), journal_entry_lines: [
        { id: 'l3', account_number: '2013', debit_amount: 1000, credit_amount: 0, currency: 'SEK' },
      ] },
    ])
    // Every line of the candidates (vouchersBookingSale).
    enqueue({
      data: [
        { id: 'l1', journal_entry_id: 'je-sale', account_number: '1930', debit_amount: 1000, credit_amount: 0 },
        { id: 'l1b', journal_entry_id: 'je-sale', account_number: '3001', debit_amount: 0, credit_amount: 1000 },
        { id: 'l2', journal_entry_id: 'je-deposit', account_number: '1930', debit_amount: 1000, credit_amount: 0 },
        { id: 'l2b', journal_entry_id: 'je-deposit', account_number: '2018', debit_amount: 0, credit_amount: 1000 },
        { id: 'l3', journal_entry_id: 'je-withdrawal', account_number: '2013', debit_amount: 1000, credit_amount: 0 },
        { id: 'l3b', journal_entry_id: 'je-withdrawal', account_number: '1930', debit_amount: 0, credit_amount: 1000 },
      ],
    })
    enqueue({ data: [] }) // invoice_items: no line account
    enqueue({ data: [] }) // invoice_payments already-linked lookup
    enqueue({ data: [] }) // fiscal_periods lock lookup

    const result = await findMatchingVouchersForInvoice(supabase as never, 'company-1', invoice as never)

    expect(result.map((c) => c.journal_entry_id)).toEqual(['je-sale'])
  })

  it('cash method: offers the card sale, never a verifikat that also pays the card claim out', async () => {
    // The samlingsverifikat books the sale and its payout together: its 1686
    // and 1930 debits are the same money, so it is no invoice's payment.
    const { supabase, enqueue } = createQueuedMockSupabase()
    const invoice = makeInvoice({
      remaining_amount: 1250,
      total: 1250,
      currency: 'SEK',
      due_date: '2026-05-01',
      invoice_number: 'F-1',
    })
    const voucherRow = (id: string, number: number) => ({
      id,
      voucher_series: 'A',
      voucher_number: number,
      entry_date: '2026-05-01',
      description: 'Kortförsäljning',
      status: 'posted',
      source_type: 'manual',
      fiscal_period_id: 'fp-1',
      company_id: 'company-1',
    })
    enqueue({ data: BANK_DEBIT_ROW }) // invoice_settlement_side
    enqueue({ data: [] }) // webshop_store_settings: no store
    enqueueVouchers(enqueue, [
      { ...voucherRow('je-card', 7), journal_entry_lines: [
        { id: 'l1', account_number: '1686', debit_amount: 1250, credit_amount: 0, currency: 'SEK' },
      ] },
      { ...voucherRow('je-both', 8), journal_entry_lines: [
        { id: 'l2', account_number: '1686', debit_amount: 1250, credit_amount: 0, currency: 'SEK' },
        { id: 'l2c', account_number: '1930', debit_amount: 1220, credit_amount: 0, currency: 'SEK' },
      ] },
    ])
    // Every line of the candidates (vouchersBookingSale).
    enqueue({
      data: [
        { id: 'l1', journal_entry_id: 'je-card', account_number: '1686', debit_amount: 1250, credit_amount: 0 },
        { id: 'l1b', journal_entry_id: 'je-card', account_number: '3001', debit_amount: 0, credit_amount: 1000 },
        { id: 'l1c', journal_entry_id: 'je-card', account_number: '2611', debit_amount: 0, credit_amount: 250 },
        { id: 'l2', journal_entry_id: 'je-both', account_number: '1686', debit_amount: 1250, credit_amount: 0 },
        { id: 'l2b', journal_entry_id: 'je-both', account_number: '3001', debit_amount: 0, credit_amount: 1000 },
        { id: 'l2d', journal_entry_id: 'je-both', account_number: '2611', debit_amount: 0, credit_amount: 250 },
        { id: 'l2c', journal_entry_id: 'je-both', account_number: '1930', debit_amount: 1220, credit_amount: 0 },
        { id: 'l2e', journal_entry_id: 'je-both', account_number: '6570', debit_amount: 30, credit_amount: 0 },
        { id: 'l2f', journal_entry_id: 'je-both', account_number: '1686', debit_amount: 0, credit_amount: 1250 },
      ],
    })
    enqueue({ data: [] }) // invoice_items: no line account
    enqueue({ data: [] }) // invoice_payments already-linked lookup
    enqueue({ data: [] }) // fiscal_periods lock lookup

    const result = await findMatchingVouchersForInvoice(supabase as never, 'company-1', invoice as never)

    expect(result.map((c) => c.journal_entry_id)).toEqual(['je-card'])
  })

  it('cash method: offers the sale on the store\'s own claim account, never its samlingsverifikat', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    const invoice = makeInvoice({
      remaining_amount: 1250,
      total: 1250,
      currency: 'SEK',
      due_date: '2026-05-01',
      invoice_number: 'F-1',
    })
    const voucherRow = (id: string, number: number) => ({
      id,
      voucher_series: 'A',
      voucher_number: number,
      entry_date: '2026-05-01',
      description: 'Klarna',
      status: 'posted',
      source_type: 'manual',
      fiscal_period_id: 'fp-1',
      company_id: 'company-1',
    })
    enqueue({ data: BANK_DEBIT_ROW }) // invoice_settlement_side
    enqueue({ data: [{ payment_method_account_map: { klarna: { mode: 'book', account: '1687' } } }] }) // webshop_store_settings
    enqueueVouchers(enqueue, [
      { ...voucherRow('je-store', 7), journal_entry_lines: [
        { id: 'l1', account_number: '1687', debit_amount: 1250, credit_amount: 0, currency: 'SEK' },
      ] },
      { ...voucherRow('je-both', 8), journal_entry_lines: [
        { id: 'l2', account_number: '1687', debit_amount: 1250, credit_amount: 0, currency: 'SEK' },
        { id: 'l2c', account_number: '1930', debit_amount: 1220, credit_amount: 0, currency: 'SEK' },
      ] },
    ])
    // Every line of the candidates (vouchersBookingSale).
    enqueue({
      data: [
        { id: 'l1', journal_entry_id: 'je-store', account_number: '1687', debit_amount: 1250, credit_amount: 0 },
        { id: 'l1b', journal_entry_id: 'je-store', account_number: '3001', debit_amount: 0, credit_amount: 1000 },
        { id: 'l1c', journal_entry_id: 'je-store', account_number: '2611', debit_amount: 0, credit_amount: 250 },
        { id: 'l2', journal_entry_id: 'je-both', account_number: '1687', debit_amount: 1250, credit_amount: 0 },
        { id: 'l2b', journal_entry_id: 'je-both', account_number: '3001', debit_amount: 0, credit_amount: 1000 },
        { id: 'l2d', journal_entry_id: 'je-both', account_number: '2611', debit_amount: 0, credit_amount: 250 },
        { id: 'l2c', journal_entry_id: 'je-both', account_number: '1930', debit_amount: 1220, credit_amount: 0 },
        { id: 'l2e', journal_entry_id: 'je-both', account_number: '6570', debit_amount: 30, credit_amount: 0 },
        { id: 'l2f', journal_entry_id: 'je-both', account_number: '1687', debit_amount: 0, credit_amount: 1250 },
      ],
    })
    enqueue({ data: [] }) // invoice_items: no line account
    enqueue({ data: [] }) // invoice_payments already-linked lookup
    enqueue({ data: [] }) // fiscal_periods lock lookup

    const result = await findMatchingVouchersForInvoice(supabase as never, 'company-1', invoice as never)

    expect(result.map((c) => c.journal_entry_id)).toEqual(['je-store'])
    expect(result[0].ar_credit_amount).toBe(1250)
    // The search reads the store's account beside 19xx, 2013, 1686 and 1580.
    expect(findCalls('journal_entry_lines', 'or')[0]?.[0]).toContain('account_number.eq.1687')
  })

  it('cash method: offers nothing when the stores cannot be read', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    const invoice = makeInvoice({ remaining_amount: 1000, total: 1000, currency: 'SEK', due_date: '2026-05-01' })
    enqueue({ data: BANK_DEBIT_ROW }) // invoice_settlement_side
    enqueue({ data: null, error: { message: 'boom' } }) // webshop_store_settings
    expect(await findMatchingVouchersForInvoice(supabase as never, 'company-1', invoice as never)).toEqual([])
    expect(findCalls('journal_entries', 'select')).toEqual([])
  })

  it('cash method: offers nothing when the sale guard cannot read the lines', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    const invoice = makeInvoice({ remaining_amount: 1000, total: 1000, currency: 'SEK', due_date: '2026-05-01' })
    enqueue({ data: BANK_DEBIT_ROW }) // invoice_settlement_side
    enqueue({ data: [] }) // webshop_store_settings: no store
    enqueueVouchers(enqueue, [cashVoucher('Betalning', 1000)])
    enqueue({ data: null, error: { message: 'boom' } })
    expect(await findMatchingVouchersForInvoice(supabase as never, 'company-1', invoice as never)).toEqual([])
  })

  // Reference matching follows the supplier side (desk crm#64): the invoice
  // number must stand alone as a number in the text, and only an amount that
  // settles the invoice makes it a 0.99 match.
  function cashVoucher(description: string, debit: number) {
    return {
      id: 'je-1',
      voucher_series: 'A',
      voucher_number: 7,
      entry_date: '2026-05-01',
      description,
      status: 'posted',
      source_type: 'manual',
      fiscal_period_id: 'fp-1',
      company_id: 'company-1',
      journal_entry_lines: [
        { id: 'l1', account_number: '1930', debit_amount: debit, credit_amount: 0, currency: 'SEK' },
        { id: 'l2', account_number: '3001', debit_amount: 0, credit_amount: debit, currency: 'SEK' },
      ],
    }
  }
  async function searchCash(description: string, debit: number) {
    const { supabase, enqueue } = createQueuedMockSupabase()
    const invoice = makeInvoice({
      remaining_amount: 1000,
      total: 1000,
      currency: 'SEK',
      due_date: '2026-05-01',
      invoice_number: 'F-1',
    })
    enqueue({ data: BANK_DEBIT_ROW }) // invoice_settlement_side
    enqueue({ data: [] }) // webshop_store_settings: no store
    enqueueVouchers(enqueue, [cashVoucher(description, debit)])
    enqueue({ data: [{ journal_entry_id: 'je-1', account_number: '3001', debit_amount: 0, credit_amount: debit }] })
    enqueue({ data: [] })
    enqueue({ data: [] })
    return findMatchingVouchersForInvoice(supabase as never, 'company-1', invoice as never)
  }

  it('does not read invoice number F-1 inside F-12', async () => {
    const result = await searchCash('Betalning faktura F-12', 1000)
    expect(result).toHaveLength(1)
    expect(result[0].confidence).toBeLessThan(0.9)
    expect(result[0].match_reason).not.toContain('Fakturanummer')
  })

  it('keeps an invoice number with a partial amount as a 0.90 hint', async () => {
    const result = await searchCash('Betalning faktura F-1', 400)
    expect(result).toHaveLength(1)
    expect(result[0].confidence).toBe(0.9)
    expect(result[0].match_reason).toContain('avviker')
  })

  it('gives 0.99 when the invoice number and the settling amount agree', async () => {
    const result = await searchCash('Betalning faktura F-1', 1000)
    expect(result[0].confidence).toBe(0.99)
    expect(result[0].match_reason).toContain('beloppet stämmer')
  })
})

// ============================================================
// findMatchingVouchersForInvoice: the "låst period" advisory flag
//
// fiscal_periods has NO `status` column: open/locked/closed is derived from
// is_closed + locked_at (same source the enforce_period_lock trigger uses).
// Asking for a phantom column makes PostgREST error out, the lock list comes
// back empty and every candidate is silently advertised as "open".
// ============================================================

type QueuedMockSupabase = ReturnType<typeof createQueuedMockSupabase>['supabase']
type QueuedResult = { data?: unknown; error?: unknown }

/**
 * Record the exact column list handed to each `.select()`, per table. The
 * queued mock resolves whatever was enqueued regardless of the columns asked
 * for, so it happily swallows a column that does not exist in Postgres: a
 * data-only assertion cannot catch a phantom column, the select string can.
 */
function recordSelects(supabase: QueuedMockSupabase) {
  const selects: { table: string; columns: string }[] = []
  const original = supabase.from.getMockImplementation() as (table: string) => object
  supabase.from.mockImplementation((table: string) => {
    const chain = original(table)
    return new Proxy(chain, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver)
        if (prop !== 'select' || typeof value !== 'function') return value
        return (...args: unknown[]) => {
          selects.push({ table, columns: String(args[0] ?? '') })
          return (value as (...a: unknown[]) => unknown)(...args)
        }
      },
    })
  })
  return selects
}

/** One accrual candidate (1510 credit 1000) in fiscal period `fp-1`. */
function enqueueSingleAccrualCandidate(
  enqueue: (r: QueuedResult) => void,
  periodLookup: QueuedResult,
) {
  enqueue({ data: AR_CREDIT_ROW }) // invoice_settlement_side
  enqueueVouchers(enqueue, [
      {
        id: 'je-1',
        voucher_series: 'A',
        voucher_number: 7,
        entry_date: '2026-05-01',
        description: 'Betalning faktura F-1',
        status: 'posted',
        source_type: 'manual',
        fiscal_period_id: 'fp-1',
        company_id: 'company-1',
        journal_entry_lines: [
          {
            id: 'l1',
            account_number: '1510',
            debit_amount: 0,
            credit_amount: 1000,
            currency: 'SEK',
          },
        ],
      },
  ])
  enqueue({ data: [] }) // invoice_payments already-linked lookup
  enqueue(periodLookup) // fiscal_periods lock lookup
}

function lockTestInvoice() {
  return makeInvoice({
    remaining_amount: 1000,
    total: 1000,
    currency: 'SEK',
    due_date: '2026-05-01',
    invoice_number: 'F-1',
  })
}

describe('findMatchingVouchersForInvoice: period_locked flag', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('asks fiscal_periods for is_closed + locked_at, never a `status` column', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    const selects = recordSelects(supabase)
    enqueueSingleAccrualCandidate(enqueue, {
      data: [{ id: 'fp-1', is_closed: false, locked_at: null }],
    })
    await findMatchingVouchersForInvoice(
      supabase as never,
      'company-1',
      lockTestInvoice() as never,
    )
    const periodSelect = selects.find((s) => s.table === 'fiscal_periods')
    expect(periodSelect).toBeDefined()
    expect(periodSelect?.columns).toBe('id, is_closed, locked_at')
    expect(periodSelect?.columns).not.toContain('status')
  })

  it.each([
    ['open', { id: 'fp-1', is_closed: false, locked_at: null }, false],
    ['locked', { id: 'fp-1', is_closed: false, locked_at: '2026-06-30T10:00:00Z' }, true],
    ['closed', { id: 'fp-1', is_closed: true, locked_at: '2026-06-30T10:00:00Z' }, true],
  ])('flags a %s period as period_locked=%s', async (_label, period, expected) => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueueSingleAccrualCandidate(enqueue, { data: [period] })
    const result = await findMatchingVouchersForInvoice(
      supabase as never,
      'company-1',
      lockTestInvoice() as never,
    )
    expect(result).toHaveLength(1)
    expect(result[0].period_locked).toBe(expected)
  })

  it('fails closed: a fiscal_periods lookup error does not advertise the period as open', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueueSingleAccrualCandidate(enqueue, {
      data: null,
      error: { message: 'column fiscal_periods.status does not exist' },
    })
    const result = await findMatchingVouchersForInvoice(
      supabase as never,
      'company-1',
      lockTestInvoice() as never,
    )
    expect(result).toHaveLength(1)
    expect(result[0].period_locked).toBe(true)
  })
})

// ============================================================
// linkInvoiceToVoucher: outcome shape & event emission
// ============================================================

describe('linkInvoiceToVoucher', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    eventBus.clear()
  })

  // linkInvoiceToVoucher now delegates validation + writes to the atomic
  // link_invoice_to_voucher RPC (audit C2): the wrapper's job is calling it
  // with the right args and mapping the jsonb result/transport errors through.
  // Guard behaviour itself is covered by voucher-matching.pg.test.ts against
  // the real RPC.

  it('passes a guard rejection from the RPC through unchanged', async () => {
    const rpc = vi.fn().mockResolvedValue({
      data: { ok: false, code: 'LINK_VOUCHER_INVOICE_FULLY_PAID', details: { status: 'paid' } },
      error: null,
    })
    const result = await linkInvoiceToVoucher(
      { rpc } as never,
      'user-1',
      'company-1',
      { invoiceId: 'inv-1', journalEntryId: 'je-1' },
    )
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.code).toBe('LINK_VOUCHER_INVOICE_FULLY_PAID')
      expect(result.details).toEqual({ status: 'paid' })
    }
    expect(rpc).toHaveBeenCalledWith('link_invoice_to_voucher', {
      p_invoice_id: 'inv-1',
      p_journal_entry_id: 'je-1',
      p_user_id: 'user-1',
      p_company_id: 'company-1',
      p_notes: null,
    })
  })

  it('maps an RPC transport error to LINK_VOUCHER_DB_ERROR', async () => {
    const rpc = vi.fn().mockResolvedValue({ data: null, error: { message: 'connection reset' } })
    const result = await linkInvoiceToVoucher(
      { rpc } as never,
      'user-1',
      'company-1',
      { invoiceId: 'inv-1', journalEntryId: 'je-1' },
    )
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.code).toBe('LINK_VOUCHER_DB_ERROR')
      expect(result.details).toEqual({ reason: 'connection reset' })
    }
  })

  it('maps an empty RPC response to LINK_VOUCHER_DB_ERROR', async () => {
    const rpc = vi.fn().mockResolvedValue({ data: null, error: null })
    const result = await linkInvoiceToVoucher(
      { rpc } as never,
      'user-1',
      'company-1',
      { invoiceId: 'inv-1', journalEntryId: 'je-1' },
    )
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).toBe('LINK_VOUCHER_DB_ERROR')
  })

  // Issue #1259: an invoice settled through this path must not leave other
  // transactions pointing at it as a match suggestion.
  function enqueueRpcOk(
    enqueue: (r: { data?: unknown; error?: unknown }) => void,
    invoiceStatus: 'paid' | 'partially_paid',
  ) {
    enqueue({
      data: {
        ok: true,
        payment_id: 'pay-1',
        invoice_status: invoiceStatus,
        paid_amount: invoiceStatus === 'paid' ? 1000 : 400,
        remaining_amount: invoiceStatus === 'paid' ? 0 : 600,
        payment_amount: invoiceStatus === 'paid' ? 1000 : 400,
        journal_entry_id: 'je-1',
        currency: 'SEK',
        payment_date: '2026-06-01',
      },
      error: null,
    })
    // Post-link invoice re-fetch for the event payload.
    enqueue({ data: null, error: null })
  }

  it('retires the settled invoice suggestions on a full payment', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueueRpcOk(enqueue, 'paid')

    const result = await linkInvoiceToVoucher(supabase as never, 'user-1', 'company-1', {
      invoiceId: 'inv-1',
      journalEntryId: 'je-1',
    })

    expect(result.ok).toBe(true)
    expect(mockClearSuggestions).toHaveBeenCalledTimes(1)
    expect(mockClearSuggestions).toHaveBeenCalledWith(supabase, 'company-1', 'invoice', 'inv-1')
  })

  it('attaches the invoice PDF to the linked verifikat as underlag after a successful link', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueueRpcOk(enqueue, 'paid')

    const result = await linkInvoiceToVoucher(supabase as never, 'user-1', 'company-1', {
      invoiceId: 'inv-1',
      journalEntryId: 'je-1',
    })

    expect(result.ok).toBe(true)
    expect(mockAnchorCustomerDoc).toHaveBeenCalledTimes(1)
    expect(mockAnchorCustomerDoc).toHaveBeenCalledWith(supabase, 'company-1', 'inv-1', 'user-1')
  })

  it('does not touch the invoice PDF when the RPC rejects the link', async () => {
    const rpc = vi.fn().mockResolvedValue({
      data: { ok: false, code: 'LINK_VOUCHER_INVOICE_FULLY_PAID' },
      error: null,
    })
    const result = await linkInvoiceToVoucher({ rpc } as never, 'user-1', 'company-1', {
      invoiceId: 'inv-1',
      journalEntryId: 'je-1',
    })
    expect(result.ok).toBe(false)
    expect(mockAnchorCustomerDoc).not.toHaveBeenCalled()
  })

  it('leaves the suggestions alone on a partial payment: the invoice is still matchable', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueueRpcOk(enqueue, 'partially_paid')

    const result = await linkInvoiceToVoucher(supabase as never, 'user-1', 'company-1', {
      invoiceId: 'inv-1',
      journalEntryId: 'je-1',
    })

    expect(result.ok).toBe(true)
    expect(mockClearSuggestions).not.toHaveBeenCalled()
  })

  it('emits invoice.paid once when the link settles the invoice in full', async () => {
    const paid = vi.fn()
    eventBus.on('invoice.paid', paid)
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({
      data: {
        ok: true,
        payment_id: 'pay-1',
        invoice_status: 'paid',
        paid_amount: 1000,
        remaining_amount: 0,
        payment_amount: 1000,
        journal_entry_id: 'je-1',
        currency: 'SEK',
        payment_date: '2026-06-01',
      },
      error: null,
    })
    enqueue({ data: { id: 'inv-1', status: 'paid', remaining_amount: 0 }, error: null }) // post-link re-fetch

    const result = await linkInvoiceToVoucher(supabase as never, 'user-1', 'company-1', {
      invoiceId: 'inv-1',
      journalEntryId: 'je-1',
    })

    expect(result.ok).toBe(true)
    expect(paid).toHaveBeenCalledTimes(1)
    // A befarad kundförlust reserve the payment made unnecessary comes back,
    // dated at the payment.
    expect(mockReleaseReserve).toHaveBeenCalledWith(supabase, 'company-1', 'user-1', {
      invoiceId: 'inv-1',
      entryDate: '2026-06-01',
      trigger: 'payment',
    })
    expect(paid).toHaveBeenCalledWith({
      invoice: expect.objectContaining({ id: 'inv-1', status: 'paid' }),
      paymentAmount: 1000,
      paymentDate: '2026-06-01',
      userId: 'user-1',
      companyId: 'company-1',
    })
  })

  // The link posts nothing of its own, except the kursdifferens verifikat
  // (3960/7960) a foreign invoice settled at another rate needs. That one is
  // posted in SQL, so the engine door announces it.
  it('announces the kursdifferens verifikat the link posts with journal_entry.committed', async () => {
    const committed = vi.fn()
    eventBus.on('journal_entry.committed', committed)
    const fxEntry = { id: 'je-fx', company_id: 'company-1', status: 'posted', voucher_series: 'A', voucher_number: 31, lines: [] }
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({
      data: {
        ok: true,
        payment_id: 'pay-1',
        invoice_status: 'paid',
        paid_amount: 100,
        remaining_amount: 0,
        payment_amount: 100,
        journal_entry_id: 'je-1',
        currency: 'EUR',
        payment_date: '2026-06-01',
        fx_settled_sek: 1150,
        fx_residual_sek: -12.5,
        fx_journal_entry_id: 'je-fx',
        fx_voucher_number: 31,
      },
      error: null,
    })
    enqueue({ data: fxEntry, error: null }) // the engine door reloads the kursdifferens verifikat
    enqueue({ data: null, error: null }) // post-link invoice re-fetch

    const result = await linkInvoiceToVoucher(supabase as never, 'user-1', 'company-1', {
      invoiceId: 'inv-1',
      journalEntryId: 'je-1',
    })

    expect(result.ok).toBe(true)
    expect(committed).toHaveBeenCalledTimes(1)
    expect(committed).toHaveBeenCalledWith({ entry: fxEntry, userId: 'user-1', companyId: 'company-1' })
    // The first journal_entries read is the door's reload, scoped to the
    // company; later ones belong to the bank-feed reconcile.
    expect(findCalls('journal_entries', 'eq').slice(0, 2)).toEqual([
      ['id', 'je-fx'],
      ['company_id', 'company-1'],
    ])
  })

  it('announces nothing when the link posts no kursdifferens: the linked voucher was announced when posted', async () => {
    const committed = vi.fn()
    eventBus.on('journal_entry.committed', committed)
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueueRpcOk(enqueue, 'paid')

    const result = await linkInvoiceToVoucher(supabase as never, 'user-1', 'company-1', {
      invoiceId: 'inv-1',
      journalEntryId: 'je-1',
    })

    expect(result.ok).toBe(true)
    expect(committed).not.toHaveBeenCalled()
    expect(findCalls('journal_entries', 'select')).not.toContainEqual(['*, lines:journal_entry_lines(*)'])
  })

  it('does not emit invoice.paid when the link only pays part of the invoice', async () => {
    const paid = vi.fn()
    eventBus.on('invoice.paid', paid)
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({
      data: {
        ok: true,
        payment_id: 'pay-1',
        invoice_status: 'partially_paid',
        paid_amount: 400,
        remaining_amount: 600,
        payment_amount: 400,
        journal_entry_id: 'je-1',
        currency: 'SEK',
        payment_date: '2026-06-01',
      },
      error: null,
    })
    enqueue({ data: { id: 'inv-1', status: 'partially_paid', remaining_amount: 600 }, error: null })

    const result = await linkInvoiceToVoucher(supabase as never, 'user-1', 'company-1', {
      invoiceId: 'inv-1',
      journalEntryId: 'je-1',
    })

    expect(result.ok).toBe(true)
    expect(paid).not.toHaveBeenCalled()
  })
})
