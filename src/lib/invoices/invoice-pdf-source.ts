/**
 * Which PDF the invoice detail page may hand the user, and what it must be
 * called when it does.
 *
 * A sent invoice has an archived delivery: the exact file the customer
 * received, captured before the provider call and kept in the WORM archive
 * (`invoice_deliveries.document_attachment_id`, held down by
 * `block_sent_invoice_document_deletion`). That file is räkenskapsinformation:
 * BFL 7 kap requires it preserved for 7 years, in varaktigt läsbart skick, and
 * producible on request as a faithful reproduction.
 *
 * `/api/invoices/[id]/pdf` does NOT return that file. It re-renders from
 * today's invoice row, today's customer row, today's company_settings and
 * today's branding/logo. Whenever any of those changed since the send, the
 * re-render is a different document. It is a perfectly legitimate document in
 * its own right; it is simply not the one that was sent, and it must never be
 * served as though it were.
 *
 * Hence three outcomes that are never allowed to collapse into each other:
 *
 *  - `archived`:    the delivered file exists. Serve it. Nothing to explain.
 *  - `unavailable`: the delivery history could not be read, so whether an
 *                   archived copy exists is unknown. Substituting a re-render
 *                   here is the bug this module exists to prevent: the caller
 *                   must ask the user, not guess on their behalf.
 *  - `rerender`:    no archived copy can be served, and `reason` says why, so
 *                   the caller can label what it hands over instead of
 *                   presenting it as the sent document.
 */

/** Delivery statuses whose CHECK constraint guarantees `sent_at IS NOT NULL`. */
const COMPLETED_DELIVERY_STATUSES = ['sent', 'marked_sent'] as const

/**
 * Invoice statuses that make an archived copy plausible enough to stop for when
 * the delivery history cannot be read. A draft was never sent, and `cancelled`
 * is reachable only for a draft (`DELETE /api/invoices/[id]` refuses anything
 * else) or for a proforma, which is not a faktura and not
 * räkenskapsinformation. Blocking those behind a dialog would trade a real cost
 * (a draft you cannot download because an unrelated request failed) for a
 * near-empty risk, so the gate stays narrow.
 *
 * This list only governs the unreadable case. When the history DID load it is
 * the data, not the status, that decides: an emailed proforma that was later
 * makulerad still has its archived copy and still gets served it.
 */
const POSSIBLY_DELIVERED_STATUSES = [
  'sent',
  'paid',
  'partially_paid',
  'overdue',
  'credited',
  'written_off',
] as const

/**
 * When Accounted began keeping a row for every send: the invoice_deliveries
 * history (migration 20260722101319), with every email door reserving its row
 * before the provider call (#1105, #1116, 22 and 23 July 2026). The start of
 * 24 July in Stockholm, so a document created while that rolled out still
 * counts as possibly sent without a row.
 */
export const INVOICE_DELIVERY_HISTORY_START = '2026-07-23T22:00:00.000Z'

/**
 * What an issued document's empty delivery history says.
 *
 *  - `predates_history`: created before the history began, so it may have
 *    been sent without a row. Nothing more can be said.
 *  - `not_emailed`: created after, so no email went out: every email door
 *    keeps its row. It can still have been issued by a door that sends
 *    nothing (marked through the API or an agent, imported, registered from
 *    the books), or sent by Peppol, which has its own section.
 *  - `credit_note_not_emailed`: the same for a kreditfaktura, which is never
 *    emailed once issued (INVOICE_SEND_CREDIT_NOTE_ISSUED): its PDF is sent
 *    by hand.
 */
export type DeliveryHistoryEmptyState = 'predates_history' | 'not_emailed' | 'credit_note_not_emailed'

/** Null for a document that was never issued: an empty history says nothing there. */
export function deliveryHistoryEmptyState(invoice: {
  status: string
  created_at: string
  isCreditNote: boolean
}): DeliveryHistoryEmptyState | null {
  if (!(POSSIBLY_DELIVERED_STATUSES as readonly string[]).includes(invoice.status)) return null
  // An unreadable time keeps the hedged text: it claims nothing.
  if (!(Date.parse(invoice.created_at) >= Date.parse(INVOICE_DELIVERY_HISTORY_START))) return 'predates_history'
  return invoice.isCreditNote ? 'credit_note_not_emailed' : 'not_emailed'
}

