import type { SupabaseClient } from '@supabase/supabase-js'
import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'
import { dbError } from '@/lib/errors/db-error'

/** The posted verifikat of an earlier claim of an inbox item. */
export type StandingClaimEntry = {
  journal_entry_id: string
  voucher: string
  inbox_item_id: string
}

/**
 * The posted verifikat of an earlier claim of this inbox item, or null. Ask it
 * only for an item that names no live verifikat (readInboxItemBookingState
 * answers 'open'): such a verifikat is one the item does not know of.
 *
 * A registration writes its claim and posts the verifikat before it settles
 * the item on it, so one that stopped in between (an answer lost on the way
 * back, a process that ended) leaves the item open beside a verifikat that
 * books it. Registered again, the purchase, its ingående moms and the debt to
 * the claimant would be in the books twice. A posted verifikat is never
 * changed (BFL 5 kap 5 §), so the registration refuses and a person links the
 * item to it or reverses it. A reversed one does not stand.
 *
 * Throws when the books cannot be read: that is not "none".
 */
export async function standingClaimEntryOfItem(
  supabase: SupabaseClient,
  companyId: string,
  inboxItemId: string,
): Promise<StandingClaimEntry | null> {
  const { data: claims, error: claimsError } = await supabase
    .from('expense_claims')
    .select('id')
    .eq('company_id', companyId)
    .eq('metadata->>inbox_item_id', inboxItemId)
  if (claimsError) throw dbError(claimsError, 'Failed to read the claims of the inbox item')
  const claimIds = ((claims ?? []) as Array<{ id: string }>).map((claim) => claim.id)
  if (claimIds.length === 0) return null
  const { data: entries, error: entriesError } = await supabase
    .from('journal_entries')
    .select('id, voucher_series, voucher_number')
    .eq('company_id', companyId)
    .eq('source_type', 'expense_claim')
    .in('source_id', claimIds)
    .eq('status', 'posted')
    .order('voucher_number', { ascending: true })
    .limit(1)
  if (entriesError) throw dbError(entriesError, 'Failed to read the verifikat of the inbox item')
  const entry = ((entries ?? []) as Array<{ id: string; voucher_series: string | null; voucher_number: number | null }>)[0]
  return entry ? { journal_entry_id: entry.id, voucher: formatVoucher(entry), inbox_item_id: inboxItemId } : null
}
