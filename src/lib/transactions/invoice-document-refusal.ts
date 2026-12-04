/**
 * Which customer documents a bank row can settle: one definition behind the
 * single match (bookCustomerBankMatch), the batch allocation, a bank row linked
 * to a verifikat with an invoice, and the suggestion pool, so a door cannot
 * book against what the pool never offers.
 *
 * Only a faktura carries a receivable: a proforma, quote or delivery note has
 * no VAT obligation and no binding payment (ML 17 kap 24 §), and a credit note
 * is no payment target. An original whose active credit notes cover it in full
 * is on its way to being cancelled: its receivable is the credit notes'
 * business now. A partial credit leaves the rest open (invoice-open-amount.ts).
 */
import { isCreditNoteDocument } from '@/lib/bookkeeping/credit-note-state'
import {
  creditsCoverInvoice,
  isActiveCreditNote,
  type CreditNoteAgainstInvoice,
} from '@/lib/bookkeeping/invoice-open-amount'

export { isActiveCreditNote }

export interface InvoiceDocumentFields {
  document_type?: string | null
  credited_invoice_id?: string | null
  total?: number | string | null
  /**
   * The read's embed `credit_notes:invoices!credited_invoice_id(id, status,
   * creation_complete, total)`. A read without it sees no credit note; one
   * without `total` in it reads every active credit note as a full one.
   */
  credit_notes?: CreditNoteAgainstInvoice[] | null
}

/** Whether the invoice's active credit notes credit it in full (creditsCoverInvoice). */
export function creditedInFull(invoice: Pick<InvoiceDocumentFields, 'total' | 'credit_notes'>): boolean {
  return creditsCoverInvoice(invoice, invoice.credit_notes)
}

export type InvoiceDocumentRefusal =
  | { code: 'MATCH_INVOICE_NOT_INVOICE_TYPE'; details: { documentType: string } }
  | { code: 'MATCH_INVOICE_CREDIT_NOTE'; details?: { reason: 'active_credit_note' } }

/** Why a bank row cannot settle this document, or null when it can. */
export function invoiceDocumentRefusal(invoice: InvoiceDocumentFields): InvoiceDocumentRefusal | null {
  const documentType = invoice.document_type ?? 'invoice'
  if (documentType !== 'invoice') return { code: 'MATCH_INVOICE_NOT_INVOICE_TYPE', details: { documentType } }
  if (isCreditNoteDocument(invoice)) return { code: 'MATCH_INVOICE_CREDIT_NOTE' }
  if (creditedInFull(invoice)) {
    return { code: 'MATCH_INVOICE_CREDIT_NOTE', details: { reason: 'active_credit_note' } }
  }
  return null
}