export interface InvoicePdfDelivery {
  id: string
  status: 'pending' | 'sent' | 'failed' | 'marked_sent'
  document_attachment_id: string | null
  sent_at: string | null
}

export type InvoicePdfRerenderReason =
  /** Never sent. The re-render is the only document there has ever been. */
  | 'not_sent_yet'
  /** Latest completed delivery was a manual mark: Accounted never held that file. */
  | 'sent_outside_accounted'
  /** Issued, but no archived delivery exists: it predates the history, or no door emailed it. */
  | 'no_archived_copy'
  /** An archived copy may exist but could not be retrieved; the user chose this. */
  | 'archive_unreachable'
  /**
   * The betalningsbekräftelse (#1693): a fresh render of a paid invoice with
   * the BETALD stamp. It is its own document, produced on request, and is never
   * the file the customer was originally sent, however the archive looks.
   */
  | 'payment_confirmation'

export type InvoicePdfSource =
  | {
      kind: 'archived'
      url: string
      deliveryId: string
      sentAt: string | null
    }
  | {
      kind: 'rerender'
      url: string
      reason: InvoicePdfRerenderReason
    }
  | {
      kind: 'unavailable'
      reason: 'delivery_history_unreadable'
    }

/**
 * The re-render endpoint. `inline` asks it to serve the PDF for in-browser
 * review instead of a download (#1190); the archived-delivery URL below is
 * already an inline proxy, so both source kinds can be previewed the same way.
 */
export function invoiceRerenderUrl(
  invoiceId: string,
  options?: { inline?: boolean; probe?: boolean },
): string {
  const base = `/api/invoices/${encodeURIComponent(invoiceId)}/pdf`
  const params = new URLSearchParams()
  if (options?.inline) params.set('disposition', 'inline')
  // `probe=1` runs every refusal check the render would run and answers 204
  // without rendering. The preview asks this first so a refusal can be shown
  // as a message in the app, and the tab is then pointed at the real inline
  // URL, keeping the filename and a reloadable address.
  if (options?.probe) params.set('probe', '1')
  const query = params.toString()
  return query ? `${base}?${query}` : base
}

/**
 * The archived file of one delivery, read through the invoice
 * (GET /api/invoices/[id]/archived-pdf). The invoicing-only role reads the
 * sent invoice this way: it never reaches /api/documents, which opens any
 * document of the company (lib/auth/invoicer-role.ts).
 */
export function invoiceArchivedPdfUrl(invoiceId: string, deliveryId: string): string {
  return `/api/invoices/${encodeURIComponent(invoiceId)}/archived-pdf?delivery=${encodeURIComponent(deliveryId)}`
}

/**
 * The betalningsbekräftelse endpoint: the same re-render route in its paid
 * variant. The route refuses anything but a paid faktura and names the file
 * accordingly; the archived original is not involved at any point.
 */
export function invoicePaymentConfirmationUrl(invoiceId: string): string {
  return `${invoiceRerenderUrl(invoiceId)}?variant=paid`
}

/**
 * The paid copy is always a re-render and is always labelled as one. There is
 * no archived variant to look for: even when the delivery history holds the
 * sent invoice, that file shows the invoice as it was before payment and is
 * a different document from the betalningsbekräftelse.
 */
export function paymentConfirmationPdfSource(
  invoiceId: string,
): Extract<InvoicePdfSource, { kind: 'rerender' }> {
  return {
    kind: 'rerender',
    url: invoicePaymentConfirmationUrl(invoiceId),
    reason: 'payment_confirmation',
  }
}

function latestCompletedDelivery<T extends InvoicePdfDelivery>(deliveries: T[]): T | undefined {
  return deliveries.find((delivery) =>
    (COMPLETED_DELIVERY_STATUSES as readonly string[]).includes(delivery.status),
  )
}

/**
 * The delivery whose archived file is the document the customer holds: the
 * newest completed delivery, when Accounted emailed it and kept the file.
 * Null when that delivery was a manual mark or there is none. The download
 * serves this file and "Skicka igen" emails it again (crm#1339), so both
 * read the same rule. `deliveries` is newest first, as listed by
 * `list_invoice_delivery_summaries`.
 */
