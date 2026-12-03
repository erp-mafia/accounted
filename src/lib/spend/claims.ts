import type { SupabaseClient } from '@supabase/supabase-js'

/**
 * Whether the verifikat an expense is linked to was cancelled. A booking
 * claims the expense with its draft before the commit (lib/spend/book-item.ts);
 * one that fails after the claim cancels the draft and unlinks the expense,
 * and when the unlink fails too, or the claim's answer was lost, the link
 * stays behind. Such a link is no booking: the expense reads as waiting and
 * booking it again clears the link. 'failed' when the verifikat could not be
 * read; a verifikat that is gone or not visible counts as not cancelled.
 */
export async function linkedEntryCancelled(
  supabase: SupabaseClient,
  companyId: string,
  entryId: string,
): Promise<boolean | 'failed'> {
  const { data, error } = await supabase
    .from('journal_entries')
    .select('status')
    .eq('id', entryId)
    .eq('company_id', companyId)
    .maybeSingle()
  if (error) return 'failed'
  return (data as { status?: string } | null)?.status === 'cancelled'
}
