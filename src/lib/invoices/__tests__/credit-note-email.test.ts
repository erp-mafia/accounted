/**
 * Which kreditfaktura an agent's send emails: one issued, linked and
 * finished. The rest keep the refusals every send door gives a credit note.
 */
import { describe, expect, it } from 'vitest'
import { creditNoteEmailRefusal } from '../credit-note-email'

const ISSUED = { status: 'sent' as const, credited_invoice_id: 'original-1', journal_entry_id: 'je-credit' }
const CREDITED = { status: 'credited', journal_entry_id: 'je-original', paid_at: null, paid_amount: 0 }

describe('creditNoteEmailRefusal', () => {
  it('emails an issued credit note whose original is credited and whose verifikat is linked', () => {
    expect(creditNoteEmailRefusal(ISSUED, CREDITED, 'accrual')).toBeNull()
  })

  it('kontantmetoden, unpaid original never booked: finished without a verifikat of its own', () => {
    const unbooked = { status: 'credited', journal_entry_id: null, paid_at: null, paid_amount: 0 }
    expect(creditNoteEmailRefusal({ ...ISSUED, journal_entry_id: null }, unbooked, 'cash')).toBeNull()
  })

  it('refuses an unfinished issue: the original not credited, or the verifikat the credit books missing', () => {
    expect(creditNoteEmailRefusal(ISSUED, { ...CREDITED, status: 'sent' }, 'accrual')).toBe('INVOICE_SEND_CREDIT_NOTE_INCOMPLETE')
    expect(creditNoteEmailRefusal({ ...ISSUED, journal_entry_id: null }, CREDITED, 'accrual')).toBe('INVOICE_SEND_CREDIT_NOTE_INCOMPLETE')
    // An unreadable method asks for the verifikat, the stricter answer.
    expect(creditNoteEmailRefusal({ ...ISSUED, journal_entry_id: null }, CREDITED, null)).toBe('INVOICE_SEND_CREDIT_NOTE_INCOMPLETE')
  })

  it('a partial credit is finished once the original shows it: its open amount written, its status still owed', () => {
    const partial = { creation_complete: true, status: 'sent', total: -2500 }
    const original = { status: 'sent', journal_entry_id: 'je-original', paid_at: null, paid_amount: 0, total: 12500 }
    expect(creditNoteEmailRefusal(ISSUED, { ...original, remaining_amount: 10000, credit_notes: [partial] }, 'accrual')).toBeNull()
    // Paid in part meanwhile, its open amount still written.
    expect(
      creditNoteEmailRefusal(ISSUED, { ...original, status: 'partially_paid', paid_amount: 4000, remaining_amount: 6000, credit_notes: [partial] }, 'accrual'),
    ).toBeNull()
    // Stopped before the original's open amount was written: repair first.
    expect(creditNoteEmailRefusal(ISSUED, { ...original, remaining_amount: 12500, credit_notes: [partial] }, 'accrual')).toBe(
      'INVOICE_SEND_CREDIT_NOTE_INCOMPLETE',
    )
  })

  it('keeps the refusals of every send door for the rest', () => {
    expect(creditNoteEmailRefusal({ ...ISSUED, status: 'draft' }, null, 'accrual')).toBe('INVOICE_SEND_CREDIT_NOTE_DRAFT')
    expect(creditNoteEmailRefusal({ ...ISSUED, status: 'draft', credited_invoice_id: null }, null, 'accrual')).toBe('INVOICE_CREDIT_NOTE_NOT_ISSUABLE')
    expect(creditNoteEmailRefusal({ ...ISSUED, status: 'cancelled' }, CREDITED, 'accrual')).toBe('INVOICE_SEND_CANCELLED')
    expect(creditNoteEmailRefusal({ ...ISSUED, status: 'paid' }, CREDITED, 'accrual')).toBe('INVOICE_SEND_CREDIT_NOTE_ISSUED')
    expect(creditNoteEmailRefusal({ ...ISSUED, credited_invoice_id: null }, null, 'accrual')).toBe('INVOICE_SEND_CREDIT_NOTE_ISSUED')
    expect(creditNoteEmailRefusal(ISSUED, null, 'accrual')).toBe('INVOICE_CREDIT_ORIGINAL_NOT_FOUND')
  })
})
