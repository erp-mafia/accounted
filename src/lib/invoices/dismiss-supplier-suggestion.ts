import type { SupabaseClient } from '@supabase/supabase-js'
import { dbError } from '@/lib/errors/db-error'
import { logMatchEvent } from './match-log'

export type DismissSupplierSuggestionOutcome =
  /** `cleared` is false when the row no longer carried the suggestion: nothing was written. */
  | { ok: true; cleared: boolean }
  | { ok: false; code: 'TX_CATEGORIZE_TX_NOT_FOUND' }

/**
 * A person says the suggested supplier invoice is not what this bank row
 * paid. Clears the suggestion (potential_supplier_invoice_id) and records the
 * pair, which the matchers that write suggestions read back
 * (readRejectedSupplierInvoices, lib/reconciliation/rejected-pairs.ts) so the
 * same invoice is not suggested for the row again. Books nothing and links
 * nothing: the row stays open, the invoice stays unpaid, and the person can
 * still match the two by hand.
 *
 * Clears only the suggestion the person saw: when the row points at another
 * invoice by now, or at none, that stands. Throws on a failed read or write.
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
    .select('id')
    .eq('id', transactionId)
    .eq('company_id', companyId)
    .maybeSingle()
  if (readError) throw dbError(readError, null)
  if (!row) return { ok: false, code: 'TX_CATEGORIZE_TX_NOT_FOUND' }

  const { data: cleared, error } = await supabase
    .from('transactions')
    .update({ potential_supplier_invoice_id: null })
    .eq('id', transactionId)
    .eq('company_id', companyId)
    .eq('potential_supplier_invoice_id', supplierInvoiceId)
    .select('id')
  if (error) throw dbError(error, null)
  if (!cleared || cleared.length === 0) return { ok: true, cleared: false }

  // With its company: readRejectedSupplierInvoices counts only those.
  await logMatchEvent(supabase, userId, transactionId, 'suggestion_cleared', {
    companyId,
    supplierInvoiceId,
    previousState: { potential_supplier_invoice_id: supplierInvoiceId },
  })
  return { ok: true, cleared: true }
}
