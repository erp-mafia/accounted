import type { SupabaseClient } from '@supabase/supabase-js'
import { detachDraftFromSource } from '@/lib/bookkeeping/engine'
import { resolveSkattekontoAccount, type SkattekontoLedgerAccount } from './skattekonto-account'
import { fetchRowsLinkedToEntries, groupSettlesEntry, unlinkSkattekontoRowsFromEntry } from './skattekonto-link'

/**
 * A draft that no longer books its skattekonto rows lets them go before it is
 * posted.
 *
 * Bokför on a skattekonto row makes a draft and links the row to it
 * (skattekonto_transactions.journal_entry_id); Koppla can link rows to a
 * draft too. The draft can then be edited in /bookkeeping/[id] before it is
 * posted. Rewritten so that it no longer moves the skattekonto account by
 * the rows (a moms debit posted as D 2650 / C 2018, an inbetalning as
 * D 2893 / C 1930), it was posted with the link still in place: the
 * reconciliation counted the rows as booked while the ledger never moved,
 * and an unexplained difference appeared with no visible cause.
 *
 * Before such a draft is posted, the rows linked to it are asked the
 * question their link was admitted on (groupSettlesEntry, the rule
 * linkSkattekontoRow and linkSkattekontoRows apply; a draft takes no link
 * with a remainder). Still settled: nothing changes. No longer settled:
 *
 *   1. the draft's source_id is cleared when it names one of the rows
 *      (engine detachDraftFromSource). journal_entries_system_source_live_unique
 *      allows one live verifikat per row, so a posted verifikat that kept the
 *      row's id would stop the row from ever being booked again, and once it
 *      is posted it cannot change (BFL 5 kap 5 §);
 *   2. every row linked to the draft is unlinked, in one guarded write
 *      (unlinkSkattekontoRowsFromEntry, the module's own unlink for a
 *      group): the rows are back in Att bokföra.
 *
 * In that order, and the door posts only after both: a failure refuses the
 * posting with the rows still linked, and never posts a verifikat that names
 * a released row (a retry asks the same question again). The draft itself
 * is posted as the person wrote it: what it books is theirs to decide.
 *
 * Should the commit that follows fail (a lock, the unattended ceiling), the
 * rows stay released and the draft stays a draft without the row's id: the
 * link is not put back, because the link rule refuses that link (the draft
 * does not settle the rows), and the reconciliation already reads a link to
 * a draft as no booking.
 *
 * Called by the doors that post an existing draft (lib/operations/draft-posting.ts
 * for the app, MCP and approvals; the v1 commit route), before the commit.
 */

/** What a posting released, for its answer. */
export interface ReleasedSkattekontoRows {
  /** The rows whose link to the draft was removed. */
  skattekonto_transaction_ids: string[]
  /** For the person who posted, in Swedish: what happened and where the rows are now. */
  message: string
}

interface DraftForRelease {
  status: string
  source_type: string | null
  source_id: string | null
  lines: Array<{ account_number: string; debit_amount: number | string; credit_amount: number | string }> | null
}

/** The source types a skattekonto booking is drafted with ('system' before 'tax_account' existed). */
const SKATTEKONTO_SOURCE_TYPES = new Set(['tax_account', 'system'])

/** The sentence the posting answers with, in Swedish. */
export function skattekontoRowsReleasedMessage(count: number, account: SkattekontoLedgerAccount): string {
  return count === 1
    ? `Verifikatet bokför inte längre skattekontohändelsen på konto ${account}, så kopplingen till den togs bort. Händelsen ligger åter under Att bokföra.`
    : `Verifikatet bokför inte längre de ${count} skattekontohändelserna på konto ${account}, så kopplingarna till dem togs bort. Händelserna ligger åter under Att bokföra.`
}

/**
 * See the top of the file. Returns what was released, with a Swedish
 * sentence for the person who posted; null when nothing was (no rows linked,
 * not a draft, or the rows still settled). Throws when the rows or the draft
 * cannot be read: a failed read is never "nothing linked".
 */
export async function releaseSkattekontoRowsTheDraftNoLongerBooks(
  supabase: SupabaseClient,
  companyId: string,
  entryId: string,
): Promise<ReleasedSkattekontoRows | null> {
  const linked = await fetchRowsLinkedToEntries(supabase, companyId, [entryId])
  if (linked.length === 0) return null

  const { data, error } = await supabase
    .from('journal_entries')
    .select('status, source_type, source_id, lines:journal_entry_lines ( account_number, debit_amount, credit_amount )')
    .eq('id', entryId)
    .eq('company_id', companyId)
    .maybeSingle()
  if (error) throw new Error('Det gick inte att läsa verifikatet. Försök igen.')
  const draft = data as DraftForRelease | null
  if (!draft || draft.status !== 'draft') return null

  const account = await resolveSkattekontoAccount(supabase, companyId)
  if (groupSettlesEntry(draft.lines, linked.map((r) => r.amount), account).ok) return null

  const rowIds = new Set(linked.map((r) => r.id))
  if (draft.source_id && SKATTEKONTO_SOURCE_TYPES.has(draft.source_type ?? '') && rowIds.has(draft.source_id)) {
    // Matched no row: the draft was posted or changed since it was read.
    // Unlinking now could post a verifikat that still names a released row,
    // which the unique index would hold against the row for good: refuse,
    // and a retry asks the question again on what is there.
    if (!(await detachDraftFromSource(supabase, companyId, entryId, draft.source_id))) {
      throw new Error('Verifikatet ändrades medan det bokfördes. Försök igen.')
    }
  }

  // One guarded write for the group: all of the rows or none. A row someone
  // unlinked meanwhile is simply not among the released.
  const released = await unlinkSkattekontoRowsFromEntry(supabase, companyId, entryId, [...rowIds])
  if (released.length === 0) return null
  return { skattekonto_transaction_ids: released, message: skattekontoRowsReleasedMessage(released.length, account) }
}
