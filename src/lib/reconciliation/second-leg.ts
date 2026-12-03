/**
 * Which verifikat are a second leg on one bank account: rows of its other
 * bank accounts hold it, none of this one does (20261129103517).
 *
 * A verifikat with lines on two accounts that both carry bank rows (a
 * transfer between own accounts, a card or a payout account) is booked on
 * each by that account's own row. A row on another cash account books that
 * account's line, never this one. The answer is the bank matcher's candidate
 * read (bank_account_unlinked_lines, its linked_elsewhere), the one the
 * matcher acts on, so a door that judges one verifikat against one row asks
 * it here instead of deciding from the links itself.
 *
 * Server-only. A read that fails throws; the caller decides what a missing
 * answer means at its door.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import type { UnlinkedGLLine } from './bank-reconciliation'
import { readCandidateSlices } from './candidate-slices'

/** The verifikat among `entryIds` (distinct) whose line on `accountNumber` is a second leg. */
export async function readSecondLegs(
  supabase: SupabaseClient,
  companyId: string,
  accountNumber: string,
  entryIds: readonly string[],
): Promise<Set<string>> {
  const lines = await readCandidateSlices<UnlinkedGLLine>(
    supabase,
    'bank_account_unlinked_lines',
    { p_company_id: companyId, p_account_number: accountNumber, p_date_from: null, p_date_to: null },
    entryIds,
  )
  // Until the migration is applied the read carries no linked_elsewhere: no
  // verifikat is a second leg, the answer before it.
  return new Set(lines.filter((line) => line.linked_elsewhere === true).map((line) => line.journal_entry_id))
}
