/**
 * The verifikat that reached the books for a register row (an utlägg, a
 * received självfaktura), found by the row it was booked from.
 *
 * A booking call can throw although its verifikat was posted: the engine
 * posts in one database call, and the answer to it, or the read after it, can
 * be lost. A door that then takes its own row out again would leave a posted
 * verifikat with nothing behind it (BFL 5 kap 5 §), so it asks here first.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { dbError } from '@/lib/errors/db-error'

/**
 * The newest verifikat booked from the row, posted or reversed; null when none
 * is in the books (a draft, or one the engine cancelled, never was). Throws
 * when the books could not be read: that is not "none". Asked once more
 * first, since the failure it is asked after is often over a moment later.
 */
export async function bookedEntryOf(
  supabase: SupabaseClient,
  companyId: string,
  sourceType: 'expense_claim' | 'invoice_created',
  sourceId: string,
): Promise<{ id: string; status: 'posted' | 'reversed' } | null> {
  const ask = () =>
    supabase
      .from('journal_entries')
      .select('id, status')
      .eq('company_id', companyId)
      .eq('source_type', sourceType)
      .eq('source_id', sourceId)
      .in('status', ['posted', 'reversed'])
      .order('committed_at', { ascending: false })
      .limit(1)
      .maybeSingle()
  let { data, error } = await ask()
  if (error) ({ data, error } = await ask())
  if (error) throw dbError(error)
  return (data as { id: string; status: 'posted' | 'reversed' } | null) ?? null
}
