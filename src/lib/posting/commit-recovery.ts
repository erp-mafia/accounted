import type { SupabaseClient } from '@supabase/supabase-js'
import type { JournalEntry } from '@/types'

/**
 * The verifikat a commit posted although the commit answered an error, or
 * null when it did not post.
 *
 * A commit whose answer was lost (a dropped connection, a timeout after the
 * database committed) may still have posted, and a posted verifikat is never
 * cancelled or unlinked (the freeze triggers refuse it anyway). A caller that
 * books from a source row (a POS day, a spend expense) reads the verifikat
 * back before it undoes its draft, and keeps the posted one when there is one.
 */
export async function postedDespiteCommitError(admin: SupabaseClient, entryId: string): Promise<JournalEntry | null> {
  // read-error-ignored: an unread verifikat is undone as unposted, which is safe either way: the callers' cancel touches only a draft and the freeze triggers refuse unlinking a source row from a posted one
  const { data } = await admin
    .from('journal_entries')
    .select('id, status, voucher_series, voucher_number')
    .eq('id', entryId)
    .maybeSingle()
  return (data as { status?: string } | null)?.status === 'posted' ? (data as JournalEntry) : null
}
