/**
 * The 19xx-debit (`bank_debit`) side of the supplier voucher matcher: a
 * kontantmetod credit note registered without a verifikat, booked when the
 * supplier pays the money back (Dr 1930 / Cr cost / Cr 2641).
 *
 * The side itself is decided by the DB function
 * supplier_invoice_settlement_side and pinned in
 * tests/pg/link-supplier-invoice-kontant-credit.pg.test.ts; here the lookup is
 * stubbed to answer `bank_debit`, and what is pinned is that the pre-stage
 * validator FOLLOWS it: the remainder read above zero, the 19xx debit, only a
 * verifikat that credits the credit note's own cost account, and amounts
 * answered with the invoice's sign, as the RPC writes them.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'

// The cut-off and refund-row reads: stubbed so they take no slot in the
// queued Supabase mock; the link guards' own behaviour is pinned below and in
// tests/pg/link-supplier-invoice-kontant-credit.pg.test.ts.
const { mockCutoffEnd, mockBankRefunds } = vi.hoisted(() => ({
  mockCutoffEnd: vi.fn(async (): Promise<string | null> => null),
  mockBankRefunds: vi.fn(async (): Promise<Set<string>> => new Set()),
}))
vi.mock('@/lib/invoices/supplier-link-guards', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/invoices/supplier-link-guards')>()),
  latestPayableCutoffEnd: mockCutoffEnd,
  bankRefundInvoiceIds: mockBankRefunds,
}))
vi.mock('@/lib/payments/orders/signed-payment', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/payments/orders/signed-payment')>()),
  findSignedBankPayment: vi.fn(async () => null),
}))
import { validateVoucherForSupplierInvoiceLink } from '../supplier-voucher-matching'
import { settlementSign, voucherRefundsPurchase,
  voucherRefundShare, type SupplierSettlementSide } from '../supplier-settlement-side'
import { makeSupplierInvoice, createQueuedMockSupabase } from '@/tests/helpers'
import { roundOre } from '@/lib/money'

const BANK_DEBIT: SupplierSettlementSide = { side: 'bank_debit', accountPrefix: '19', entrySide: 'debit' }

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
  entry_date: '2026-11-30',
  description: 'Återbetalning Telia',
  status: 'posted',
  source_type: 'manual',
  fiscal_period_id: 'fp-1',
  company_id: 'company-1',
})

/** The supplier pays the credit back: Dr 1930 / Cr the cost / Cr 2641. */
const refundLines = (amount: number, account = '6212') => {
  const vat = roundOre(amount * 0.2)
  return [
    { account_number: '1930', debit_amount: amount, credit_amount: 0, currency: 'SEK' },
    { account_number: account, debit_amount: 0, credit_amount: roundOre(amount - vat), currency: 'SEK' },
    { account_number: '2641', debit_amount: 0, credit_amount: vat, currency: 'SEK' },
  ]
}

const creditNote = (remaining = -2234, total = remaining) =>
  makeSupplierInvoice({
    id: 'si-1',
    total,
    paid_amount: roundOre(total - remaining),
    remaining_amount: remaining,
    currency: 'SEK',
    exchange_rate: 1,
    registration_journal_entry_id: null,
  })

const items = [{ id: 'it-1', account_number: '6212' }]

describe('settlementSign and voucherRefundsPurchase on bank_debit', () => {
  it('writes with the invoice\'s sign', () => {
    expect(settlementSign(BANK_DEBIT)).toBe(-1)
  })

  it('takes a purchase back only on a credit to one of the credit note\'s own cost accounts', () => {
    expect(voucherRefundsPurchase(refundLines(2234), ['6212'])).toBe(true)
    expect(voucherRefundsPurchase(refundLines(2234, '5010'), ['6212'])).toBe(false)
    expect(
      voucherRefundsPurchase(
        [
          { account_number: '1930', debit_amount: 2234, credit_amount: 0 },
          { account_number: '1510', debit_amount: 0, credit_amount: 2234 },
        ],
        ['6212'],
      ),
    ).toBe(false)
    // A cost debit (a payment out) takes nothing back.
    expect(
      voucherRefundsPurchase(
        [
          { account_number: '6212', debit_amount: 1787.2, credit_amount: 0 },
          { account_number: '1930', debit_amount: 0, credit_amount: 1787.2 },
        ],
        ['6212'],
      ),
    ).toBe(false)
    expect(voucherRefundsPurchase(refundLines(2234), [])).toBe(false)
  })
})

