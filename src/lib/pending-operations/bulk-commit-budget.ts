/**
 * How long one bulk approval request (app/api/pending-operations/bulk-commit)
 * keeps starting proposals.
 *
 * The route commits one proposal after another and the platform kills it at
 * its maxDuration (300 s). A request killed mid-commit leaves the proposal it
 * had claimed in 'committing' with its side-effects unknown, and the person
 * waits for recover-stuck-committing.ts to settle it, often as 'unknown'. So
 * the route stops claiming new proposals once the budget is spent and answers
 * the rest as not started; the page sends those again in its next request.
 *
 * The budget leaves 120 s of the 300 s for the last proposal it started and
 * the work after the loop (the attest mails): twice the slowest single
 * approval known, a match_batch_allocate of MAX_BANK_ROW_SPLIT invoices
 * (lib/reconciliation/limits.ts).
 */
export const BULK_COMMIT_START_BUDGET_MS = 180_000

export interface StartBudget {
  /**
   * True when one more proposal may be claimed now. The first always may, so
   * every request moves the batch forward however slow the proposals are.
   */
  tryStart(): boolean
}

export function createStartBudget(
  budgetMs: number = BULK_COMMIT_START_BUDGET_MS,
  now: () => number = Date.now,
): StartBudget {
  const startedAt = now()
  let started = 0
  return {
    tryStart() {
      if (started > 0 && now() - startedAt >= budgetMs) return false
      started += 1
      return true
    },
  }
}
