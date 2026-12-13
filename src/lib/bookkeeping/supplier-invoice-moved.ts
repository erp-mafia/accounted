/**
 * A booking worked out for the supplier an invoice had, landing after Byt
 * leverantör moved it (lib/supplier-invoices/change-supplier.ts). The
 * settlements, Bokför and the credit state the supplier they read in the
 * compare-and-set of their final invoice write (settle-supplier-payment.ts,
 * book-supplier-bank-match.ts, book-service.ts, credit.ts), as the payment
 * file states it to create_supplier_payment_batch: the verifikat they posted
 * names that supplier as the motpart (BFL 5 kap 7 §), so it never lands on
 * the invoice once it stands on another. The move locks the invoice and
 * refuses one that is paid, booked or credited since its checks, so a booking
 * that lands first stops the move instead.
 */
import type { SupabaseClient } from '@supabase/supabase-js'

/**
 * The supplier the invoice stands on now when it is not `plannedSupplierId`;
 * null when it still is, or when the invoice cannot be read. Asked after a
 * compare-and-set that also held the supplier matched no row, to tell a move
 * from the other changes the same write guards against.
 */
export async function supplierMovedFrom(
  supabase: SupabaseClient,
  companyId: string,
  supplierInvoiceId: string,
  plannedSupplierId: string,
): Promise<string | null> {
  const { data, error } = await supabase
    .from('supplier_invoices')
    .select('supplier_id')
    .eq('id', supplierInvoiceId)
    .eq('company_id', companyId)
    .maybeSingle()
  if (error || !data) return null
  const now = (data as { supplier_id: string | null }).supplier_id
  return now && now !== plannedSupplierId ? now : null
}