export function findArchivedInvoiceDelivery<T extends InvoicePdfDelivery>(
  deliveries: T[],
): (T & { status: 'sent'; document_attachment_id: string }) | null {
  const latest = latestCompletedDelivery(deliveries)
  if (latest?.status !== 'sent' || !latest.document_attachment_id) return null
  return latest as T & { status: 'sent'; document_attachment_id: string }
}

/**
 * The archived file a verifikat takes (the deferred Bokför step, a linked
 * payment): the newest one emailed, which a later manual mark does not hide.
 * Its home is the kernel, beside the reader that applies it.
 */
export { latestSentDeliveryDocumentId } from '@/lib/core/documents/delivered-invoice-document'

/**
 * Decide which file the download button may fetch.
 *
 * `deliveries` is the list as returned by `/api/invoices/[id]/deliveries`,
 * newest first (`list_invoice_delivery_summaries` orders by `created_at DESC`).
 * `deliveriesLoaded` must be false whenever that request failed or returned an
 * unexpected shape: an empty array from a failed read is indistinguishable from
 * a genuinely empty history, and treating the two alike is exactly what turns a
 * network blip into a substituted document.
 */
export function resolveInvoicePdfSource(input: {
  invoiceId: string
  invoiceStatus: string
  deliveriesLoaded: boolean
  deliveries: InvoicePdfDelivery[]
  /** Serve the archived copy through the invoice (invoiceArchivedPdfUrl): the invoicing-only role. */
  archivedThroughInvoice?: boolean
}): InvoicePdfSource {
  const rerenderUrl = invoiceRerenderUrl(input.invoiceId)
  const couldHaveBeenDelivered = (POSSIBLY_DELIVERED_STATUSES as readonly string[]).includes(
    input.invoiceStatus,
  )

  // The history is the record of what was sent, so when it is readable it
  // decides on its own. Reaching for the status first would discard a real
  // archived copy behind a status that merely makes one unlikely.
  if (!input.deliveriesLoaded) {
    return couldHaveBeenDelivered
      ? { kind: 'unavailable', reason: 'delivery_history_unreadable' }
      : { kind: 'rerender', url: rerenderUrl, reason: 'not_sent_yet' }
  }

  const latestCompleted = latestCompletedDelivery(input.deliveries)
  // Nothing completed, but an email the provider gave no clear answer to:
  // its file is the one the customer may hold, so a render made now must not
  // go out beside it under the same number.
  const unconfirmed = latestCompleted ? undefined : input.deliveries.find((d) => d.status === 'pending' && d.document_attachment_id)
  const archived = findArchivedInvoiceDelivery(input.deliveries) ?? unconfirmed

  if (archived?.document_attachment_id) {
    return {
      kind: 'archived',
      url: input.archivedThroughInvoice
        ? invoiceArchivedPdfUrl(input.invoiceId, archived.id)
        : `/api/documents/${encodeURIComponent(archived.document_attachment_id)}/inline`,
      deliveryId: archived.id,
      sentAt: archived.sent_at,
    }
  }

  if (latestCompleted?.status === 'marked_sent') {
    return { kind: 'rerender', url: rerenderUrl, reason: 'sent_outside_accounted' }
  }

  // No completed delivery in a history that loaded fine. For a status that was
  // never sent there is no sent document to be confused with; otherwise the
  // invoice was issued without an archived send (deliveryHistoryEmptyState).
  return {
    kind: 'rerender',
    url: rerenderUrl,
    reason:
      latestCompleted !== undefined || couldHaveBeenDelivered
        ? 'no_archived_copy'
        : 'not_sent_yet',
  }
}

/**
 * What must be disclosed about the file the user just received, or null when it
 * may be presented plainly as the invoice. Only the archived delivery earns
 * that, plus a never-sent invoice, where there is no sent document to be
 * confused with in the first place.
 */
export function invoiceDocumentCaveat(
  source: InvoicePdfSource,
): Exclude<InvoicePdfRerenderReason, 'not_sent_yet'> | null {
  if (source.kind !== 'rerender') return null
  return source.reason === 'not_sent_yet' ? null : source.reason
}
