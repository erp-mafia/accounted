import { describe, expect, it } from 'vitest'
import {
  activeCreditedShare,
  creditsCoverInvoice,
  invoiceOpenAmount,
  isActiveCreditNote,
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
    expect(activeCreditedShare([credit])).toBe(17500)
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
