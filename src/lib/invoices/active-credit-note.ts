import type { SupabaseClient } from '@supabase/supabase-js'
import { dbError } from '@/lib/errors/db-error'
import { creditsCoverInvoice } from '@/lib/bookkeeping/invoice-open-amount'

/**
 * Whether the active credit notes against this invoice credit it in full,
 * read here so a door cannot forget an embed. What counts is
 * creditsCoverInvoice's: a partial credit leaves the rest payable. Throws on
 * a failed read: an unread credit note is not an absent one.
 */
export async function invoiceCreditedInFull(
  supabase: SupabaseClient,
  companyId: string,
  invoice: { id: string; total?: number | string | null },
): Promise<boolean> {
  const { data, error } = await supabase
    .from('invoices')
    .select('status, creation_complete, total')
    .eq('company_id', companyId)
    .eq('credited_invoice_id', invoice.id)
  if (error) throw dbError(error)
  return creditsCoverInvoice(invoice, (data ?? []) as Array<{ status: string; creation_complete?: boolean | null; total?: number | null }>)
}
