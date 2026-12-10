/**
 * The 244x-credit (`ap_credit`) side of the supplier voucher matcher: an
 * invoice whose total is below zero (a leverantörskreditfaktura keyed in as an
 * invoice), settled by the money the supplier pays back or a set-off.
 *
 * The side itself is decided by the DB function
 * supplier_invoice_settlement_side and pinned in
 * tests/pg/link-supplier-invoice-below-zero.pg.test.ts; here the lookup is
 * stubbed to answer `ap_credit`, and what is pinned is that the matcher and
 * the pre-stage validator FOLLOW it: the remainder read above zero, the credit
 * column, capacity counting only this side's rows, no SEK-booked fallback,
 * and amounts answered with the invoice's sign, as the RPC writes them.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'

vi.mock('@/lib/payments/orders/signed-payment', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/payments/orders/signed-payment')>()),
  findSignedBankPayment: vi.fn(async () => null),
}))
import {
  validateVoucherForSupplierInvoiceLink,
  findMatchingVouchersForSupplierInvoice,
} from '../supplier-voucher-matching'
import { settlementSign, type SupplierSettlementSide } from '../supplier-settlement-side'
import { makeSupplierInvoice, createQueuedMockSupabase } from '@/tests/helpers'
import { roundOre } from '@/lib/money'

const AP_CREDIT: SupplierSettlementSide = { side: 'ap_credit', accountPrefix: '244', entrySide: 'credit' }

const { mockResolveSide } = vi.hoisted(() => ({ mockResolveSide: vi.fn() }))
vi.mock('@/lib/invoices/supplier-settlement-side', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../supplier-settlement-side')>()
  return { ...actual, resolveSupplierSettlementSide: mockResolveSide }
})

vi.mock('@/lib/invoices/clear-settled-invoice-suggestions', () => ({
  clearSettledInvoiceSuggestions: vi.fn(),
}))

const voucher = () => ({
  id: 'je-1',
  voucher_series: 'A',
  voucher_number: 12,
  entry_date: '2026-04-28',
  description: 'Återbetalning Leverantor AB',
  status: 'posted',
  source_type: 'manual',
  fiscal_period_id: 'fp-1',
  company_id: 'company-1',
})

/** The supplier pays the credit back: Dr 1930 / Cr 2440. */
const refundLines = (amount: number, currency = 'SEK') => [
  { account_number: '1930', debit_amount: amount, credit_amount: 0, currency: 'SEK' },
  { account_number: '2440', debit_amount: 0, credit_amount: amount, currency, amount_in_currency: null },
]

/** A credit note keyed in as an invoice: every amount below zero. */
const belowZeroInvoice = (remaining = -1250, total = remaining, currency = 'SEK') =>
  makeSupplierInvoice({
    id: 'si-1',
    total,
    paid_amount: roundOre(total - remaining),
    remaining_amount: remaining,
    currency,
    exchange_rate: currency === 'SEK' ? 1 : 11.5,
  })

describe('settlementSign', () => {
  it('is -1 on the 244x credit and 1 on the other sides', () => {
    expect(settlementSign(AP_CREDIT)).toBe(-1)
    expect(settlementSign({ side: 'ap_debit', accountPrefix: '244', entrySide: 'debit' })).toBe(1)
    expect(settlementSign({ side: 'bank_credit', accountPrefix: '19', entrySide: 'credit' })).toBe(1)
  })
})

