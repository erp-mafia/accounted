import { daysBetweenIso } from '@/lib/dates/iso'

// Apart from schemas.ts: the worklist reads this, and it reaches the browser without the Zod schemas.

/** Outside truth older than this is flagged stale on every read. */
export const STALE_AFTER_DAYS = 7

/**
 * Whether outside truth read at `syncedAt` (an ISO timestamp, its UTC date
 * counts) is too old to stand for the account on `today` (YYYY-MM-DD): never
 * read, older than STALE_AFTER_DAYS, or of an age that cannot be told.
 */
export function isOutsideTruthStale(syncedAt: string | null | undefined, today: string): boolean {
  if (!syncedAt) return true
  const age = daysBetweenIso(syncedAt.slice(0, 10), today)
  return !(age <= STALE_AFTER_DAYS)
}
