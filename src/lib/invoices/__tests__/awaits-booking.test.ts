import { describe, expect, it } from 'vitest'
import { INVOICE_BOOKABLE_STATUSES, invoiceAwaitsBooking, type AwaitsBookingInput } from '../awaits-booking'
import { INVOICE_BOOKABLE_STATUSES as REEXPORTED } from '../book-invoice-deferred'

const invoice = (overrides: Partial<AwaitsBookingInput> = {}): AwaitsBookingInput => ({
  status: 'sent',
  credited_invoice_id: null,
  document_type: 'invoice',
  journal_entry_id: null,
  total: 1250,
  ...overrides,
})

describe('invoiceAwaitsBooking', () => {
  it('is a sent faktura without a verifikat, past its due date or not', () => {
    expect(invoiceAwaitsBooking(invoice())).toBe(true)
    expect(invoiceAwaitsBooking(invoice({ status: 'overdue' }))).toBe(true)
    // Older rows can lack the document type: a faktura.
    expect(invoiceAwaitsBooking(invoice({ document_type: null }))).toBe(true)
  })

  it('is never an invoice with a verifikat', () => {
    expect(invoiceAwaitsBooking(invoice({ journal_entry_id: 'je-1' }))).toBe(false)
  })

  it.each(['draft', 'paid', 'partially_paid', 'credited', 'cancelled', 'written_off'] as const)(
    'is never one the Bokför step refuses: %s',
    (status) => {
      expect(invoiceAwaitsBooking(invoice({ status }))).toBe(false)
    },
  )

  it('leaves out credit notes and documents that are not fakturor', () => {
    expect(invoiceAwaitsBooking(invoice({ credited_invoice_id: 'orig' }))).toBe(false)
    expect(invoiceAwaitsBooking(invoice({ total: -1250 }))).toBe(false)
    for (const document_type of ['proforma', 'delivery_note', 'quote']) {
      expect(invoiceAwaitsBooking(invoice({ document_type }))).toBe(false)
    }
  })

  it('reads the statuses the booking step itself accepts', () => {
    expect(REEXPORTED).toBe(INVOICE_BOOKABLE_STATUSES)
  })
})
