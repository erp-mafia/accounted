import type { Invoice } from '@/types'

/**
 * The next-number query for the verifikat an invoice gets when it is booked
 * afterwards (Bokför, book-service.ts). buildInvoiceJournalEntryInput books
 * it as source type invoice_created, dated on the invoice date, so the
 * preview asks for exactly that: the route then resolves the series the way
 * the engine does (the company's series for kundfakturor) in the period of
 * the invoice date. Asked nothing, the route answers for the company's
 * default series in today's period, which is another verifikat whenever
 * kundfakturor have a series of their own or the invoice is dated in another
 * year.
 */
export function invoiceBookVoucherPreviewUrl(invoice: Pick<Invoice, 'invoice_date'>): string {
  const qs = new URLSearchParams({ source_type: 'invoice_created', date: invoice.invoice_date })
  return `/api/bookkeeping/voucher-sequences/next?${qs}`
}
