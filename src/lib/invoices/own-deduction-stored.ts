import type { SupabaseClient } from '@supabase/supabase-js'
import { isMissingColumnError } from '@/lib/pending-operations/agent-reason'

/**
 * The ROT or RUT somebody stated for a draft (invoices.deduction_own_amount),
 * for an edit of it. Asked for on its own, and only for an invoice with a
 * deduction: the code is live some minutes before the migration that adds the
 * column, and a named column the database does not know fails the whole read.
 * Until then no draft can have one, so a missing column is none.
 */
export async function fetchOwnDeduction(
  supabase: SupabaseClient,
  companyId: string,
  invoice: { id: string; deduction_total?: number | string | null },
): Promise<number | null> {
  if (!(Number(invoice.deduction_total ?? 0) > 0)) return null
  const { data, error } = await supabase
    .from('invoices')
    .select('deduction_own_amount')
    .eq('id', invoice.id)
    .eq('company_id', companyId)
    .maybeSingle()
  if (error && !isMissingColumnError(error)) throw error
  return (data as { deduction_own_amount?: number | null } | null)?.deduction_own_amount ?? null
}