describe('voucherRefundShare', () => {
  const line = (account_number: string, debit_amount: number, credit_amount: number) => ({ account_number, debit_amount, credit_amount })

  it('is the whole debit for a plain refund, also with reverse charge, rounding and exchange difference', () => {
    expect(voucherRefundShare([line('1930', 125, 0), line('6212', 0, 100), line('2641', 0, 25)], ['6212'])).toBe(1)
    expect(voucherRefundShare([line('1930', 100, 0), line('4535', 0, 100), line('2614', 25, 0), line('2645', 0, 25)], ['4535'])).toBe(1)
    expect(voucherRefundShare([line('1930', 110, 0), line('6212', 0, 99.6), line('3740', 0, 0.4), line('3960', 0, 10)], ['6212'])).toBe(1)
  })

  it('is only the taken-back part of a verifikat mixed with sales receipts', () => {
    const mixed = [line('1930', 1000, 0), line('6212', 0, 100), line('2641', 0, 25), line('3001', 0, 700), line('2611', 0, 175)]
    expect(voucherRefundShare(mixed, ['6212'])).toBe(0.125)
    expect(voucherRefundShare(mixed, ['5010'])).toBe(0)
  })
})

describe('validateVoucherForSupplierInvoiceLink: bank_debit side', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockResolveSide.mockResolvedValue(BANK_DEBIT)
  })

  async function validate(queue: Array<{ data?: unknown; error?: unknown }>, invoice = creditNote(), amount?: number) {
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    enqueueMany(queue)
    return validateVoucherForSupplierInvoiceLink(supabase as never, 'company-1', invoice as never, 'je-1', amount)
  }

  it('accepts the refund verifikat and answers with the invoice\'s sign, as the RPC writes it', async () => {
    const result = await validate([
      { data: voucher() },
      { data: refundLines(2234) },
      { data: items }, // the credit note's cost accounts
      { data: [] }, // payment rows on the voucher (capacity)
      { data: [] }, // already linked to this invoice?
    ])
    expect(result).toMatchObject({
      ok: true,
      settlementSide: 'bank_debit',
      paymentAmount: -2234,
      remainingAfter: 0,
      isFullyPaid: true,
      voucherRemainingAfter: 0,
    })
  })

  it('settles part of the remainder and keeps the rest below zero', async () => {
    const result = await validate([
      { data: voucher() },
      { data: refundLines(1000) },
      { data: items },
      { data: [] },
      { data: [] },
    ])
    expect(result).toMatchObject({ ok: true, paymentAmount: -1000, remainingAfter: -1234, isFullyPaid: false })
  })

  it('refuses money in that takes no purchase back, with its own code', async () => {
    const result = await validate([
      { data: voucher() },
      {
        data: [
          { account_number: '1930', debit_amount: 2234, credit_amount: 0, currency: 'SEK' },
          { account_number: '2018', debit_amount: 0, credit_amount: 2234, currency: 'SEK' },
        ],
      },
      { data: items },
    ])
    expect(result).toMatchObject({
      ok: false,
      code: 'LINK_SI_VOUCHER_NO_BANK_DEBIT',
      details: { reason: 'no_refund_of_the_purchase' },
    })
  })

  it('refuses a refund a posted payable cut-off covers, as the RPC does, before any approval is staged', async () => {
    mockCutoffEnd.mockResolvedValueOnce('2026-12-31')
    const result = await validate([{ data: voucher() }])
    expect(result).toMatchObject({
      ok: false,
      code: 'LINK_SI_VOUCHER_CUTOFF_ALREADY_POSTED',
      details: { voucher_date: '2026-11-30' },
    })
    // A cut-off that ended before the refund does not cover it.
    mockCutoffEnd.mockResolvedValueOnce('2025-12-31')
    expect(await validate([
      { data: voucher() },
      { data: refundLines(2234) },
      { data: items },
      { data: [] },
      { data: [] },
    ])).toMatchObject({ ok: true })
  })

  it('fails closed when the credit note\'s rows cannot be read', async () => {
    const result = await validate([
      { data: voucher() },
      { data: refundLines(2234) },
      { data: null, error: { message: 'down' } },
    ])
    expect(result).toMatchObject({ ok: false, code: 'LINK_SI_VOUCHER_DB_ERROR' })
  })
})
