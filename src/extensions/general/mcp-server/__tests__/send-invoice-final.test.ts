/**
 * gnubok_send_invoice tells the agent, before the send, that a sent invoice
 * can no longer be edited (isEditableInvoiceDraft) and how a change is made:
 * otherwise the user learns it only from gnubok_update_invoice's refusal
 * after the invoice has gone out.
 */
import { describe, it, expect } from 'vitest'
import { tools } from '../server'
import { isEditableInvoiceDraft } from '@/lib/invoices/is-editable-draft'
import { creditNoteRefusal } from '@/lib/invoices/credit-invoice'

const sendInvoice = tools.find((t) => t.name === 'gnubok_send_invoice')!

describe('gnubok_send_invoice: a sent invoice is final', () => {
  it('says so before approval and names the correction route', () => {
    expect(sendInvoice.description).toContain('Tell the user before approval that a sent invoice (not a quote) is final')
    expect(sendInvoice.description).toContain('gnubok_credit_invoice and a new invoice')
  })

  it('names a correction tool that exists', () => {
    expect(tools.some((t) => t.name === 'gnubok_credit_invoice')).toBe(true)
  })

  it('leaves quotes out: the credit route refuses a sent quote', () => {
    expect(creditNoteRefusal({ status: 'sent', vat_treatment: 'standard_25', total: 100, document_type: 'quote', invoice_number: 'OF-1' })?.code)
      .toBe('INVOICE_CREDIT_NOT_INVOICE')
    expect(creditNoteRefusal({ status: 'sent', vat_treatment: 'standard_25', total: 100, document_type: 'invoice', invoice_number: 'F-1' })).toBeNull()
  })

  it('matches the rule: a sent invoice is not editable, booked or not', () => {
    expect(isEditableInvoiceDraft({ status: 'sent', journal_entry_id: null })).toBe(false)
    expect(isEditableInvoiceDraft({ status: 'sent', journal_entry_id: 'je-1' })).toBe(false)
    expect(isEditableInvoiceDraft({ status: 'draft', journal_entry_id: null })).toBe(true)
  })
})
