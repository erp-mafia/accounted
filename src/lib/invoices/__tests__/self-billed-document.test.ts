import { describe, expect, it } from 'vitest'
import { SELF_BILLED_DOCUMENT_RULE, selfBilledDocumentVoucherId } from '../self-billed-document'

const REGISTRATION = '55555555-5555-4555-8555-555555555555'
const standing = { is_self_billed: true, document_type: 'invoice', status: 'sent', journal_entry_id: REGISTRATION }

describe('selfBilledDocumentVoucherId', () => {
  it.each(['sent', 'overdue', 'partially_paid', 'paid', 'written_off'])(
    "names the verifikat a självfaktura's registration posted while it stands (%s)",
    (status) => {
      expect(selfBilledDocumentVoucherId({ ...standing, status })).toBe(REGISTRATION)
    },
  )

  it.each([false, null, undefined])('names none for an invoice that is not a självfaktura (is_self_billed %s)', (flag) => {
    expect(selfBilledDocumentVoucherId({ ...standing, is_self_billed: flag })).toBeNull()
  })

  it('names none under kontantmetoden, where the registration posts nothing until the payment', () => {
    expect(selfBilledDocumentVoucherId({ ...standing, journal_entry_id: null })).toBeNull()
    expect(selfBilledDocumentVoucherId({ ...standing, journal_entry_id: undefined })).toBeNull()
  })

  it("names none for a credited registration: a file uploaded on it may be the customer's credit, whose verifikat is the credit note's", () => {
    expect(selfBilledDocumentVoucherId({ ...standing, status: 'credited' })).toBeNull()
  })

  it('names none for a cancelled row or another document type', () => {
    expect(selfBilledDocumentVoucherId({ ...standing, status: 'cancelled' })).toBeNull()
    expect(selfBilledDocumentVoucherId({ ...standing, document_type: 'proforma' })).toBeNull()
    expect(selfBilledDocumentVoucherId({ ...standing, document_type: 'quote' })).toBeNull()
  })

  it('reads a row without document_type as an invoice', () => {
    expect(selfBilledDocumentVoucherId({ ...standing, document_type: null })).toBe(REGISTRATION)
  })

  it('names the rule the link evidence carries', () => {
    expect(SELF_BILLED_DOCUMENT_RULE).toBe('self_billed_own_document')
  })
})
