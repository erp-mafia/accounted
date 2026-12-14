import type { SupabaseClient } from '@supabase/supabase-js'

/**
 * When the bank sweep after a completed SIE import still has to run
 * (lib/import/sie-post-import-sweep.ts): the rule the worker cron nominates by
 * and the one a reader waits on, in one place. Beside migration-coverage-end.ts
 * in the ledger, so a block that asks (the previous-system rows) need not
 * import the import block.
 */

/** How far back a completed import with no finished receipt counts as pending. */
export const PENDING_WINDOW_MS = 24 * 60 * 60 * 1000

/**
 * Whether an import's bank sweep receipt (sie_imports.bank_sweep) says the
 * sweep is still to run: no receipt yet, or a claim not recorded as done. A
 * last failed attempt stays 'running' for good, so the window above bounds it.
 */
export function isBankSweepPending(receipt: { state?: string } | null | undefined): boolean {
  return !receipt || receipt.state === 'running'
}

/**
 * Whether a completed import of the company still waits for its bank sweep:
 * the rows runPendingSIEBankSweeps nominates, for one company. Until the sweep
 * has run, every bank row it will pair with an imported verifikat still reads
 * as open. Throws on a failed read: a caller deciding on the rows would guess.
 */
export async function hasPendingSIEBankSweep(supabase: SupabaseClient, companyId: string): Promise<boolean> {
  const since = new Date(Date.now() - PENDING_WINDOW_MS).toISOString()
  const { data, error } = await supabase
    .from('sie_imports')
    .select('bank_sweep')
    .eq('company_id', companyId)
    .eq('job_state', 'completed')
    .eq('job_kind', 'import')
    // A mailed SIE file's sweep pairs only its own accounts and days, after
    // the migrated books' end as a rule: a register mailing every day would
    // hold the previous-system rows back each day it sweeps.
    .eq('mailed_file', false)
    .gte('imported_at', since)
  if (error) throw new Error(`sie_imports read failed: ${error.message}`)
  return ((data ?? []) as Array<{ bank_sweep: { state?: string } | null }>).some((row) => isBankSweepPending(row.bank_sweep))
}
