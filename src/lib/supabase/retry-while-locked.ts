/**
 * lock_not_available (SQLSTATE 55P03): a row lock taken NOWAIT that another
 * transaction holds right now. The refusal is a moment's, not a verdict: the
 * same write goes through once that transaction ends.
 *
 * The one writer of it that matters here is guard_sie_held_attachment
 * (latest definition in 20260913200705_sie_report_shared_observation.sql),
 * on document_attachments, transactions and transaction_voucher_links: a
 * link to an imported verifikat reads that verifikat's fiscal year row FOR
 * SHARE NOWAIT, and an SIE import in the same company holds the row for its
 * own transaction, a few seconds.
 *
 * A writer nobody waits on (the bank sweep, the underlag import) tries the
 * write again through retryWhileLocked, within a bound per run. A writer a
 * person or an agent waits on keeps the SQLSTATE on what it throws
 * (dbError), so the registry answers TRANSIENT_ERROR, retryable: half a
 * minute behind an import is too long for a request, and a loop over many
 * rows would multiply it.
 */
import { checkExecutionBudget, cutWhileRetrying, ExecutionBudgetExceeded, waitInExecutionBudget } from '@/lib/http/execution-budget'

/** lock_not_available: a NOWAIT row lock that another transaction holds. */
export const LOCK_NOT_AVAILABLE = '55P03'

/** True for a lock_not_available refusal: a PostgREST error, or one thrown with its code kept (dbError). */
export function isLockNotAvailable(error: unknown): boolean {
  return (error as { code?: unknown } | null | undefined)?.code === LOCK_NOT_AVAILABLE
}

/**
 * Waits before each new try of a write refused with lock_not_available.
 * Counted failed, a link left its verifikat without its file, or its bank
 * row, until a person did it again. About half a minute in all, then failed
 * as before, so a lock that does not free cannot hold a run.
 */
export const LOCKED_WRITE_RETRY_DELAYS_MS: readonly number[] = [1_000, 2_000, 4_000, 8_000, 16_000]

/**
 * Runs a write, and again after each of LOCKED_WRITE_RETRY_DELAYS_MS while
 * it throws lock_not_available (a PostgREST answer's error is thrown by the
 * write itself, with dbError). Inside a server slice, a wait that does not
 * fit the slice's hard stop, or a stillWanted read that ran past it, throws
 * ExecutionBudgetExceeded, for the caller to treat as a cut in flight. Its
 * cause is what the last try met.
 *
 * After each wait the write is tried again only while `stillWanted` says
 * so: the import that held the year may have changed what the write was
 * meant for (a re-sync reverses the verifikat it replaces). Otherwise the
 * lock's error stands, as it did before any wait.
 *
 * `mayWait`, asked before each wait, lets a caller that shares one budget of
 * tries across many writes (the bank sweep) refuse a wait it has no try left
 * for, instead of sleeping first and finding out after.
 *
 * `alsoWhile` names another failure that passes by itself, for a write that
 * may be repeated after one whose answer was lost: the underlag import finds
 * its own row again, so it also waits while a service is away (isOutage). A
 * stillWanted that throws it has not said yes: nothing is written, and the
 * next wait asks again.
 */
export async function retryWhileLocked<T>(
  write: () => Promise<T>,
  stillWanted: () => Promise<boolean>,
  mayWait: () => boolean = () => true,
  alsoWhile: (error: unknown) => boolean = () => false,
): Promise<T> {
  let met: unknown
  for (let attempt = 0; ; attempt++) {
    let wanted = true
    try {
      if (attempt > 0) {
        await waitInExecutionBudget(LOCKED_WRITE_RETRY_DELAYS_MS[attempt - 1])
        wanted = await stillWanted()
        // The read behind stillWanted may itself have run past the hard stop.
        if (wanted) checkExecutionBudget()
      }
      if (wanted) return await write()
    } catch (error) {
      if (error instanceof ExecutionBudgetExceeded) throw cutWhileRetrying(error, met)
      met = error
    }
    const passes = isLockNotAvailable(met) || alsoWhile(met)
    if (!wanted || !passes || attempt >= LOCKED_WRITE_RETRY_DELAYS_MS.length || !mayWait()) throw met
  }
}