describe('validateVoucherForSupplierInvoiceLink: ap_credit side', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockResolveSide.mockResolvedValue(AP_CREDIT)
  })

  async function validate(
    invoice: ReturnType<typeof makeSupplierInvoice>,
    queue: Array<{ data?: unknown; error?: unknown }>,
    amount?: number,
  ) {
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    enqueueMany(queue)
    return validateVoucherForSupplierInvoiceLink(supabase as never, 'company-1', invoice as never, 'je-1', amount)
  }

  it('accepts the refund verifikat and answers with the invoice\'s sign, as the RPC writes it', async () => {
    const result = await validate(belowZeroInvoice(-1250), [
      { data: voucher() },
      { data: [] }, // is it a supplier invoice's registration?
      { data: refundLines(1250) },
      { data: [] }, // payment rows on the voucher (capacity)
      { data: [] }, // already linked to this invoice?
    ])
    expect(result).toMatchObject({
      ok: true,
      settlementSide: 'ap_credit',
      apDebitAmount: 1250,
      paymentAmount: -1250,
      remainingAfter: 0,
      isFullyPaid: true,
      voucherRemainingAfter: 0,
    })
    if (result.ok) expect(Object.is(result.remainingAfter, -0)).toBe(false)
  })

  it('settles part of the remainder and keeps the rest below zero', async () => {
    const result = await validate(belowZeroInvoice(-1250), [
      { data: voucher() },
      { data: [] }, // is it a supplier invoice's registration?
      { data: refundLines(500) },
      { data: [] },
      { data: [] },
    ])
    expect(result).toMatchObject({ ok: true, paymentAmount: -500, remainingAfter: -750, isFullyPaid: false })
  })

  it('refuses a 244x debit with its own code', async () => {
    const result = await validate(belowZeroInvoice(-1250), [
      { data: voucher() },
      { data: [] }, // is it a supplier invoice's registration?
      {
        data: [
          { account_number: '2440', debit_amount: 1250, credit_amount: 0, currency: 'SEK' },
          { account_number: '1930', debit_amount: 0, credit_amount: 1250, currency: 'SEK' },
        ],
      },
    ])
    expect(result).toMatchObject({ ok: false, code: 'LINK_SI_VOUCHER_NO_AP_CREDIT' })
  })

  it('refuses a credit larger than what is still to come back, on magnitudes', async () => {
    const result = await validate(belowZeroInvoice(-750, -1250), [
      { data: voucher() },
      { data: [] }, // is it a supplier invoice's registration?
      { data: refundLines(800) },
      { data: [] },
    ])
    expect(result).toMatchObject({
      ok: false,
      code: 'LINK_SI_VOUCHER_AMOUNT_EXCEEDS_REMAINING',
      details: { ap_credit: 800, remaining: 750 },
    })
  })

  it('counts only the rows of this side: a positive row for a paid invoice uses none of the credit', async () => {
    const result = await validate(belowZeroInvoice(-200), [
      { data: voucher() },
      { data: [] }, // is it a supplier invoice's registration?
      {
        data: [
          { account_number: '2440', debit_amount: 1000, credit_amount: 0, currency: 'SEK' },
          { account_number: '2440', debit_amount: 0, credit_amount: 200, currency: 'SEK' },
          { account_number: '1930', debit_amount: 0, credit_amount: 800, currency: 'SEK' },
        ],
      },
      { data: [{ supplier_invoice_id: 'si-other', journal_entry_id: 'je-1', amount: 1000, currency: 'SEK' }] },
      { data: [] },
    ])
    expect(result).toMatchObject({ ok: true, paymentAmount: -200, isFullyPaid: true })
  })

  it('counts a negative row of another credit as used', async () => {
    const result = await validate(belowZeroInvoice(-100), [
      { data: voucher() },
      { data: [] }, // is it a supplier invoice's registration?
      { data: refundLines(200) },
      { data: [{ supplier_invoice_id: 'si-other', journal_entry_id: 'je-1', amount: -200, currency: 'SEK' }] },
    ])
    expect(result).toMatchObject({ ok: false, code: 'LINK_SI_VOUCHER_FULLY_ALLOCATED', details: { ap_credit: 200, already_linked: 200 } })
  })

  it('refuses a foreign invoice whose 244x credit is in kronor only (no SEK-booked fallback)', async () => {
    const result = await validate(belowZeroInvoice(-100, -100, 'EUR'), [
      { data: voucher() },
      { data: [] }, // is it a supplier invoice's registration?
      { data: refundLines(1150) },
    ])
    expect(result).toMatchObject({
      ok: false,
      code: 'LINK_SI_VOUCHER_CURRENCY_MISMATCH',
      details: { reason: 'credit_needs_invoice_currency' },
    })
  })

  it('refuses another invoice\'s registration verifikat, by its source type without a read', async () => {
    const result = await validate(belowZeroInvoice(-1000), [
      { data: { ...voucher(), source_type: 'supplier_invoice_registered' } },
    ])
    expect(result).toMatchObject({
      ok: false,
      code: 'LINK_SI_VOUCHER_NO_AP_CREDIT',
      details: { reason: 'registration_verifikat' },
    })
  })

  it('refuses a verifikat an invoice names as its registration', async () => {
    const result = await validate(belowZeroInvoice(-1000), [
      { data: voucher() },
      { data: [{ registration_journal_entry_id: 'je-1' }] },
    ])
    expect(result).toMatchObject({
      ok: false,
      code: 'LINK_SI_VOUCHER_NO_AP_CREDIT',
      details: { reason: 'registration_verifikat' },
    })
  })

  it('refuses an invoice with nothing left to come back as fully paid', async () => {
    const result = await validate(belowZeroInvoice(0, -1250), [])
    expect(result).toMatchObject({ ok: false, code: 'LINK_SI_VOUCHER_INVOICE_FULLY_PAID' })
  })
})

