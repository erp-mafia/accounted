/**
 * How Bankrader asks POST /api/transactions/suggest-categories for the
 * suggestions of the rows it shows: a batch at a time, each row once, and
 * only as far down the list as the person has come. One call reads a fixed
 * set of tables whatever the batch holds, so a backlog of thousands of rows
 * is asked for as it is scrolled to, never all at once.
 */

/** The most rows one call answers for: the route reads no more than these. */
export const SUGGESTION_BATCH_SIZE = 50

/** How many rows from the top are asked for before any scroll: the first screen and a batch beyond it. */
export const SUGGESTION_FIRST_REACH = 2 * SUGGESTION_BATCH_SIZE

/** Where the rows near the person start: the last SUGGESTION_FIRST_REACH rows of the reach. */
function nearFrom(reach: number): number {
  return Math.max(0, reach - SUGGESTION_FIRST_REACH)
}

/**
 * The asked set after a booking that made a verifikat: the rows near the
 * person (the last SUGGESTION_FIRST_REACH rows of the reach) are forgotten,
 * so they are asked for once more and a counterpart the booking taught
 * reaches them. The same set when none of them had been asked for.
 */
export function forgetNearSuggestions(
  asked: ReadonlySet<string>,
  shownIds: readonly string[],
  reach: number,
): ReadonlySet<string> {
  const near = shownIds.slice(nearFrom(reach), reach).filter((id) => asked.has(id))
  if (near.length === 0) return asked
  const next = new Set(asked)
  for (const id of near) next.delete(id)
  return next
}

/**
 * The next batch to ask for: rows within `reach` of the top of the list that
 * have not been asked for yet, in the order the list shows them. The rows the
 * reach took in last come first, since that is where the person is (after a
 * jump down the list, or a link to a row far down), then the rows above them.
 *
 * A batch short of SUGGESTION_BATCH_SIZE is asked for only when no more rows
 * can join it (the reach covers the end of the list) or it holds a row above
 * the reach's last batch, where the person is. Otherwise it waits for the
 * reach to move: a booking that shifts one row into the far end of the reach,
 * below the screen, does not cost a call of its own.
 */
export function nextSuggestionBatch(
  shownIds: readonly string[],
  asked: ReadonlySet<string>,
  reach: number,
): string[] {
  const from = nearFrom(reach)
  const batch: string[] = []
  for (const id of [...shownIds.slice(from, reach), ...shownIds.slice(0, from)]) {
    if (asked.has(id)) continue
    batch.push(id)
    if (batch.length === SUGGESTION_BATCH_SIZE) break
  }
  if (batch.length < SUGGESTION_BATCH_SIZE && shownIds.length > reach) {
    const upToPerson = new Set(shownIds.slice(0, Math.max(0, reach - SUGGESTION_BATCH_SIZE)))
    if (!batch.some((id) => upToPerson.has(id))) return []
  }
  return batch
}

/**
 * The row whose arrival on screen moves the reach a batch further: the first
 * row of the reach's last batch, so the next batch is asked for while a whole
 * batch of answered rows still lies ahead of the person. Null when the reach
 * already covers the list.
 */
export function suggestionReachMarker(shownIds: readonly string[], reach: number): string | null {
  if (shownIds.length <= reach) return null
  return shownIds[Math.max(0, reach - SUGGESTION_BATCH_SIZE)] ?? null
}

/**
 * The reach once the person has scrolled: a batch further for every marker
 * that is on screen or above it, so a jump down the list moves the reach in
 * one step instead of a batch a frame.
 */
export function advanceSuggestionReach(
  shownIds: readonly string[],
  reach: number,
  reached: (rowId: string) => boolean,
): number {
  let next = reach
  for (
    let marker = suggestionReachMarker(shownIds, next);
    marker !== null && reached(marker);
    marker = suggestionReachMarker(shownIds, next)
  ) {
    next += SUGGESTION_BATCH_SIZE
  }
  return next
}
