import type { SupabaseClient } from '@supabase/supabase-js'
import { dbError } from '@/lib/errors/db-error'
import { isSIEJobUnresolved, type SIEJobState } from './sie-job-contract'

/**
 * Whether a recent SIE import is still settling: its job is still writing
 * the imported verifikat, or the relink after it (lib/import/sie-post-import-sweep.ts),
 * the matcher that pairs bank rows with those verifikat, has not recorded a
 * finished receipt in sie_imports.bank_sweep (null before a claim,
 * `{ state: 'running' }` while claimed, `{ state: 'done' }` when finished).
 * Kept apart from the sweep so a light reader (the previous-system offer on
 * Transaktioner) can ask without loading the matcher.
 */

/**
 * How far back an unsettled import counts: the post-import sweep cron
 * retries completed imports with no finished receipt within this window.
 */
export const SIE_BANK_SWEEP_PENDING_WINDOW_MS = 24 * 60 * 60 * 1000

/** A receipt the post-import sweep has still to finish: none yet, or claimed. */
export function bankSweepUnfinished(receipt: { state?: string } | null | undefined): boolean {
  return !receipt || receipt.state === 'running'
}

/**
 * True while an import job of the company is still unresolved, or a completed
 * import has an unfinished relink, within the window. A job or receipt that
 * never finishes counts for a day at most. Throws on a failed read: an answer
 * would be a guess.
 */
export async function sieImportSettling(supabase: SupabaseClient, companyId: string): Promise<boolean> {
  const since = new Date(Date.now() - SIE_BANK_SWEEP_PENDING_WINDOW_MS).toISOString()
  const { data, error } = await supabase
    .from('sie_imports')
    .select('job_state, imported_at, bank_sweep')
    .eq('company_id', companyId)
    .eq('job_kind', 'import')
    .gte('updated_at', since)
  if (error) throw dbError(error, null)
  const rows = (data ?? []) as Array<{
    job_state: SIEJobState | null
    imported_at: string | null
    bank_sweep: { state?: string } | null
  }>
  return rows.some((row) => {
    if (!row.job_state) return false
    if (isSIEJobUnresolved(row.job_state)) return true
    return (
      row.job_state === 'completed' &&
      !!row.imported_at &&
      Date.parse(row.imported_at) >= Date.parse(since) &&
      bankSweepUnfinished(row.bank_sweep)
    )
  })
}
