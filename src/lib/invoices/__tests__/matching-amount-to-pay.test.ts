/**
 * An invoice with öresavrundning asks for whole kronor (1 480,72 reads "Att
 * betala 1 481") and is paid with exactly that. Every matcher held the bank
 * amount against the invoice's exact öre, so the payment it asked for was
 * never the amount it expected. All figures are made up.
 */
import { describe, expect, it } from 'vitest'
import { makeCustomer, makeInvoice, makeTransaction } from '@/tests/helpers'
import type { BankTransactionPartInput } from '@/types'
import { CONFIDENCE, matchInvoiceCandidates, offeredInvoiceMatch, type MatchableInvoice } from '../invoice-matching'
import { suggestPartInvoices } from '../part-invoice-suggestions'
import { exactReferenceSplitAllocations } from '../customer-payment-auto-book'
import { amountHeldAgainst, openAmountAsked, openAmountOnPaper } from '../amount-due'

const customer = makeCustomer({ id: 'cust-1', name: 'Kund AB', org_number: '5560160680' })

function invoice(overrides: Partial<MatchableInvoice> = {}): MatchableInvoice {
  const total = overrides.total ?? 1480.72
  return {
    ...makeInvoice({
      id: 'inv-1',
      invoice_number: '1001',
      status: 'sent',
      currency: 'SEK',
      total,
      remaining_amount: total,
      paid_amount: 0,
      ore_rounding: true,
    } as never),
    customer,
    ...overrides,
  } as MatchableInvoice
}

const row = (amount: number, description = 'Bankgiro inbetalning') =>
  makeTransaction({ id: 'tx-1', amount, currency: 'SEK', description, merchant_name: null, reference: null } as never)

function part(overrides: Partial<BankTransactionPartInput>): BankTransactionPartInput {
  return {
    amount: 0,
    currency: 'SEK',
    counterparty_name: null,
    counterparty_org_number: null,
    counterparty_account: null,
    reference: null,
    invoice_numbers: [],
    message: null,
    provider_part_id: null,
    ...overrides,
  }
}

describe('what is left by the papers the customer holds', () => {
  const credited = (total: number, remaining_amount: number, more: Partial<MatchableInvoice> = {}) =>
    invoice({ total, remaining_amount, ...more })

  it('is the whole kronor of the invoice less the kreditfaktura of some rows', () => {
    // 2 006 - 373,13 and 2 005 - 373,13. What is asked for is the open amount to the öre.
    expect(openAmountOnPaper(credited(2005.51, 1632.38))).toBe(1632.87)
    expect(openAmountAsked(credited(2005.51, 1632.38))).toBe(1632.38)
    expect(openAmountOnPaper(credited(2005.28, 1632.15))).toBe(1631.87)
  })

  it('takes off what is paid too', () => {
    // 1 000 - 299,93 - 200.
    const partPaid = credited(999.75, 499.82, { status: 'partially_paid', paid_amount: 200 })
    expect(openAmountOnPaper(partPaid)).toBe(500.07)
    // The 0,25 came in with the 200 already.
    expect(openAmountOnPaper({ ...partPaid, payment_ore: 0.25 })).toBe(499.82)
  })

  it('is what the invoice asks for when nothing is credited, and the open amount without öresavrundning', () => {
    expect(openAmountOnPaper(invoice())).toBe(1481)
    expect(openAmountOnPaper(invoice({ status: 'partially_paid', paid_amount: 1000, remaining_amount: 480.72 }))).toBe(481)
    expect(openAmountOnPaper(credited(2005.51, 1632.38, { ore_rounding: false }))).toBe(1632.38)
    expect(openAmountOnPaper(credited(2005.51, 1632.38, { currency: 'EUR' }))).toBe(1632.38)
    expect(openAmountOnPaper(credited(2000, 1626.87))).toBe(1626.87)
  })
})