describe('findMatchingVouchersForSupplierInvoice: ap_credit side', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockResolveSide.mockResolvedValue(AP_CREDIT)
  })

  const entry = (id: string) => ({
    id,
    voucher_series: 'A',
    voucher_number: 42,
    entry_date: '2026-04-28',
    description: 'Återbetalning Leverantor AB',
    status: 'posted',
    source_type: 'manual',
    fiscal_period_id: 'period-1',
  })

  const creditLine = (entryId: string, credit: number) => ({
    id: `line-${entryId}`,
    journal_entry_id: entryId,
    account_number: '2440',
    debit_amount: 0,
    credit_amount: credit,
    currency: 'SEK',
  })

  it('searches 244x credits and offers the refund for the magnitude of the remainder', async () => {
    const { supabase, enqueueMany, findCalls } = createQueuedMockSupabase()
    enqueueMany([
      { data: [entry('je-1')] },
      { data: [creditLine('je-1', 1250)] },
      { data: [] }, // which candidates are a supplier invoice's registration
      { data: [] }, // payment rows on the candidate vouchers
      { data: [{ id: 'period-1', is_closed: false, locked_at: null }] },
    ])

    const result = await findMatchingVouchersForSupplierInvoice(
      supabase as never,
      'company-1',
      { ...belowZeroInvoice(-1250), due_date: '2026-05-01', supplier_invoice_number: 'K-77' } as never,
    )

    expect(findCalls('journal_entry_lines', 'like')).toEqual([['account_number', '244%']])
    expect(findCalls('journal_entry_lines', 'gt')).toEqual([['credit_amount', 0]])
    expect(result).toHaveLength(1)
    expect(result[0]).toMatchObject({ journal_entry_id: 'je-1', ap_debit_amount: 1250, settlement_side: 'ap_credit' })
  })

  it('offers no supplier invoice\'s registration verifikat', async () => {
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    enqueueMany([
      { data: [entry('je-1'), { ...entry('je-2'), source_type: 'supplier_invoice_registered' }, entry('je-3')] },
      { data: [creditLine('je-1', 1250), creditLine('je-2', 1250), creditLine('je-3', 1250)] },
      { data: [{ registration_journal_entry_id: 'je-3' }] }, // je-3 is an invoice's registration
      { data: [] }, // payment rows on the candidate vouchers
      { data: [{ id: 'period-1', is_closed: false, locked_at: null }] },
    ])

    const result = await findMatchingVouchersForSupplierInvoice(
      supabase as never,
      'company-1',
      { ...belowZeroInvoice(-1250), due_date: '2026-05-01', supplier_invoice_number: 'K-77' } as never,
    )
    expect(result.map((c) => c.journal_entry_id)).toEqual(['je-1'])
  })

  it('reads nothing for an invoice with nothing left either way', async () => {
    const { supabase } = createQueuedMockSupabase()
    const result = await findMatchingVouchersForSupplierInvoice(
      supabase as never,
      'company-1',
      belowZeroInvoice(0, -1250) as never,
    )
    expect(result).toEqual([])
    expect(mockResolveSide).not.toHaveBeenCalled()
  })
})
