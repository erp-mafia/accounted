import { isCreditNoteDocument } from '@/lib/bookkeeping/credit-note-state'
import { INVOICE_DELIVERY_HISTORY_START } from '@/lib/invoices/invoice-pdf-source'
import { hasOwnInvoicePdf } from '@/lib/invoices/own-invoice-pdf'
import type { Invoice, InvoiceDocumentType } from '@/types'

/**
 * Invoice statuses "Skicka igen" (crm#1339) is offered for: issued and still
 * unpaid. The copy email repeats the amount to pay, so a paid or partly paid
 * invoice would invite a second payment; a paid one has the
 * betalningsbekräftelse instead. A credited or cancelled invoice is no longer
 * a payment request at all.
 */
const RESENDABLE_STATUSES = ['sent', 'overdue'] as const

/**
 * Whether the invoice itself may be emailed again as a copy: a faktura or a
 * kreditfaktura (quotes, proformas and delivery notes have their own flows)
 * in a resendable status. The other half of the rule is the delivery history:
 * a file Accounted emailed and archived is sent again as it was
 * (`findArchivedInvoiceDelivery`), and only a faktura without one is sent as
 * a fresh render (`isFreshCopyEligible`).
 *
 * Shared by the resend route and the detail page, so the two can never
 * disagree on who gets the menu item.
 */
export function isInvoiceResendEligible(
  invoice: Pick<Invoice, 'status'> & { document_type?: InvoiceDocumentType | null },
): boolean {
  const docType = invoice.document_type || 'invoice'
  if (docType !== 'invoice') return false
  return (RESENDABLE_STATUSES as readonly string[]).includes(invoice.status)
}

/** A row of the invoice's delivery history, as far as the fresh copy reads it. */
export interface FreshCopyHistoryRow {
  status: string
}

/**
 * Whether a resendable invoice without an archived email copy may be emailed
 * as a copy of a fresh render, the PDF the download gives ("Mejla fakturan"):
 * an unpaid faktura that was marked sent by hand and never emailed from here.
 *
 *  - Not a kreditfaktura: its own send delivers it as it stands.
 *  - It has an invoice number, and Accounted's render is the invoice
 *    (hasOwnInvoicePdf) with rows of its own: a self-billed invoice, one
 *    registered from the books and one without rows have no render that is
 *    the invoice.
 *  - Created after the delivery history began
 *    (INVOICE_DELIVERY_HISTORY_START): before, it may have been emailed
 *    without a row.
 *  - Its history holds a manual mark ('marked_sent') and no send that went
 *    out or may have ('sent', 'pending'): a pending email holds the file it
 *    carried, and the copy is never a second guess at it.
 *
 * `lines` are the invoice's rows as the caller read them; `deliveries` its
 * whole delivery history, read without error. Shared by the resend route and
 * the detail page, so the two can never disagree on who gets the menu item.
 */
export function isFreshCopyEligible(
  invoice: Pick<Invoice, 'status'> & {
    document_type?: InvoiceDocumentType | null
    credited_invoice_id?: string | null
    total?: number | null
    invoice_number?: string | null
    is_self_billed?: boolean | null
    journal_entry_id?: string | null
    created_at?: string | null
  },
  lines: readonly unknown[] | null | undefined,
  deliveries: readonly FreshCopyHistoryRow[],
): boolean {
  if (!isInvoiceResendEligible(invoice) || isCreditNoteDocument(invoice)) return false
  if (!invoice.invoice_number?.trim()) return false
  if (!Array.isArray(lines) || lines.length === 0 || !hasOwnInvoicePdf(invoice, lines)) return false
  // An unreadable time claims nothing: no copy.
  if (!(Date.parse(invoice.created_at ?? '') >= Date.parse(INVOICE_DELIVERY_HISTORY_START))) return false
  return (
    deliveries.some((delivery) => delivery.status === 'marked_sent') &&
    !deliveries.some((delivery) => delivery.status === 'sent' || delivery.status === 'pending')
  )
}
