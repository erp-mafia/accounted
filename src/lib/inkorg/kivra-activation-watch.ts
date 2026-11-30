/**
 * Watching a Kivra connection while the person activates Accounted at Kivra.
 *
 * Connecting opens Kivra's activation page in a new tab and leaves the row
 * waiting (receive_state 'pending'). The activation reaches Accounted as
 * Kivra's webhook or a lookup by organisationsnummer, never in the tab the
 * person left, so the row asks again by itself:
 *
 *   - it reads its own state (our database, no call to Kivra) on a schedule
 *     that starts quick and slows down: the webhook usually lands within
 *     seconds of the activation;
 *   - each time the person comes back to the tab it asks Kivra once (the
 *     sync route's lookup), at most once per KIVRA_RETURN_ASK_GAP_MS.
 *
 * A row that turns from waiting to active while it is on screen plays the
 * connect moment. A connection that has waited longer than
 * KIVRA_PENDING_NOTICE_AFTER_MS is one the person left half done: Hem says so.
 */

/** Reads of the row's own state this often, for the first KIVRA_WATCH_FAST_FOR_MS. */
export const KIVRA_WATCH_FAST_MS = 4_000
export const KIVRA_WATCH_FAST_FOR_MS = 3 * 60_000
/** Then this often, until KIVRA_WATCH_MAX_MS; after that the row waits for a click. */
export const KIVRA_WATCH_SLOW_MS = 15_000
export const KIVRA_WATCH_MAX_MS = 10 * 60_000
/** At most one question to Kivra per this gap, however often the person switches tabs. */
export const KIVRA_RETURN_ASK_GAP_MS = 15_000
/** A connection still waiting this long after it was started is left half done. */
export const KIVRA_PENDING_NOTICE_AFTER_MS = 60 * 60_000

/** The wait before the next read, `elapsedMs` after the watch started; null once the watch is over. */
export function kivraWatchDelay(elapsedMs: number): number | null {
  if (!Number.isFinite(elapsedMs) || elapsedMs < 0) return KIVRA_WATCH_FAST_MS
  if (elapsedMs >= KIVRA_WATCH_MAX_MS) return null
  return elapsedMs < KIVRA_WATCH_FAST_FOR_MS ? KIVRA_WATCH_FAST_MS : KIVRA_WATCH_SLOW_MS
}

/** Whether a return to the tab may ask Kivra now: never asked, or the last question is old enough. */
export function kivraReturnAskDue(lastAskAt: number | null, now: number): boolean {
  return lastAskAt === null || now - lastAskAt >= KIVRA_RETURN_ASK_GAP_MS
}

/** Whether the row just turned from waiting to read: the moment plays on exactly this change. */
export function kivraJustActivated(previous: string | null | undefined, next: string | null | undefined): boolean {
  return previous === 'pending' && next === 'active'
}

/**
 * Whether a waiting connection has waited long enough to be named on Hem:
 * started (`since`, ISO) at least KIVRA_PENDING_NOTICE_AFTER_MS before `now`.
 * An unreadable time is not old enough: the notice errs on staying quiet
 * while the person may still be at Kivra.
 */
export function kivraPendingLongEnough(since: string | null | undefined, now: Date): boolean {
  if (!since) return false
  const started = Date.parse(since)
  if (Number.isNaN(started)) return false
  return now.getTime() - started >= KIVRA_PENDING_NOTICE_AFTER_MS
}
