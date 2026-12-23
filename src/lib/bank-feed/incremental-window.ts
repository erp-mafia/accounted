/**
 * Which days an ordinary Open Payments read asks the bank for. Apart from
 * the runner (./feed.ts), which is server code, because the settings row
 * names the first of those days before an account is switched on again.
 */

import { accountReadAt } from '@/lib/bank-sync/balance-due'

export const INCREMENTAL_LOOKBACK_DAYS = 7
/** What a bank serves on an ordinary read when it does not say (Swedbank's transactionHistoryMaxDays). */
export const DEFAULT_TRANSACTION_HISTORY_MAX_DAYS = 88
export const MAX_INCREMENTAL_LOOKBACK_DAYS = DEFAULT_TRANSACTION_HISTORY_MAX_DAYS
/**
 * The most an ordinary read asks for, whatever the bank details say. PSD2
 * (RTS article 10a) guarantees 90 days without the person present, and a
 * bank may refuse more: Länsförsäkringar answers FORMAT_ERROR "Only 90 days
 * old transactions can be fetched without active session" although Open
 * Payments lists its transactionHistoryMaxDays as 180. One day of margin.
 */
export const UNATTENDED_MAX_LOOKBACK_DAYS = 89
export const DAY_MS = 24 * 60 * 60 * 1000

export interface SyncWindow {
  fromDate: string
  toDate: string
}

export function isoDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10)
}

/** How many days back an ordinary read may ask: what the bank lists (null when it does not say), never past UNATTENDED_MAX_LOOKBACK_DAYS. */
export function ordinaryHistoryDays(listed: number | null | undefined): number {
  return Math.min(UNATTENDED_MAX_LOOKBACK_DAYS, listed && listed > 0 ? listed : DEFAULT_TRANSACTION_HISTORY_MAX_DAYS)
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

/**
 * The same window for one account of the connection. One the last sync passed
 * by was off then and has been switched on since: it is asked for from where
 * it was last read (accountReadAt), so the days it was off come too, as far
 * back as the bank serves. By the connection's sync alone it got a week, and
 * a customer's payment from before that week stayed unseen.
 */
export function accountIncrementalWindow(connection: { last_synced_at: string | null }, balanceUpdatedAt: string | null | undefined, now: number, maxLookbackDays?: number): SyncWindow & { lookbackDays: number } {
  return incrementalWindow({ last_synced_at: accountReadAt({ syncedAt: connection.last_synced_at, balanceUpdatedAt }) }, now, maxLookbackDays)
}
