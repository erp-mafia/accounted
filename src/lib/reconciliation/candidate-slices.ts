/**
 * A bank candidate predicate read on slices of the verifikat it is to judge:
 * the second half of every candidate list (readCandidateLines in
 * ./bank-reconciliation.ts) and the second-leg read (./second-leg.ts).
 *
 * The predicates (bank_account_unlinked_lines, bank_account_candidate_lines)
 * judge every verifikat they are handed in full (window, status, links,
 * tenant guard), and each row depends on its own verifikat alone, so the
 * slices together answer the whole list, each verifikat judged once. A module
 * of its own so a door that asks about a few verifikat (the Bokför guard)
 * reads them without the matcher's imports.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { mapWithConcurrency } from '@/lib/concurrency'
import { chunk } from '@/lib/utils'
import type { UnlinkedGLLine } from './bank-reconciliation'

/**
 * Verifikat one call of a candidate predicate judges. About 1 s cold and
 * 50 ms warm on the largest company's account, far inside the 8 s statement
 * timeout, and a slice of them seldom has more lines than one 1 000-row page,
 * so most slices are one request.
 */
const CANDIDATE_ENTRY_SLICE = 500

/** Slices read side by side: fetchAllRows' pages in flight, for the same pool. */
const CANDIDATE_SLICES_IN_FLIGHT = 3

export type CandidateLineKey = Pick<UnlinkedGLLine, 'entry_date' | 'voucher_number' | 'line_id'>

/**
 * The candidate RPCs' order: entry_date, voucher_number, line_id, ascending,
 * NULLs last, as Postgres sorts them. An ISO date sorts as its text, and a
 * uuid's lowercase text sorts as its bytes.
 */
function compareCandidateLines(a: CandidateLineKey, b: CandidateLineKey): number {
  if (a.entry_date !== b.entry_date) return a.entry_date < b.entry_date ? -1 : 1
  if (a.voucher_number !== b.voucher_number) {
    if (a.voucher_number == null) return 1
    if (b.voucher_number == null) return -1
    return a.voucher_number - b.voucher_number
  }
  if (a.line_id === b.line_id) return 0
  return a.line_id < b.line_id ? -1 : 1
}

/**
 * `predicate`'s rows for `entryIds`, in the candidate RPCs' order: the
 * matcher keeps list order between equal candidates.
 */
export async function readCandidateSlices<T extends CandidateLineKey>(
  supabase: SupabaseClient,
  predicate: string,
  args: Record<string, unknown>,
  entryIds: readonly string[],
): Promise<T[]> {
  // One failed slice fails the read, and the slices not yet asked for are
  // never asked: the pool is not kept busy for an answer no one will use.
  let failed = false
  const slices = await mapWithConcurrency(
    chunk([...entryIds], CANDIDATE_ENTRY_SLICE),
    CANDIDATE_SLICES_IN_FLIGHT,
    async (slice) => {
      if (failed) return []
      try {
        // A slice can still pass PostgREST's silent 1000-row cap (a verifikat
        // with many lines on the account), so it pages, with line_id unique.
        return await fetchAllRows<T>(({ from, to }) =>
          supabase
            .rpc(predicate, { ...args, p_entry_ids: slice })
            .order('entry_date')
            .order('voucher_number')
            .order('line_id')
            .range(from, to),
        )
      } catch (err) {
        failed = true
        throw err
      }
    },
  )
  return slices.flat().sort(compareCandidateLines)
}
