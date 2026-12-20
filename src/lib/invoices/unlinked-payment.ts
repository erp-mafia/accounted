import type { SupabaseClient } from '@supabase/supabase-js'
import { unlinkedVerifikatRefusal, type UnlinkedVerifikatRefusal } from '@/lib/invoices/unlinked-verifikat'

/**
 * The refusal of one invoice's payment, asked by the payment itself and by its
 * previews, so a dry run says what the real call will. `booksSale`: the
 * payment's verifikat books the sale too (kontantmetoden, a kontantfaktura).
 */
export async function unlinkedPaymentRefusal(
  supabase: SupabaseClient,
  companyId: string,
  invoice: { id: string; journal_entry_id?: string | null; document_type?: string | null },
  booksSale: boolean,
): Promise<UnlinkedVerifikatRefusal | null> {
  if (invoice.document_type && invoice.document_type !== 'invoice') return null
  return unlinkedVerifikatRefusal(
    supabase,
    companyId,
    [invoice.id],
    booksSale && !invoice.journal_entry_id ? 'payment_with_sale' : 'payment',
  )
}
