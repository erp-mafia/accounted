/**
 * The Inkorg's line about the pages it took in: where the decision inbox is
 * switched on, Att bokföra, Att godkänna and Frågor leave the menu and their
 * rows are its groups (lib/env/att-gora-list-switch.ts). Someone who used
 * those pages is told once where they went, in a quiet line over the list
 * that they close; someone who joined after has nothing to unlearn.
 *
 * Pure: no client, no I/O.
 */

/** How long a person has been here before the line is worth showing: a newcomer never saw the old pages. */
export const MOVED_LINE_MIN_DAYS = 7

const DAY_MS = 86_400_000

/**
 * Whether the line shows: not closed yet, and the person has been here at
 * least MOVED_LINE_MIN_DAYS. `joinedAt` is when their preferences row was
 * made (user_preferences.created_at, written at sign-up); unknown, the line
 * stays away rather than greet a newcomer with a change.
 */
export function movedHereLineDue({ joinedAt, seenAt, now }: { joinedAt: string | null; seenAt: string | null; now: Date }): boolean {
  if (seenAt) return false
  const joined = joinedAt ? Date.parse(joinedAt) : Number.NaN
  if (Number.isNaN(joined)) return false
  return now.getTime() - joined >= MOVED_LINE_MIN_DAYS * DAY_MS
}
