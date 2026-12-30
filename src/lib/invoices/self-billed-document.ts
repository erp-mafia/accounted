/**
 * A självfaktura's own document: the file a person adds as the received
 * self-billed invoice itself. The customer issued the invoice in the
 * company's name (ML 2023:200 17 kap. 10 and 15 §§), so for the company it is
 * the sale's verifikation (BFL 5 kap. 6 §). It belongs on the verifikat the
 * registration posted, and there it is räkenskapsinformation, kept for seven
 * years (BFL 7 kap. 2 §) and never deleted.
 *
 * Only a file added in that act counts as the invoice's own document:
 *   - a fresh upload under Underlag on the självfaktura's page
 *     (InvoiceUnderlagSection, POST /api/documents with
 *     self_billed_invoice_id), which is stored straight onto the verifikat,
 *     so Arkiv never files it in the Inkorg as work to book;
 *   - the Inkorg document a självfaktura is registered from (InvoiceEditor);
 *   - the document an agent registers one from (document_id on
 *     gnubok_create_self_billed_invoice, self-billed-document-attach.ts).
 * A document picked from the archive stays a reference
 * (lib/invoices/invoice-underlag.ts): it may be a supplier invoice still to
 * be booked, and a link to a posted verifikat is for good.
 *
 * Where this names no verifikat, an upload is an ordinary one, as before:
 *   - not a självfaktura;
 *   - a registration a credit note stands against, in full (status
 *     credited) or in part (a partial credit leaves the status as it was):
 *     what is uploaded on it afterwards may be the customer's credit, whose
 *     verifikat is the credit note's;
 *   - kontantmetoden, where the registration posts nothing until the payment.
 *
 * Pure and client-safe: the invoice page, the editor and the upload route
 * read one answer. Whether a credit note stands is read by the caller (a
 * credit note row with credited_invoice_id on the invoice, not cancelled: an
 * undone credit is cancelled too).
 */

/** The link evidence rule_id of a document stored onto its självfaktura's verifikat. */
export const SELF_BILLED_DOCUMENT_RULE = 'self_billed_own_document'

/** The invoice row facts the rule reads; rows read untyped pass too. */
export interface SelfBilledDocumentInvoice {
  is_self_billed?: boolean | null
  document_type?: string | null
  status?: string | null
  journal_entry_id?: string | null
}

/** A registration a credit undid, or a numbered draft made void: its verifikat takes no new document of its own. */
const UNDONE_STATUSES: ReadonlySet<string> = new Set(['credited', 'cancelled'])

/**
 * The verifikat a självfaktura's registration posted, or null (not a
 * självfaktura, or nothing posted yet). What sits on it is the invoice's
 * underlag, whichever way it got there: the invoice's list reads it
 * (lib/invoices/invoice-underlag.ts), credited or not, since a credit takes
 * nothing off the verifikat.
 */
export function selfBilledRegistrationVoucherId(invoice: SelfBilledDocumentInvoice): string | null {
  if (invoice.is_self_billed !== true) return null
  if ((invoice.document_type ?? 'invoice') !== 'invoice') return null
  return invoice.journal_entry_id || null
}

/**
 * The verifikat a självfaktura's own document goes onto, or null when an
 * upload stays a reference. `creditNoteStands`: a credit note that is not
 * cancelled references the invoice.
 */
export function selfBilledDocumentVoucherId(
  invoice: SelfBilledDocumentInvoice,
  credit: { creditNoteStands: boolean },
): string | null {
  if (invoice.status && UNDONE_STATUSES.has(invoice.status)) return null
  if (credit.creditNoteStands) return null
  return selfBilledRegistrationVoucherId(invoice)
}

/**
 * The file a självfaktura's page shows as the invoice itself, out of its
 * underlag: what sits on the registration's verifikat, the oldest first as
 * the list has it. Where nothing there says which file it is (kontantmetoden
 * posts no registration), the only one, and none of several: the list names
 * them all.
 */
export function selfBilledDocumentShown<T extends { on_registration_voucher: boolean }>(underlag: readonly T[]): T | null {
  return underlag.find((row) => row.on_registration_voucher) ?? (underlag.length === 1 ? underlag[0] : null)
}
