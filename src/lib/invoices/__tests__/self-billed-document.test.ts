import { describe, expect, it } from 'vitest'
import { SELF_BILLED_DOCUMENT_RULE, selfBilledDocumentVoucherId, selfBilledRegistrationVoucherId } from '../self-billed-document'

const REGISTRATION = '55555555-5555-4555-8555-555555555555'
const standing = { is_self_billed: true, document_type: 'invoice', status: 'sent', journal_entry_id: REGISTRATION }
const noCredit = { creditNoteStands: false }

describe('selfBilledDocumentVoucherId', () => {
  it.each(['sent', 'overdue', 'partially_paid', 'paid', 'written_off'])(
    "names the verifikat a självfaktura's registration posted while it stands (%s)",
    (status) => {
      expect(selfBilledDocumentVoucherId({ ...standing, status }, noCredit)).toBe(REGISTRATION)
    },
  )

  it.each([false, null, undefined])('names none for an invoice that is not a självfaktura (is_self_billed %s)', (flag) => {
    expect(selfBilledDocumentVoucherId({ ...standing, is_self_billed: flag }, noCredit)).toBeNull()
  })

  it('names none under kontantmetoden, where the registration posts nothing until the payment', () => {
    expect(selfBilledDocumentVoucherId({ ...standing, journal_entry_id: null }, noCredit)).toBeNull()
    expect(selfBilledDocumentVoucherId({ ...standing, journal_entry_id: undefined }, noCredit)).toBeNull()
  })

  it("names none for a credited registration: a file uploaded on it may be the customer's credit, whose verifikat is the credit note's", () => {
    expect(selfBilledDocumentVoucherId({ ...standing, status: 'credited' }, noCredit)).toBeNull()
  })

  it("names none while a credit note stands against it: a partial credit leaves the status as it was, and the file may be the customer's credit", () => {
    expect(selfBilledDocumentVoucherId(standing, { creditNoteStands: true })).toBeNull()
    expect(selfBilledDocumentVoucherId({ ...standing, status: 'paid' }, { creditNoteStands: true })).toBeNull()
  })

  it('names none for a cancelled row or another document type', () => {
    expect(selfBilledDocumentVoucherId({ ...standing, status: 'cancelled' }, noCredit)).toBeNull()
    expect(selfBilledDocumentVoucherId({ ...standing, document_type: 'proforma' }, noCredit)).toBeNull()
    expect(selfBilledDocumentVoucherId({ ...standing, document_type: 'quote' }, noCredit)).toBeNull()
  })

  it('reads a row without document_type as an invoice', () => {
    expect(selfBilledDocumentVoucherId({ ...standing, document_type: null }, noCredit)).toBe(REGISTRATION)
  })

  it('names the rule the link evidence carries', () => {
    expect(SELF_BILLED_DOCUMENT_RULE).toBe('self_billed_own_document')
  })
})

describe('selfBilledRegistrationVoucherId', () => {
  it.each(['sent', 'paid', 'credited'])('names the verifikat the registration posted, credited or not (%s)', (status) => {
    expect(selfBilledRegistrationVoucherId({ ...standing, status })).toBe(REGISTRATION)
  })

  it('names none for an ordinary invoice, another document type, or before anything is posted', () => {
    expect(selfBilledRegistrationVoucherId({ ...standing, is_self_billed: false })).toBeNull()
    expect(selfBilledRegistrationVoucherId({ ...standing, document_type: 'quote' })).toBeNull()
    expect(selfBilledRegistrationVoucherId({ ...standing, journal_entry_id: null })).toBeNull()
  })
})
