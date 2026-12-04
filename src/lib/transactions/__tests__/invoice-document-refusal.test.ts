import { describe, expect, it } from 'vitest'
import { creditedInFull, invoiceDocumentRefusal } from '../invoice-document-refusal'

describe('invoiceDocumentRefusal', () => {
  it('lets a faktura with no credit note through', () => {
    expect(invoiceDocumentRefusal({ document_type: 'invoice', credited_invoice_id: null, credit_notes: [] })).toBeNull()
    expect(invoiceDocumentRefusal({})).toBeNull()
  })

  it('refuses a proforma, a quote and a delivery note: none carries a receivable', () => {
    for (const documentType of ['proforma', 'quote', 'delivery_note']) {
      expect(invoiceDocumentRefusal({ document_type: documentType })).toEqual({
        code: 'MATCH_INVOICE_NOT_INVOICE_TYPE',
        details: { documentType },
      })
    }
  })

  it('refuses a credit note', () => {
    expect(invoiceDocumentRefusal({ credited_invoice_id: 'inv-1' })).toEqual({ code: 'MATCH_INVOICE_CREDIT_NOTE' })
  })

  it('refuses an original with an active credit note, a draft included', () => {
    expect(invoiceDocumentRefusal({ credit_notes: [{ status: 'draft', creation_complete: true }] })).toEqual({
      code: 'MATCH_INVOICE_CREDIT_NOTE',
      details: { reason: 'active_credit_note' },
    })
  })
})

describe('creditedInFull', () => {
  it('does not count a cancelled or half-created credit note', () => {
    expect(creditedInFull({ total: 1000, credit_notes: [{ status: 'cancelled', creation_complete: true, total: -1000 }] })).toBe(false)
    expect(creditedInFull({ total: 1000, credit_notes: [{ status: 'draft', creation_complete: false, total: -1000 }] })).toBe(false)
    expect(creditedInFull({ total: 1000, credit_notes: null })).toBe(false)
  })

  it('leaves an invoice a partial credit took part of open for payment', () => {
    const partly = { document_type: 'invoice', total: 1250, credit_notes: [{ status: 'sent', creation_complete: true, total: -500 }] }
    expect(creditedInFull(partly)).toBe(false)
    expect(invoiceDocumentRefusal(partly)).toBeNull()
  })

  it('refuses an invoice two partial credits cover in full', () => {
    const covered = {
      total: 1250,
      credit_notes: [
        { status: 'sent', creation_complete: true, total: -500 },
        { status: 'sent', creation_complete: true, total: '-750' },
      ],
    }
    expect(invoiceDocumentRefusal(covered)).toEqual({ code: 'MATCH_INVOICE_CREDIT_NOTE', details: { reason: 'active_credit_note' } })
  })

  it('reads a credit note whose total was not read as a full one', () => {
    expect(creditedInFull({ total: 1250, credit_notes: [{ status: 'sent', creation_complete: true }] })).toBe(true)
  })
})

describe('invoiceDocumentRefusal: a credit note imported without a link', () => {
  it('refuses it by the one identity', () => {
    expect(invoiceDocumentRefusal({ document_type: 'invoice', credited_invoice_id: null, total: -500 })).toEqual({
      code: 'MATCH_INVOICE_CREDIT_NOTE',
    })
  })
})
