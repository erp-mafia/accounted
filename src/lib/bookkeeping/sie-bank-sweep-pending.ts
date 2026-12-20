import type { SupabaseClient } from '@supabase/supabase-js'
import { createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { createLogger } from '@/lib/logger'

const log = createLogger('sie-bank-sweep-pending')

/**
 * When the bank sweep after a completed SIE import still has to run
 * (lib/import/sie-post-import-sweep.ts): the rule the worker cron nominates by
 * and the one a reader waits on, in one place. Beside migration-coverage-end.ts
 * in the ledger, so a block that asks (the previous-system rows) need not
 * import the import block.
 */

/** How far back a completed import with no finished receipt counts as pending. */
export const PENDING_WINDOW_MS = 24 * 60 * 60 * 1000

/** The receipt sie_imports.bank_sweep, as far as these rules read it. */
export interface BankSweepReceipt {
  state?: string
  started_at?: string
  attempt?: number
}

/**
 * Whether an import's bank sweep receipt (sie_imports.bank_sweep) says the
 * sweep is still to run: no receipt yet, or a claim not recorded as done. A
 * last failed attempt stays 'running' for good, so the window below bounds it.
 */
export function isBankSweepPending(receipt: BankSweepReceipt | null | undefined): boolean {
  return !receipt || receipt.state === 'running'
}

/**
 * Whether an import's sweep is due now: still to run, and imported within the
 * window, or claimed or reopened within it (reopenSIEBankSweep hands a later
 * bank sweep to an import of any age). The listing reads rows updated within
 * the window: every import and every claim or reopen updates its row.
 */
export function isBankSweepDue(
  row: { imported_at?: string | null; bank_sweep?: BankSweepReceipt | null },
  since: string,
): boolean {
  if (!isBankSweepPending(row.bank_sweep)) return false
  const from = Date.parse(since)
  const at = (value: string | null | undefined) => (value ? Date.parse(value) : Number.NaN)
  return at(row.imported_at) >= from || at(row.bank_sweep?.started_at) >= from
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
    .select('imported_at, bank_sweep')
    .eq('company_id', companyId)
    .eq('job_state', 'completed')
    .eq('job_kind', 'import')
    // A mailed SIE file's sweep pairs only its own accounts and days, after
    // the migrated books' end as a rule: a register mailing every day would
    // hold the previous-system rows back each day it sweeps.
    .eq('mailed_file', false)
    .gte('updated_at', since)
  if (error) throw new Error(`sie_imports read failed: ${error.message}`)
  return ((data ?? []) as Array<{ imported_at: string | null; bank_sweep: BankSweepReceipt | null }>).some((row) => isBankSweepDue(row, since))
}

/**
 * A bank sweep after a bank sync or a bank file import that did not finish
 * (it threw, or its result has errors, or a bank account was not moved onto
 * the books' ledger account) is handed to the retry of the sweep of the
 * completed SIE import that covers its window: the receipt is reopened
 * (reopen_sie_import_bank_sweep), and the worker cron claims it after ten
 * minutes and sweeps the whole history, within the import's five attempts.
 * True when the retry is set; false without an import, with no attempt left,
 * while its own sweep still runs, or when the call failed. Never throws.
 */
export async function reopenSIEBankSweep(companyId: string, importId: string | null | undefined): Promise<boolean> {
  if (!importId) return false
  try {
    // service_role only, as the claim: a sync or a file import may run on the person's own client.
    const { data, error } = await createServiceClientNoCookies().rpc('reopen_sie_import_bank_sweep', {
      p_company_id: companyId,
      p_import_id: importId,
    })
    if (error) throw new Error(error.message)
    return data === true
  } catch (err) {
    // The caller logs the unfinished sweep with retried: false.
    log.warn('bank sweep could not be handed to the import retry', {
      companyId,
      importId,
      message: err instanceof Error ? err.message : String(err),
    })
    return false
  }
}