describe('what a bank amount is held against', () => {
  it('is what the invoice asks for when the row is exactly that, else its open amount', () => {
    expect(openAmountAsked(invoice())).toBe(1481)
    expect(amountHeldAgainst(invoice(), 1481)).toBe(1481)
    expect(amountHeldAgainst(invoice(), 1480.72)).toBe(1480.72)
    expect(amountHeldAgainst(invoice(), 2000)).toBe(1480.72)
  })

  it('is the open amount without öresavrundning, in another currency, and once credited in part', () => {
    expect(amountHeldAgainst(invoice({ ore_rounding: false }), 1481)).toBe(1480.72)
    expect(amountHeldAgainst(invoice({ currency: 'EUR' }), 1481)).toBe(1480.72)
    expect(amountHeldAgainst(invoice({ remaining_amount: 480.72 }), 481)).toBe(480.72)
  })

  it('once partly paid, is what is left of the amount it asked for, or its open amount', () => {
    const partlyPaid = invoice({ status: 'partially_paid', paid_amount: 1000, remaining_amount: 480.72 })
    expect(openAmountAsked(partlyPaid)).toBe(481)
    expect(amountHeldAgainst(partlyPaid, 481)).toBe(481)
    expect(amountHeldAgainst(partlyPaid, 480.72)).toBe(480.72)
    expect(offeredInvoiceMatch(row(481), { invoices: [partlyPaid] })).toMatchObject({ confidence: CONFIDENCE.EXACT_AMOUNT_ONLY })
  })

  it('takes the ROT/RUT deduction off, and follows an open amount that differs by more than öre', () => {
    expect(openAmountAsked(invoice({ deduction_total: 500, remaining_amount: 980.72 }))).toBe(981)
    // A refused part of the deduction is owed by the customer again.
    expect(openAmountAsked(invoice({ deduction_total: 500, deduction_reclaimed_total: 200, remaining_amount: 1180.72 }))).toBe(1180.72)
  })
})

describe('one bank row', () => {
  it('paying what the invoice asks for is an exact amount, rounded up or down', () => {
    const up = offeredInvoiceMatch(row(1481), { invoices: [invoice()] })
    expect(up).toMatchObject({ confidence: CONFIDENCE.EXACT_AMOUNT_ONLY, matchReason: 'Exakt belopp (1481 SEK)' })
    const down = offeredInvoiceMatch(row(930, 'Kund AB'), { invoices: [invoice({ total: 930.4, remaining_amount: 930.4 })] })
    expect(down).toMatchObject({ confidence: CONFIDENCE.EXACT_AMOUNT_CUSTOMER })
  })

  it('paying the exact öre is still an exact amount', () => {
    expect(offeredInvoiceMatch(row(1480.72), { invoices: [invoice()] })).toMatchObject({ confidence: CONFIDENCE.EXACT_AMOUNT_ONLY })
  })

  it('stays a near amount without öresavrundning', () => {
    const { matches } = matchInvoiceCandidates(row(1481), { invoices: [invoice({ ore_rounding: false })] })
    expect(matches[0]?.confidence).toBe(CONFIDENCE.FUZZY_AMOUNT_ONLY)
  })

  it('that two invoices ask for alike is a tie, whichever holds the öre', () => {
    const whole = invoice({ id: 'inv-2', invoice_number: '1002', total: 1481, remaining_amount: 1481 })
    expect(offeredInvoiceMatch(row(1481), { invoices: [invoice(), whole] })).toBe('tie')
  })
})

describe('a Bankgirot deposit split per payer', () => {
  const second = invoice({ id: 'inv-2', invoice_number: '1002', total: 930.5, remaining_amount: 930.5 })
  const suggest = (parts: BankTransactionPartInput[]) =>
    suggestPartInvoices({
      parentAmount: parts.reduce((sum, p) => sum + p.amount, 0),
      parts,
      customerInvoices: [invoice(), second],
      supplierInvoices: [],
    })

  it('finds the invoice of each part that pays what it asks for', () => {
    const suggestions = suggest([
      part({ amount: 1481, reference: '10017' }),
      part({ amount: 931, invoice_numbers: ['1002'] }),
    ])
    expect(suggestions).toMatchObject([
      { suggested_invoice_id: 'inv-1', suggestion_reason: 'ocr_exact' },
      { suggested_invoice_id: 'inv-2', suggestion_reason: 'invoice_number' },
    ])
    expect(suggest([part({ amount: 931, counterparty_org_number: '5560160680' })])[0]).toMatchObject({
      suggested_invoice_id: 'inv-2',
      suggestion_reason: 'amount_only',
    })
  })

  it('never takes a part a krona above what the invoice asks for', () => {
    expect(suggest([part({ amount: 1482, reference: '10017' })])[0]!.suggested_invoice_id).toBeNull()
  })

  it('books by its OCR numbers at what the invoices ask for, and never above', () => {
    const parts = [part({ amount: 1481, reference: '1001' }), part({ amount: 931, reference: '1002' })]
    expect(exactReferenceSplitAllocations(parts, suggest(parts), [invoice(), second])).toEqual([
      { invoice_id: 'inv-1', amount: 1481 },
      { invoice_id: 'inv-2', amount: 931 },
    ])
    const above = [part({ amount: 1481.4, reference: '1001' }), part({ amount: 931, reference: '1002' })]
    const suggestions = suggest(parts)
    expect(exactReferenceSplitAllocations(above, suggestions, [invoice(), second])).toBeNull()
  })
})
