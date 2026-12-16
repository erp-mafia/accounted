/**
 * The Nyehandel panel's server calls, each with one outcome: never a throw,
 * one toast sentence per press (lib/browser/panel-request and
 * lib/feed-sync/sync-outcome hold the shared doctrine).
 */
import { panelRequest, type PanelRequestOptions, type PanelRequestResult } from '@/lib/browser/panel-request'
import { feedSyncOutcome, type FeedSyncOutcome, type FeedSyncPayload } from '@/lib/feed-sync/sync-outcome'

/** Status, switch and disconnect. */
const ACTION_TIMEOUT_MS = 15_000
/** Connecting asks Nyehandel twice, with retries (VERIFY_BUDGET_MS in api-routes). */
export const NYEHANDEL_CONNECT_TIMEOUT_MS = 120_000
/** The route's own ceiling (300 s) and a margin: the server goes on if we stop waiting. */
export const NYEHANDEL_SYNC_TIMEOUT_MS = 310_000

export function nyehandelRequest<T>(options: PanelRequestOptions): Promise<PanelRequestResult<T>> {
  return panelRequest<T>({ timeoutMs: ACTION_TIMEOUT_MS, ...options })
}

/** The sync's summary (NyehandelSyncSummary) as the one sentence the person gets. */
export function syncSummary(payload: FeedSyncPayload | null): FeedSyncOutcome {
  return feedSyncOutcome(payload, { importedField: 'inserted', extraCounts: ['vatUnclear'] })
}

/** How many orders came in without a VAT split, for the sentence after the counts. */
export function vatUnclearCount(outcome: FeedSyncOutcome): number {
  return 'values' in outcome ? outcome.values.vatUnclear : 0
}
