/**
 * The pre-stage link validator on a SEK kontantmetod invoice read on the 19xx
 * side whose verifikat received a few öre less than the invoice and wrote the
 * gap off itself (3740 or a write-off account): the link settles the invoice
 * in full, as link_invoice_to_voucher settles it (migration 20261130035000,
 * pinned against real Postgres in
 * tests/pg/link-invoice-voucher-written-off-remainder.pg.test.ts). A gap of
 * one krona or more, or a verifikat that does not book the gap, links as a
 * part payment as before. All amounts are synthetic.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { validateVoucherForInvoiceLink } from '../voucher-matching'
import { makeInvoice, createQueuedMockSupabase } from '@/tests/helpers'

// The refund of a kreditfaktura's own credit is read in its own module, tested
// in credit-note-voucher-use.test.ts; no voucher here is a credit note's.
vi.mock('@/lib/invoices/credit-note-voucher-use', () => ({ creditNoteVoucherUses: vi.fn(async () => new Map()) }))

const BANK_DEBIT_ROW = { settlement_side: 'bank_debit', account_prefix: '19', entry_side: 'debit' }

const voucher = {
  id: 'je-1',
  voucher_series: 'A',
  voucher_number: 7,
  entry_date: '2026-03-20',
  description: 'Försäljning',
  status: 'posted',
  source_type: 'import',
  fiscal_period_id: 'fp-1',
  company_id: 'company-1',
}

type Line = [account: string, debit: number, credit: number]
const rows = (lines: Line[]) =>
  lines.map(([account_number, debit_amount, credit_amount]) => ({
    account_number,
    debit_amount,
    credit_amount,
    currency: 'SEK',
    amount_in_currency: null,
  }))

/** 3 999 received as 3 998,94 with the 0,06 gap booked on `writeOffAccount`. */
const shortBy6 = (writeOffAccount = '3740'): Line[] => [
  ['1930', 3998.94, 0],
  [writeOffAccount, 0.06, 0],
  ['3001', 0, 3199.2],
  ['2611', 0, 799.8],
]

/** An unbooked kontantmetod invoice (no journal_entry_id) with `remaining` open. */
const invoice = (remaining: number, currency = 'SEK') =>
  makeInvoice({
    id: 'inv-1',
    total: remaining,
    paid_amount: 0,
    remaining_amount: remaining,
    currency,
    journal_entry_id: null,
  } as never)

async function validate(
  inv: ReturnType<typeof makeInvoice>,
  lines: Line[],
  opts: { otherRows?: unknown[]; amount?: number | null } = {},
) {
  const { supabase, enqueueMany } = createQueuedMockSupabase()
  enqueueMany([
    { data: BANK_DEBIT_ROW }, // invoice_settlement_side
    { data: voucher },
    { data: rows(lines) },
    { data: opts.otherRows ?? [] }, // capacity: payment rows on the verifikat
    { data: [] }, // already linked to this invoice: no
  ])
  return validateVoucherForInvoiceLink(supabase as never, 'company-1', inv as never, 'je-1', opts.amount)
}

describe('validateVoucherForInvoiceLink: a remainder under one krona the verifikat wrote off itself', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('settles 3 999 in full on a verifikat of 3 998,94 that booked 0,06 on 3740', async () => {
    const result = await validate(invoice(3999), shortBy6())
    expect(result).toMatchObject({
      ok: true,
      paymentAmount: 3999,
      remainingAfter: 0,
      isFullyPaid: true,
      voucherRemainingAfter: 0,
    })
  })

  it('settles in full on a write-off account too, and with a share of the remainder or of the money', async () => {
    expect(await validate(invoice(3999), shortBy6('6352'))).toMatchObject({ ok: true, paymentAmount: 3999, isFullyPaid: true })
    expect(await validate(invoice(3999), shortBy6(), { amount: 3999 })).toMatchObject({ ok: true, paymentAmount: 3999, isFullyPaid: true })
    expect(await validate(invoice(3999), shortBy6(), { amount: 3998.94 })).toMatchObject({ ok: true, paymentAmount: 3999, isFullyPaid: true })
  })

  it('a gap of one krona or more is a part payment, as before', async () => {
    const krona: Line[] = [['1930', 3998, 0], ['3740', 1, 0], ['3001', 0, 3199.2], ['2611', 0, 799.8]]
    expect(await validate(invoice(3999), krona)).toMatchObject({
      ok: true,
      paymentAmount: 3998,
      remainingAfter: 1,
      isFullyPaid: false,
    })
  })

  it('a verifikat that does not book the gap itself is a part payment, as before', async () => {
    const plain: Line[] = [['1930', 3998.94, 0], ['3001', 0, 3199.15], ['2611', 0, 799.79]]
    expect(await validate(invoice(3999), plain)).toMatchObject({
      ok: true,
      paymentAmount: 3998.94,
      remainingAfter: 0.06,
      isFullyPaid: false,
    })
  })

  it('a verifikat that already pays another invoice is judged as before', async () => {
    const result = await validate(invoice(3999), shortBy6(), {
      otherRows: [{ invoice_id: 'inv-other', amount: 100, currency: 'SEK' }],
    })
    expect(result).toMatchObject({ ok: true, paymentAmount: 3898.94, isFullyPaid: false })
  })

  it('a smaller share is a part payment, as before', async () => {
    expect(await validate(invoice(3999), shortBy6(), { amount: 2000 })).toMatchObject({
      ok: true,
      paymentAmount: 2000,
      remainingAfter: 1999,
      isFullyPaid: false,
      voucherRemainingAfter: 1998.94,
    })
  })
})
