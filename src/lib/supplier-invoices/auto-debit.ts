/**
 * Where "dras automatiskt" (auto_debit) may be turned on for one supplier
 * invoice: the one rule behind the detail page's checkbox and the shared
 * header update (update-header.ts), so the app, the v1 PATCH and the MCP tool
 * agree. Browser-safe: the page asks it of the lifecycle it already reads.
 *
 *   - a credit note, by its flag or by its sign, is never debited by the
 *     supplier;
 *   - an invoice that an open bank payment or payment file already carries, or
 *     that a payment provider holds to be paid there, would be paid twice, by that payment and by the supplier's own debit:
 *     the payment is withdrawn first.
 *
 * Only turning the mark on is asked about. Taking it off is never refused by
 * this rule. The status (only an unsettled invoice) is the header rule's own.
 *
 * The database holds the payment half under the invoice row's lock, so a
 * payment made in the same instant as the mark never leaves both: the mark is
 * refused while a payment carries the invoice (guard_supplier_invoice_auto_debit),
 * and create_payment_orders and create_supplier_payment_batch refuse a marked
 * invoice (migration 20261216100000).
 */
import { isCreditNoteDocument } from '@/lib/bookkeeping/credit-note-state'
import type { OpenPaymentInstruction } from './stages'

export type AutoDebitBlock = 'credit_note' | 'bank_payment' | 'payment_file' | 'payment_provider'

export function autoDebitBlock(
  invoice: { is_credit_note?: boolean | null; total?: unknown; credited_invoice_id?: unknown },
  openPayment: Pick<OpenPaymentInstruction, 'batch' | 'payment_order' | 'provider_handoff'> | null | undefined,
): AutoDebitBlock | null {
  if (invoice.is_credit_note || isCreditNoteDocument(invoice)) return 'credit_note'
  if (openPayment?.payment_order) return 'bank_payment'
  if (openPayment?.batch) return 'payment_file'
  if (openPayment?.provider_handoff) return 'payment_provider'
  return null
}

/** What carries the invoice, as the database's refusal of the mark names it. */
export type AutoDebitDatabaseRefusal = { reason: 'bank_payment' | 'payment_file' | 'payment_provider' | 'race' } & Record<string, unknown>

/**
 * The database's refusal of the mark (guard_supplier_invoice_auto_debit),
 * decided under the invoice row's lock: a payment that landed after the rule
 * above was asked. Answered with what carries the invoice, as the rule's own
 * refusal is; null for any other error.
 */
export function autoDebitRefusedByDatabase(
  error: { code?: string | null; message?: string | null; details?: string | null } | null | undefined,
): AutoDebitDatabaseRefusal | null {
  if (!error || error.code !== '23514' || error.message !== 'SI_AUTO_DEBIT_PAYMENT_UNDER_WAY') return null
  try {
    const detail = JSON.parse(error.details ?? '') as Record<string, unknown>
    if (detail.reason === 'bank_payment' || detail.reason === 'payment_file' || detail.reason === 'payment_provider') return detail as AutoDebitDatabaseRefusal
  } catch {
    // An unreadable detail is still the refusal.
  }
  return { reason: 'race' }
}
