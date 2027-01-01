/**
 * What an invoice still asks the customer to pay: the one figure the PDF
 * payment box and every payment QR (Swish, payment link, bank app) share.
 */
import { describe, expect, it } from 'vitest'
import { invoiceAmountDue, isInvoicePayableStatus } from '@/lib/invoices/amount-due'
import { makeInvoice } from '@/tests/helpers'

const company = { ore_rounding: true }

describe('isInvoicePayableStatus', () => {
  it('is true for a real invoice that is a draft, sent, overdue or partly paid', () => {
    for (const status of ['draft', 'sent', 'overdue', 'partially_paid'] as const) {
      expect(isInvoicePayableStatus(makeInvoice({ status })), status).toBe(true)
    }
  })

  it('is false once the invoice is paid, cancelled or credited', () => {
    for (const status of ['paid', 'cancelled', 'credited'] as const) {
      expect(isInvoicePayableStatus(makeInvoice({ status })), status).toBe(false)
    }
  })

  it('is false for a credit note, whatever its status', () => {
    expect(isInvoicePayableStatus(makeInvoice({ status: 'sent', credited_invoice_id: 'inv-orig' }))).toBe(false)
  })

  it('is false for documents that are not payment requests', () => {
    for (const documentType of ['proforma', 'quote', 'delivery_note'] as const) {
      expect(isInvoicePayableStatus(makeInvoice({ status: 'sent', document_type: documentType })), documentType).toBe(false)
    }
  })

  it('treats a missing status or document type as a payable invoice (previews, legacy rows)', () => {
    expect(isInvoicePayableStatus({})).toBe(true)
    expect(isInvoicePayableStatus({ status: null, document_type: null, credited_invoice_id: null })).toBe(true)
  })
})

describe('invoiceAmountDue', () => {
  it('is "Att betala" on an unpaid invoice', () => {
    expect(invoiceAmountDue(makeInvoice({ status: 'sent', total: 12500 }), company)).toBe(12500)
  })

  it('applies öresavrundning, then the ROT/RUT deduction, like the PDF totals block', () => {
    expect(invoiceAmountDue(makeInvoice({ status: 'sent', total: 1250.49 }), company)).toBe(1250)
    expect(invoiceAmountDue(makeInvoice({ status: 'sent', total: 1250.49 }), { ore_rounding: false })).toBe(1250.49)
    expect(
      invoiceAmountDue(makeInvoice({ status: 'sent', total: 1250.49, deduction_total: 625 }), company),
    ).toBe(625)
  })

  it('is the remainder on a partly paid invoice', () => {
    const partly = makeInvoice({ status: 'partially_paid', total: 12500, paid_amount: 5000, remaining_amount: 7500 })
    expect(invoiceAmountDue(partly, company)).toBe(7500)
  })

  it('is what is left of the whole kronor it asked for, once a part is paid', () => {
    // 999,75 asks for 1 000. 500 paid: 499,75 open in the books, 500 left to pay.
    const partly = makeInvoice({ status: 'partially_paid', total: 999.75, paid_amount: 500, remaining_amount: 499.75 })
    expect(invoiceAmountDue(partly, company)).toBe(500)
    expect(invoiceAmountDue(partly, { ore_rounding: false })).toBe(499.75)
    expect(invoiceAmountDue({ ...partly, ore_rounding: false }, company)).toBe(499.75)
  })

  it('is the open amount on a partly credited invoice: autogiro, Stripe, Swish and bank QR ask for what is left', () => {
    // 12 500 sent, 2 500 credited by a partial credit note: 10 000 open, nothing paid.
    const credited = makeInvoice({ status: 'sent', total: 12500, paid_amount: 0, remaining_amount: 10000 })
    expect(invoiceAmountDue(credited, company)).toBe(10000)
    expect(invoiceAmountDue({ ...credited, status: 'overdue' }, company)).toBe(10000)
  })

  it('keeps öresavrundning on an invoice nothing credited: remaining_amount holds the exact total', () => {
    const rounded = makeInvoice({ status: 'sent', total: 1250.49, paid_amount: 0, remaining_amount: 1250.49 })
    expect(invoiceAmountDue(rounded, company)).toBe(1250)
  })

  it('reads a draft from its total: its remaining_amount is not rewritten when it is edited', () => {
    const edited = makeInvoice({ status: 'draft', total: 4312.5, paid_amount: 0, remaining_amount: 1250 })
    expect(invoiceAmountDue(edited, { ore_rounding: false })).toBe(4312.5)
  })

  it('falls back to "Att betala" minus what was paid when the row has no remaining_amount', () => {
    const partly = makeInvoice({
      status: 'partially_paid',
      total: 12500,
      deduction_total: 2500,
      paid_amount: 4000.1,
      remaining_amount: undefined,
    })
    expect(invoiceAmountDue(partly, company)).toBe(5999.9)
  })

  it('is 0 once nothing is asked for: paid, cancelled, credited, credit notes, other documents', () => {
    expect(invoiceAmountDue(makeInvoice({ status: 'paid', paid_amount: 12500, remaining_amount: 0 }), company)).toBe(0)
    expect(invoiceAmountDue(makeInvoice({ status: 'cancelled' }), company)).toBe(0)
    expect(invoiceAmountDue(makeInvoice({ status: 'credited' }), company)).toBe(0)
    expect(invoiceAmountDue(makeInvoice({ status: 'sent', credited_invoice_id: 'inv-orig', total: -12500 }), company)).toBe(0)
    expect(invoiceAmountDue(makeInvoice({ status: 'sent', document_type: 'proforma' }), company)).toBe(0)
    expect(invoiceAmountDue(makeInvoice({ status: 'sent', document_type: 'quote' }), company)).toBe(0)
    expect(invoiceAmountDue(makeInvoice({ status: 'sent', document_type: 'delivery_note' }), company)).toBe(0)
  })

  it('is 0 when a deduction covers the whole invoice, and never negative', () => {
    expect(invoiceAmountDue(makeInvoice({ status: 'sent', total: 1250, deduction_total: 1250 }), company)).toBe(0)
    expect(invoiceAmountDue(makeInvoice({ status: 'sent', total: -100 }), company)).toBe(0)
  })
})

describe('a credit note imported without a link', () => {
  it('asks for no payment, a draft included', () => {
    for (const status of ['draft', 'sent', 'overdue'] as const) {
      const imported = makeInvoice({ status, total: -500, credited_invoice_id: null })
      expect(isInvoicePayableStatus(imported), status).toBe(false)
      expect(invoiceAmountDue(imported, company), status).toBe(0)
    }
  })
})
