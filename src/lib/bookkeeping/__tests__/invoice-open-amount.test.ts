import { describe, expect, it } from 'vitest'
import {
  creditNotePaidBack,
  creditsCoverInvoice,
  invoiceOpenAmount,
  isActiveCreditNote,
  issuedCreditedShare,
  issuedCreditsCoverInvoice,
  settledByCredits,
} from '../invoice-open-amount'
import { planInvoicePayment } from '@/lib/invoices/apply-invoice-payment'

const sent = (total: number) => ({ status: 'sent', creation_complete: true, total })

describe('invoiceOpenAmount', () => {
  it('is total less paid less the active credit notes: a credit note is not a payment', () => {
    expect(invoiceOpenAmount({ total: 1250 }, 0, [sent(-500)])).toBe(750)
    expect(invoiceOpenAmount({ total: 1250 }, 750, [sent(-500)])).toBe(0)
    // Paid in full before the credit: the credit is the customer's to get back.
    expect(invoiceOpenAmount({ total: 1250 }, 1250, [sent(-500)])).toBe(-500)
  })

  it('leaves a cancelled or half-created credit note out', () => {
    const notes = [{ ...sent(-500), status: 'cancelled' }, { ...sent(-300), creation_complete: false }]
    expect(invoiceOpenAmount({ total: 1250 }, 0, notes)).toBe(1250)
    expect(isActiveCreditNote(notes[0])).toBe(false)
    expect(isActiveCreditNote(notes[1])).toBe(false)
  })

  it('reads a ROT/RUT credit note for the customer\'s share, as the original\'s', () => {
    // 25 000 with 7 500 deduction, credited in full: nothing open either side.
    const credit = { ...sent(-25000), deduction_total: 7500 }
    expect(issuedCreditedShare([credit])).toBe(17500)
    expect(invoiceOpenAmount({ total: 25000, deduction_total: 7500 }, 0, [credit])).toBe(0)
  })

  it('gives the payment door the open amount after a partial credit and a payment', () => {
    // 1 250 invoiced, 400 credited, 500 paid: 350 left, and paying it settles the invoice.
    const remaining = Math.max(0, invoiceOpenAmount({ total: 1250 }, 500, [sent(-400)]))
    expect(remaining).toBe(350)
    const plan = planInvoicePayment({ total: 1250, paid_amount: 500, remaining_amount: remaining }, 350)
    expect(plan).toMatchObject({ ok: true, plan: { newPaidAmount: 850, newRemaining: 0, newStatus: 'paid' } })
    // More than the open amount is an overpayment, not the total's remainder.
    expect(planInvoicePayment({ total: 1250, paid_amount: 500, remaining_amount: remaining }, 750)).toMatchObject({
      ok: false,
      code: 'MATCH_AMOUNT_EXCEEDS_REMAINING',
    })
  })
})

describe('a credit paid back to the customer lowers nothing any more', () => {
  // The refund door (lib/invoices/refund-credit-note.ts) moves the credit
  // note's paid_amount, negative like its total.
  const refunded = (total: number, paidBack: number) => ({ ...sent(total), paid_amount: -paidBack })

  it('paid back in full: once the payment is undone the invoice owes all of it again', () => {
    // 12 500 paid, 2 500 credited and paid back, the payment undone: 1510 holds 12 500.
    expect(invoiceOpenAmount({ total: 12500 }, 0, [refunded(-2500, 2500)])).toBe(12500)
    // Not paid back: the credit note still takes its 2 500 off.
    expect(invoiceOpenAmount({ total: 12500 }, 0, [sent(-2500)])).toBe(10000)
  })

  it('paid back in part: what the customer still has of the credit is taken off', () => {
    expect(invoiceOpenAmount({ total: 12500 }, 0, [refunded(-2500, 1000)])).toBe(11000)
  })

  it('while the payment stands nothing is open either way', () => {
    expect(Math.max(0, invoiceOpenAmount({ total: 12500 }, 12500, [refunded(-2500, 2500)]))).toBe(0)
    expect(Math.max(0, invoiceOpenAmount({ total: 12500 }, 12500, [sent(-2500)]))).toBe(0)
  })

  it('never takes back more than the credit note credited, and a read without paid_amount pays back nothing', () => {
    expect(invoiceOpenAmount({ total: 12500 }, 0, [refunded(-2500, 4000)])).toBe(12500)
    expect(invoiceOpenAmount({ total: 12500 }, 0, [{ ...sent(-2500), paid_amount: null }])).toBe(10000)
    expect(creditNotePaidBack({ paid_amount: -2500 })).toBe(2500)
  })

  it('a paid-back credit still credited the invoice: coverage and the credited amount read the credit notes as before', () => {
    expect(issuedCreditedShare([refunded(-2500, 2500)])).toBe(2500)
    expect(issuedCreditsCoverInvoice({ total: 2500 }, [refunded(-2500, 2500)])).toBe(true)
  })

  it('settledByCredits reads the same: the open amount written after the payment was undone is settled', () => {
    const original = { status: 'sent', total: 12500, paid_amount: 0 }
    expect(settledByCredits({ ...original, remaining_amount: 12500, credit_notes: [refunded(-2500, 2500)] })).toBe(true)
    expect(settledByCredits({ ...original, remaining_amount: 10000, credit_notes: [refunded(-2500, 2500)] })).toBe(false)
  })
})

