import type { SupabaseClient } from '@supabase/supabase-js'

/**
 * Whether a verifikat is the one a booked transition to K3 (BFNAR 2012:1
 * kap. 35) was posted with: k3_transitions.journal_entry_id names it, as
 * commit_k3_transition sets it when it posts the verifikat. The database
 * keeps that verifikat's lines and its date (correct_entry_lines_inline and
 * correct_entry_metadata, migration 20261210142317) and never deletes it
 * (delete_last_voucher, 20261210060512): its text is still corrected, and a
 * storno opens the transition again, so it is booked again. The same pointer
 * those refusals read, asked by the rättelse previews and the verifikat page
 * alike.
 *
 * Read only for source_type 'system', the one type commit_k3_transition
 * books (commitK3TransitionPosting): any other verifikat answers false with
 * no read. Throws when the read fails, so each door chooses how it fails.
 */
export async function k3TransitionRecordsVoucher(
  supabase: SupabaseClient,
  companyId: string,
  entry: { id: string; source_type: string | null },
): Promise<boolean> {
  if (entry.source_type !== 'system') return false
  const { data, error } = await supabase
    .from('k3_transitions')
    .select('id')
    .eq('company_id', companyId)
    .eq('journal_entry_id', entry.id)
    .maybeSingle()
  if (error) throw new Error(error.message)
  return data !== null
}
