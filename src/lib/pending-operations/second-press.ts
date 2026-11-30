/**
 * The second press that approves a proposal which cannot be undone (a high
 * risk proposal: a verifikat, a storno, a filing). The first press arms the
 * button in place and says what it cannot undo; a second press on the same
 * button approves. It replaces a confirmation dialog, so the person's hand and
 * eyes stay where they were.
 *
 * Two guards make the second press a decision and not a reflex:
 * - a press sooner than SECOND_PRESS_MIN_MS after arming is ignored, so a
 *   double click (or a key held down) cannot approve;
 * - the arming lapses after SECOND_PRESS_WINDOW_MS, so a press much later
 *   arms again instead of approving.
 *
 * Pure: the component keeps the state and the clock.
 */

export const SECOND_PRESS_MIN_MS = 600
export const SECOND_PRESS_WINDOW_MS = 5000

export interface SecondPressState {
  /** When the button was armed, in ms; null when it is not armed. */
  armedAt: number | null
}

export const SECOND_PRESS_IDLE: SecondPressState = { armedAt: null }

/** Whether the button is armed at `now`. */
export function isArmed(state: SecondPressState, now: number): boolean {
  return state.armedAt !== null && now - state.armedAt <= SECOND_PRESS_WINDOW_MS
}

/** A press at `now`: the next state, and whether this press approves. */
export function pressSecond(state: SecondPressState, now: number): { state: SecondPressState; approve: boolean } {
  if (!isArmed(state, now)) return { state: { armedAt: now }, approve: false }
  if (now - (state.armedAt as number) < SECOND_PRESS_MIN_MS) return { state, approve: false }
  return { state: SECOND_PRESS_IDLE, approve: true }
}
