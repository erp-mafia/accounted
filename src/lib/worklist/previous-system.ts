import type { SupabaseClient } from '@supabase/supabase-js'
import { createLogger } from '@/lib/logger'
import { findPreviousSystemRows } from '@/lib/transactions/previous-system-rows'
import type { WorklistCounts } from './types'

const log = createLogger('worklist-previous-system')

/**
 * Where the company's imported books end, and how many open bank rows they
 * already hold: the rows the lists offer to mark as booked in the previous
 * system (lib/transactions/previous-system-rows.ts). Hem counts them as that
 * one thing to do, not as rows to book. A payment feed's rows are left out:
 * the decision inbox keeps them as one row of their feed, and Hem counts them
 * so (./categories.ts countFeedRowsFoldedAway).
 *
 * Undefined without a completed SIE import. Also when the read fails, which is
 * not a failed count: every row then counts as one to book, which shows more
 * to do, never less. Server only: the selection reads the ledger.
 */
export async function readPreviousSystem(supabase: SupabaseClient, companyId: string): Promise<WorklistCounts['previousSystem']> {
  try {
    const { cutoff, ids } = await findPreviousSystemRows(supabase, companyId, { withoutFeedRows: true })
    return cutoff ? { booksEnd: cutoff, rows: ids.length } : undefined
  } catch (error) {
    log.warn('the rows the previous system booked could not be read; counting every row as one to book', {
      companyId,
      reason: error instanceof Error ? error.message : String(error),
    })
    return undefined
  }
}
