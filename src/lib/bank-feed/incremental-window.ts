/**
 * Which days an ordinary Open Payments read asks the bank for. Apart from
 * the runner (./feed.ts), which is server code, because the settings row
 * names the first of those days before an account is switched on again.
 */

export const INCREMENTAL_LOOKBACK_DAYS = 7
/** What a bank serves on an ordinary read when it does not say (Swedbank's transactionHistoryMaxDays). */
export const DEFAULT_TRANSACTION_HISTORY_MAX_DAYS = 88
export const MAX_INCREMENTAL_LOOKBACK_DAYS = DEFAULT_TRANSACTION_HISTORY_MAX_DAYS
export const DAY_MS = 24 * 60 * 60 * 1000

export interface SyncWindow {
  fromDate: string
  toDate: string
}

export function isoDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10)
}

/** The incremental window: the gap since the last success plus a day of overlap, between a week and what the bank serves (88 days unless it says). */
export function incrementalWindow(connection: { last_synced_at: string | null }, now: number, maxLookbackDays: number = MAX_INCREMENTAL_LOOKBACK_DAYS): SyncWindow & { lookbackDays: number } {
  const syncedAt = connection.last_synced_at ? new Date(connection.last_synced_at).getTime() : Number.NaN
  const cap = Math.max(1, maxLookbackDays)
  const lookbackDays = Number.isFinite(syncedAt)
    ? Math.min(cap, Math.max(Math.min(INCREMENTAL_LOOKBACK_DAYS, cap), Math.ceil(Math.max(0, now - syncedAt) / DAY_MS) + 1))
    : Math.min(INCREMENTAL_LOOKBACK_DAYS, cap)
  return { fromDate: isoDay(now - lookbackDays * DAY_MS), toDate: isoDay(now), lookbackDays }
}
