import { eventBus } from '@/lib/events/bus'
import type { EventPayload } from '@/lib/events/types'
import { createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { proposeSupplierInvoicePayments } from '@/lib/invoices/supplier-invoice-retro-match'
import { createLogger } from '@/lib/logger'

const log = createLogger('supplier-invoice-handler')

/**
 * Retroactive match: when a supplier invoice is registered or approved, look
 * among the company's open expense rows for the bank payment that settles it
 * (proposeSupplierInvoicePayments, supplier-invoice-retro-match.ts).
 *
 * The forward direction (a freshly imported tx scanning existing invoices) lives
 * in lib/transactions/ingest.ts. This is the mirror: needed because a Bankgiro
 * payment is often imported BEFORE the invoice is registered, and nothing
 * re-matched it afterwards (a reported case). The same function runs for an
 * invoice past its due date when the supplier invoice list or Att göra is
 * read (lib/operations/supplier-invoice-payment-check.ts).
 *
 * Writes a SUGGESTION (potential_supplier_invoice_id), never an auto-link
 * (supplier_invoice_id): the match card / confirm dialog only surfaces for the
 * suggestion column (transactions page + lib/worklist), and the product choice
 * is "pre-fill, confirm to book": the user reviews and posts the verifikat.
 * Setting supplier_invoice_id directly would skip that confirmation and strand
 * the payment unbooked. This handler therefore never creates a journal entry.
 *
 * Reads and writes on the service-role client, scoped by companyId on every
 * query, like the other core event consumers: the event fires from whatever
 * registered or approved the invoice, and only a dashboard request has a
 * session cookie. The cookie client was the anon role under a v1 API key, an
 * MCP bearer token or a webhook, found no invoice and silently skipped.
 */
export async function handleSupplierInvoiceRetroMatch(
  // .registered and .approved share this payload shape.
  payload: EventPayload<'supplier_invoice.registered'>
): Promise<void> {
  const { supplierInvoice, userId, companyId } = payload
  try {
    await proposeSupplierInvoicePayments(createServiceClientNoCookies(), companyId, [supplierInvoice.id], { userId, log })
  } catch (err) {
    // Never break invoice registration: this is a best-effort convenience.
    log.error('Retroactive supplier-invoice match failed:', err)
  }
}

/**
 * Register the core supplier invoice handlers on the event bus.
 * Returns a combined unsubscribe function. lib/init subscribes the same
 * handler through EVENT_CONSUMERS (lib/composition/event-consumers.ts).
 *
 * No subscriber books on supplier_invoice.confirmed: the flow that creates
 * the invoice posts its registration entry inline when booksInvoicesOnIssue()
 * says so (lib/operations/inbox-convert.ts), and a deferred invoice is booked
 * by the explicit Bokför step (lib/supplier-invoices/book-service.ts). A
 * second booking path here decided on accounting_method alone and posted the
 * entry for companies with defer_invoice_booking.
 */
export function registerSupplierInvoiceHandler(): () => void {
  const unsubscribers = [
    eventBus.on('supplier_invoice.registered', handleSupplierInvoiceRetroMatch),
    eventBus.on('supplier_invoice.approved', handleSupplierInvoiceRetroMatch),
  ]
  return () => unsubscribers.forEach((unsub) => unsub())
}
