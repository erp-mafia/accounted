/**
 * Where "dras automatiskt" (auto_debit) may be turned on for one supplier
 * invoice: the one rule behind the detail page's checkbox and the shared
 * header update (update-header.ts), so the app, the v1 PATCH and the MCP tool
 * agree. Browser-safe: the page asks it of the lifecycle it already reads.
 *
 *   - a credit note, by its flag or by its sign, is never debited by the
 *     supplier;
 *   - an invoice that an open bank payment or payment file already carries
 *     would be paid twice, by that payment and by the supplier's own debit:
 *     the payment is withdrawn first.
 *
 * Only turning the mark on is asked about. Taking it off is never refused by
 * this rule. The status (only an unsettled invoice) is the header rule's own.
 */
import { isCreditNoteDocument } from '@/lib/bookkeeping/credit-note-state'
import type { OpenPaymentInstruction } from './stages'

export type AutoDebitBlock = 'credit_note' | 'bank_payment' | 'payment_file'

export function autoDebitBlock(
  invoice: { is_credit_note?: boolean | null; total?: unknown; credited_invoice_id?: unknown },
  openPayment: Pick<OpenPaymentInstruction, 'batch' | 'payment_order'> | null | undefined,
): AutoDebitBlock | null {
  if (invoice.is_credit_note || isCreditNoteDocument(invoice)) return 'credit_note'
  if (openPayment?.payment_order) return 'bank_payment'
  if (openPayment?.batch) return 'payment_file'
  return null
}
