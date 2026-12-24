import { isCreditNoteDocument } from '@/lib/bookkeeping/credit-note-state'
import type { Invoice } from '@/types'

// Statuses where the revenue entry can still be created afterwards. Paid and
// partially paid invoices are excluded: a payment that reached one without a
// verifikat booked either the whole sale (kontantmetoden, before a switch of
// method), which this step would double-post, or only the 1510 clearing (a
// deferring company's payment before sale-first.ts), which is corrected by a
// rättelse. Every settlement door now books the sale first, through
// bookInvoice, while the invoice is still in one of these statuses.
export const INVOICE_BOOKABLE_STATUSES = ['sent', 'overdue']

export type AwaitsBookingInput = Pick<Invoice, 'status' | 'credited_invoice_id'> & {
  document_type?: string | null
  journal_entry_id?: string | null
  /** A credit note is a link or a total below zero (isCreditNoteDocument). */
  total?: number | null
}

/**
 * An issued faktura the Bokför step can still book: sent, no payment yet and
 * no verifikat. It says nothing about the company: under kontantmetoden the
 * sale is booked by its payment, and a company that books at issue can hold
 * unlinked invoices whose sale came in with a SIE file, so a surface that
 * calls the invoice "Ej bokförd" also asks how the company books
 * (lib/bookkeeping/booking-mode.ts).
 */
export function invoiceAwaitsBooking(invoice: AwaitsBookingInput): boolean {
  return (
    (invoice.document_type || 'invoice') === 'invoice' &&
    !isCreditNoteDocument(invoice) &&
    !invoice.journal_entry_id &&
    INVOICE_BOOKABLE_STATUSES.includes(invoice.status)
  )
}
