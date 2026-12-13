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
 * A bulk approval arms the same way, with its summary open above the button
 * (what the selection posts, to which accounts): that is read, so its arming
 * holds until the person presses again or cancels (SECOND_PRESS_HELD).
 *
 * Pure: the component keeps the state and the clock.
 */

export const SECOND_PRESS_MIN_MS = 600
export const SECOND_PRESS_WINDOW_MS = 5000
/** The window of an arming that holds until it is pressed again or cancelled. */
export const SECOND_PRESS_HELD = Number.POSITIVE_INFINITY

export interface SecondPressState {
  /** When the button was armed, in ms; null when it is not armed. */
  armedAt: number | null
}

export const SECOND_PRESS_IDLE: SecondPressState = { armedAt: null }

/** Whether the button is armed at `now`, for an arming that lasts `windowMs`. */
export function isArmed(state: SecondPressState, now: number, windowMs: number = SECOND_PRESS_WINDOW_MS): boolean {
  return state.armedAt !== null && now - state.armedAt <= windowMs
}

/** A press at `now`: the next state, and whether this press approves. */
export function pressSecond(
  state: SecondPressState,
  now: number,
  windowMs: number = SECOND_PRESS_WINDOW_MS,
): { state: SecondPressState; approve: boolean } {
  if (!isArmed(state, now, windowMs)) return { state: { armedAt: now }, approve: false }
  if (now - (state.armedAt as number) < SECOND_PRESS_MIN_MS) return { state, approve: false }
  return { state: SECOND_PRESS_IDLE, approve: true }
}
