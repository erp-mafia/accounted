import type { SupabaseClient } from '@supabase/supabase-js'
import { dbError } from '@/lib/errors/db-error'
import { logMatchEvent } from './match-log'

export type DismissSupplierSuggestionOutcome =
  /** `cleared` is false when the row no longer carried the suggestion: what it holds now stands. */
  | { ok: true; cleared: boolean }
  | { ok: false; code: 'TX_CATEGORIZE_TX_NOT_FOUND' }

/**
 * A person says the suggested supplier invoice is not what this bank row
 * paid. Records the pair and clears the suggestion
 * (potential_supplier_invoice_id, and the same invoice on a part of the row's
 * Bankgirot split). Whatever writes that suggestion, or books the row against
 * the invoice without a person, reads the pair back
 * (readRejectedSupplierInvoices, lib/reconciliation/rejected-pairs.ts), so the
 * same invoice is not suggested for the row again. One thing outweighs the
 * answer: a payment order's own end-to-end id on the debit, where the bank
 * itself names the payment (settleOrderWithDebit). Not covered: a verifikat a
 * person links to the invoice, or posts by marking it paid, still looks for
 * its bank row by amount and date alone (autoReconcileTransactionForLinkedVoucher,
 * linkOpenBankRowsToVoucher). Books nothing and links nothing: the row stays open,
 * the invoice stays unpaid, and the person can still match the two by hand.
 *
 * Clears only the suggestion the person saw: when the row points at another
 * invoice by now, or at none, that stands. Recorded before it is cleared: a
 * record that is lost would let the invoice come back after the person was
 * told it would not, so it throws with the suggestion still on the row, and
 * they can try again. Throws on a failed read or write.
 */
export async function dismissSupplierInvoiceSuggestion(
  supabase: SupabaseClient,
  companyId: string,
  userId: string,
  transactionId: string,
  supplierInvoiceId: string,
): Promise<DismissSupplierSuggestionOutcome> {
  const { data: row, error: readError } = await supabase
    .from('transactions')
    .select('id, potential_supplier_invoice_id')
    .eq('id', transactionId)
    .eq('company_id', companyId)
    .maybeSingle()
  if (readError) throw dbError(readError, null)
  if (!row) return { ok: false, code: 'TX_CATEGORIZE_TX_NOT_FOUND' }
  if (row.potential_supplier_invoice_id !== supplierInvoiceId) return { ok: true, cleared: false }

  // With its company: readRejectedSupplierInvoices counts only those.
  const recorded = await logMatchEvent(supabase, userId, transactionId, 'suggestion_cleared', {
    companyId,
    supplierInvoiceId,
    previousState: { potential_supplier_invoice_id: supplierInvoiceId },
  })
  if (!recorded) throw new Error('the dismissed supplier invoice suggestion could not be recorded')

  // A part of the row's split can carry the same suggestion.
  const { error: partsError } = await supabase
    .from('bank_transaction_parts')
    .update({ suggested_supplier_invoice_id: null, suggestion_reason: null })
    .eq('company_id', companyId)
    .eq('transaction_id', transactionId)
    .eq('suggested_supplier_invoice_id', supplierInvoiceId)
  if (partsError) throw dbError(partsError, null)

  const { data: cleared, error } = await supabase
    .from('transactions')
    .update({ potential_supplier_invoice_id: null })
    .eq('id', transactionId)
    .eq('company_id', companyId)
    .eq('potential_supplier_invoice_id', supplierInvoiceId)
    .select('id')
  if (error) throw dbError(error, null)
  return { ok: true, cleared: (cleared ?? []).length > 0 }
}
