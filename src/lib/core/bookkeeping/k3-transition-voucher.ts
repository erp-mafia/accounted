import type { SupabaseClient } from '@supabase/supabase-js'

/**
 * Whether a verifikat is the one a booked transition to K3 (BFNAR 2012:1
 * kap. 35) was posted with: k3_transitions.journal_entry_id names it, as
 * commit_k3_transition sets it when it posts the verifikat. The database
 * keeps that verifikat's lines and its date (correct_entry_lines_inline and
 * correct_entry_metadata, migration 20261210142317) and never deletes it
 * (delete_last_voucher, 20261210060512): its text is still corrected, and a
 * storno opens the transition again, so it is booked again. The same pointer
 * those refusals read, asked by the rättelse previews, the storno track's
 * rättelse (own-correction-flow.ts: refused while the transition can be booked
 * again, so it is never booked twice), the verifikat page and, for a page of
 * verifikat, the verifikat list (k3TransitionVoucherAmong).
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

/**
 * k3TransitionRecordsVoucher for a page of verifikat (the verifikat list):
 * the id of the one among them a booked transition to K3 was posted with, or
 * null. A company makes its transition once (k3_transitions_one_per_company),
 * so at most one verifikat answers. Read only when the page holds a 'system'
 * verifikat, the one type commit_k3_transition books. Throws when the read
 * fails.
 */
export async function k3TransitionVoucherAmong(
  supabase: SupabaseClient,
  companyId: string,
  entries: readonly { id: string; source_type?: string | null }[],
): Promise<string | null> {
  const systemIds = new Set(entries.filter((entry) => entry.source_type === 'system').map((entry) => entry.id))
  if (systemIds.size === 0) return null
  const { data, error } = await supabase
    .from('k3_transitions')
    .select('journal_entry_id')
    .eq('company_id', companyId)
    .maybeSingle()
  if (error) throw new Error(error.message)
  const recorded = (data as { journal_entry_id: string | null } | null)?.journal_entry_id ?? null
  return recorded !== null && systemIds.has(recorded) ? recorded : null
}
