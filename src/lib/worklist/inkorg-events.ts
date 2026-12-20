import { NEXT_STEP_GROUPS, type NextStepList, type NextStepPlace, type NextStepRow } from './next-step-list'
import { decisionCount, placeCounts, rowsByKey, stageOf } from './decision-inbox'

/**
 * What the Inkorg (the decision inbox, /att-gora) tells product analytics,
 * so a rollout can be judged on what people do with it: how big the list is
 * when it opens and how long it takes to load, which group they look at, the
 * rows they open and how each one ends (decided, moved to another group, or
 * left waiting), and the presses that deal with many rows at once.
 *
 * Counts, groups, kinds and seconds only: never a name, an amount, a text or
 * an id. The browser sends them (components/decision-inbox/track.ts), and
 * only where analytics runs.
 *
 * Pure: no client, no I/O, no React.
 */
export type InkorgEvent =
  /** The list loaded, or failed to: its size by group and how long it took. Once per page load. */
  | 'inkorg_viewed'
  /** The person switched to another group. */
  | 'inkorg_place_shown'
  | 'inkorg_row_opened'
  /** An opened row was closed: how it ended and how long it was open. */
  | 'inkorg_row_closed'
  /** Koppla's one press for the exact matches. */
  | 'inkorg_exact_pressed'
  /** A fold unfolded or folded, or its one way through pressed. */
  | 'inkorg_fold_pressed'
  /** The start step was shown, and how it was answered. */
  | 'inkorg_start_shown'
  | 'inkorg_start_answered'
  /** The next step (the shared rule with Hem, lib/worklist/hem-step.ts) was offered, and pressed. */
  | 'inkorg_step_shown'
  | 'inkorg_step_pressed'

export type InkorgEventProperties = Record<string, string | number | boolean | null>

/** How a row came to be opened: pressed in the list, stepped to, opened after the one before was decided, named by the address, or brought back. */
export type RowOpenedVia = 'list' | 'step' | 'next' | 'address' | 'back'

/** How an opened row ended: it left the list (decided), it waits in another group (moved), or it waits where it was (left). */
export type RowClosedOutcome = 'decided' | 'moved' | 'left'

/** An opened row as it stood when it opened. */
export interface OpenedRow {
  key: string
  place: NextStepPlace
  kind: string
  /** performance.now() when it opened. */
  at: number
}

/**
 * The list's size: every group's count as the menu shows it, På väg's, the
 * total the menu's Inkorg row shows (decisionCount), and how many folds.
 * Every group is named, an empty one with 0, so the events can be summed.
 */
export function listShape(list: NextStepList, proposalCount: number): InkorgEventProperties {
  const shape: InkorgEventProperties = { rows_total: decisionCount(list, proposalCount), folds: 0 }
  for (const place of [...NEXT_STEP_GROUPS, 'pa_vag'] as const) shape[`rows_${place}`] = 0
  for (const { place, count } of placeCounts(list, proposalCount)) shape[`rows_${place}`] = count
  shape.folds = [...list.groups.flatMap((entry) => entry.rows), ...list.onTheWay].filter((row) => row.subject.kind === 'fold').length
  return shape
}

/** What a row is, as its opened stage names it (a bank row, a document, a proposal...); a fold by its kind. */
export function rowKind(row: NextStepRow): string {
  if (row.subject.kind === 'fold') return `fold_${row.subject.fold.kind}`
  return stageOf(row)?.kind ?? row.subject.kind
}

/** How an opened row ended, from the list as it stands now. */
export function closedOutcome(opened: Pick<OpenedRow, 'key' | 'place'>, list: NextStepList): RowClosedOutcome {
  const now = rowsByKey(list).get(opened.key)
  if (!now) return 'decided'
  return now.place === opened.place ? 'left' : 'moved'
}

/** Whole seconds between two performance.now() readings, never below 0. */
export function secondsBetween(fromMs: number, toMs: number): number {
  return Math.max(0, Math.round((toMs - fromMs) / 1000))
}
