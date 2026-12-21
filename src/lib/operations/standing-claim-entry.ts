import type { SupabaseClient } from '@supabase/supabase-js'
import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'
import { dbError } from '@/lib/errors/db-error'
import { releasedEntries } from '@/lib/supplier-invoices/released-underlag'

/** The posted verifikat of an earlier claim of an inbox item. */
export type StandingClaimEntry = {
  journal_entry_id: string
  voucher: string
  inbox_item_id: string
}

type Entry = { id: string; voucher_series: string | null; voucher_number: number | null; entry_date: string }

/**
 * The posted verifikat of an earlier claim of this inbox item, or null. Ask it
 * only for an item that names no live verifikat: such a verifikat is one the
 * item does not know of.
 *
 * A registration writes its claim and posts the verifikat before it settles
 * the item on it, so one that stopped in between (an answer lost on the way
 * back, a process that ended) leaves the item open beside a verifikat that
 * books it. Booked again, the purchase, its ingående moms and the debt to the
 * claimant would be in the books twice. A posted verifikat is never changed
 * (BFL 5 kap 5 §), so the door refuses and a person links the item to it, or
 * deletes the utlägg, which reverses the verifikat with it.
 *
 * The claim's verifikat is the one posted with the claim as its source, or
 * the one the claim names: a storno correction moves the claim's pointer to
 * the correction, whose source is not the claim. A reversed one does not
 * stand, nor does the payment verifikat of a privately paid supplier invoice
 * that was credited or reversed: that invoice released its underlag, which
 * may be registered again (released-underlag.ts).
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
    .select('id, journal_entry_id')
    .eq('company_id', companyId)
    // The id as the caller wrote it, in any letter case: the item's own uuid column ignores case.
    .ilike('metadata->>inbox_item_id', inboxItemId.replace(/[\\%_]/g, (wildcard) => `\\${wildcard}`))
  if (claimsError) throw dbError(claimsError, 'Failed to read the claims of the inbox item')
  const rows = (claims ?? []) as Array<{ id: string; journal_entry_id: string | null }>
  if (rows.length === 0) return null
  const [bySource, byPointer] = await Promise.all([
    supabase
      .from('journal_entries')
      .select('id, voucher_series, voucher_number, entry_date')
      .eq('company_id', companyId)
      .eq('source_type', 'expense_claim')
      .in('source_id', rows.map((row) => row.id))
      .eq('status', 'posted'),
    supabase
      .from('journal_entries')
      .select('id, voucher_series, voucher_number, entry_date')
      .eq('company_id', companyId)
      .in('id', rows.flatMap((row) => (row.journal_entry_id ? [row.journal_entry_id] : [])))
      .eq('status', 'posted'),
  ])
  const failed = bySource.error ?? byPointer.error
  if (failed) throw dbError(failed, 'Failed to read the verifikat of the inbox item')
  const posted = [...((bySource.data ?? []) as Entry[]), ...((byPointer.data ?? []) as Entry[])]
  if (posted.length === 0) return null
  const released = await releasedEntries(supabase, companyId, [...new Set(posted.map((entry) => entry.id))])
  const [entry] = posted.filter((candidate) => !released.has(candidate.id)).sort(
    (a, b) => a.entry_date.localeCompare(b.entry_date) || a.id.localeCompare(b.id),
  )
  return entry ? { journal_entry_id: entry.id, voucher: formatVoucher(entry), inbox_item_id: inboxItemId } : null
}