describe('only issued credit notes lower what is open', () => {
  it('a draft lowers nothing: a payment storno beside a full credit draft reopens the whole invoice', () => {
    const draft = { status: 'draft', creation_complete: true, total: -12500 }
    expect(invoiceOpenAmount({ total: 12500 }, 0, [draft])).toBe(12500)
    // A leftover partial draft beside an issued partial credit counts once.
    expect(invoiceOpenAmount({ total: 12500 }, 0, [{ ...draft, total: -2500 }, sent(-2500)])).toBe(10000)
  })

  it('one imported at rest in credited was netted by its source system: it lowers nothing again', () => {
    expect(invoiceOpenAmount({ total: 9694 }, 4847, [{ status: 'credited', creation_complete: true, total: -4847 }])).toBe(4847)
  })

  it('the payment doors still refuse what a full draft covers; the flip waits for issued credit notes', () => {
    const draft = { status: 'draft', creation_complete: true, total: -12500 }
    expect(creditsCoverInvoice({ total: 12500 }, [draft])).toBe(true)
    expect(issuedCreditsCoverInvoice({ total: 12500 }, [draft])).toBe(false)
    expect(issuedCreditsCoverInvoice({ total: 12500 }, [sent(-10000), sent(-2500)])).toBe(true)
  })
})

describe('settledByCredits', () => {
  const original = { status: 'sent', total: 12500, paid_amount: 0 }

  it('is true once the original shows its credit notes: credited, or its open amount written', () => {
    expect(settledByCredits({ ...original, status: 'credited' })).toBe(true)
    expect(settledByCredits({ ...original, remaining_amount: 10000, credit_notes: [sent(-2500)] })).toBe(true)
    // Paid for the rest: nothing open, nothing owed back below zero.
    expect(settledByCredits({ ...original, status: 'paid', paid_amount: 12500, remaining_amount: 0, credit_notes: [sent(-2500)] })).toBe(true)
  })

  it('is false when the credit stopped before the original showed it, or the credit notes were not read', () => {
    expect(settledByCredits({ ...original, remaining_amount: 12500, credit_notes: [sent(-2500)] })).toBe(false)
    expect(settledByCredits({ ...original, remaining_amount: 0, credit_notes: [sent(-12500)] })).toBe(false)
    expect(settledByCredits({ ...original, remaining_amount: 10000 })).toBe(false)
  })
})

describe('creditsCoverInvoice', () => {
  it('answers whether the active credit notes reach the total', () => {
    expect(creditsCoverInvoice({ total: 1250 }, [])).toBe(false)
    expect(creditsCoverInvoice({ total: 1250 }, [sent(-500)])).toBe(false)
    expect(creditsCoverInvoice({ total: 1250 }, [sent(-500), sent(-750)])).toBe(true)
    expect(creditsCoverInvoice({ total: '124.99' }, [sent(-41.66), sent(-41.66), sent(-41.67)])).toBe(true)
    expect(creditsCoverInvoice({ total: 1250 }, [sent(-500), { ...sent(-750), status: 'cancelled' }])).toBe(false)
  })

  it('fails closed on a credit note or an invoice whose total was not read', () => {
    expect(creditsCoverInvoice({ total: 1250 }, [{ status: 'draft', creation_complete: true }])).toBe(true)
    expect(creditsCoverInvoice({}, [sent(-1)])).toBe(true)
  })
})
