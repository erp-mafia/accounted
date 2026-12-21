/**
 * After a bank sync whose window a completed SIE import already covers, link
 * the new rows to the verifikat that already describe them. Shared by both
 * aggregators' runners (Enable Banking's run-connection-sync and Open
 * Payments' bank-feed), so an imported history never lands as unhandled rows
 * on one aggregator while the other matches it (crm#1282).
 *
 *   - Only the ledger accounts the sync fetched, each in its own cash-account
 *     scope, never the pooled form that can cross-link accounts (#1290).
 *   - From the oldest date the bank returned when it over-returned history:
 *     rows older than the requested window were ingested too.
 *   - The summary is stamped on the connection (last_sie_sweep) so the UI can
 *     say "Vi matchade X av Y" and the review surface knows what to granska.
 *   - First, a fetched account the books keep on another ledger account than
 *     it got is moved there when that is sure (lib/bank-sync/ledger-from-books.ts);
 *     the sweep then covers the moved accounts' whole history, since the
 *     rows earlier syncs stored were swept on the wrong ledger account.
 *
 * Non-critical for the sync: a failure leaves the rows for manual review and
 * counts 0. A later sync sweeps only the rows it imports, so a sweep that did
 * not finish (it threw, an account or a link failed, or a bank account was not
 * moved onto the books' ledger account) is handed to the retry of the covering
 * SIE import's own sweep (reopenSIEBankSweep), which sweeps the whole history
 * within that import's five attempts. It stays an error: until then those rows
 * sit unhandled next to the verifikat that already book them, which invites
 * booking them twice.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { createLogger } from '@/lib/logger'
import {
  runUnattendedReconciliationSweep,
  toSweepSummary,
} from '@/lib/reconciliation/unattended-sweep'
import { reopenSIEBankSweep } from '@/lib/bookkeeping/sie-bank-sweep-pending'
import { ledgerAccountsAfterMoves, moveBankAccountsToBooksLedgers } from './ledger-from-books'

const errorLog = createLogger('bank-sync/post-sync-sweep')

export interface PostSyncSweepLog {
  info: (message: string, meta?: Record<string, unknown>) => void
  warn: (message: string, meta?: Record<string, unknown>) => void
}

export interface PostSyncSweepInput {
  companyId: string
  userId: string
  connectionId: string
  ledgerAccounts: Array<string | null | undefined>
  fromDate: string
  toDate: string
  /** Oldest booking date the bank returned, when it said. */
  returnedMin: string | null
  /** The completed SIE import that covers the window, when the overlap check found one: it retries a sweep that did not finish. */
  sieImportId?: string | null
  log: PostSyncSweepLog
}

/** Returns the number of rows linked to existing verifikat. */
export async function sweepAfterOverlappingSync(
  supabase: SupabaseClient,
  input: PostSyncSweepInput,
): Promise<number> {
  const { companyId, userId, connectionId, toDate, log } = input
  const sweepFrom = input.returnedMin && input.returnedMin < input.fromDate ? input.returnedMin : input.fromDate
  const ledgerAccounts = Array.from(
    new Set(input.ledgerAccounts.filter((l): l is string => typeof l === 'string' && l.length > 0)),
  )
  try {
    const { moves, stopped } = await moveBankAccountsToBooksLedgers(supabase, { companyId, userId, connectionId })
    const window = moves.length > 0 ? {} : { dateFrom: sweepFrom, dateTo: toDate }
    const sweep = await runUnattendedReconciliationSweep(supabase, companyId, userId, {
      ...window,
      ledgerAccounts: ledgerAccountsAfterMoves(ledgerAccounts, moves),
    })
    const { error: stampError } = await supabase
      .from('bank_connections')
      .update({ last_sie_sweep: toSweepSummary(sweep, window) })
      .eq('id', connectionId)
    if (stampError) errorLog.error('Post-sync reconciliation summary not stamped', { connectionId, companyId, code: stampError.code, message: stampError.message })
    if (sweep.applied > 0 || sweep.skippedBelowThreshold > 0) {
      log.info('Post-sync reconciliation linked imported rows to existing verifikat', {
        connectionId,
        ledgerMoves: moves.length,
        applied: sweep.applied,
        skippedBelowThreshold: sweep.skippedBelowThreshold,
        accounts: sweep.accounts.map((a) => ({
          accountNumber: a.accountNumber,
          applied: a.applied,
          skippedBelowThreshold: a.skippedBelowThreshold,
        })),
      })
    }
    if (sweep.errors > 0 || stopped) {
      const retried = await reopenSIEBankSweep(companyId, input.sieImportId)
      // Retried, it is in hand; not, the rows stay beside their verifikat: an error.
      errorLog[retried ? 'warn' : 'error']('Post-sync reconciliation sweep did not finish', {
        connectionId,
        companyId,
        errors: sweep.errors,
        failedAccounts: sweep.failedAccounts,
        ledgerMoveStopped: stopped,
        retried,
      })
    }
    return sweep.applied
  } catch (sweepError) {
    errorLog.error('Post-sync reconciliation sweep failed', {
      connectionId,
      companyId,
      message: sweepError instanceof Error ? sweepError.message : String(sweepError),
      retried: await reopenSIEBankSweep(companyId, input.sieImportId),
    })
    return 0
  }
}
