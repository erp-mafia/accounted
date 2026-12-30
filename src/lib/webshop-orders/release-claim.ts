import type { SupabaseClient } from '@supabase/supabase-js'

/**
 * Let go of orders a booking claimed for a draft it will not post: each gets
 * back the verifikat it named before the claim (null for an order never
 * booked, the reversed verifikat for a released one). The financial-freeze
 * trigger keys on journal_entry_id but does not protect it, so the unlink
 * passes while the draft is not posted.
 *
 * Tried twice: an order left naming the draft reads as booked, and nobody can
 * book it. Answers the second failure, or null when the orders are free.
 */
export async function releaseWebshopClaim(
  supabase: SupabaseClient,
  companyId: string,
  claim: { orderIds: string[]; draftId: string; claimedFrom: string | null },
): Promise<{ message: string } | null> {
  const release = () =>
    supabase
      .from('webshop_orders')
      .update({ journal_entry_id: claim.claimedFrom })
      .in('id', claim.orderIds)
      .eq('company_id', companyId)
      .eq('journal_entry_id', claim.draftId)
  const { error } = await release()
  if (!error) return null
  return (await release()).error
}
