/**
 * The divider between the underlag and the form beside it
 * (components/bookkeeping/DocumentSplit): the share of the width the
 * document takes, as the person drags or steps it. Pure.
 *
 * The share is of the width the two columns divide, the gap between them
 * left out, which is how CSS grid shares fr tracks.
 */

/** Two fifths: the layout before the divider (2fr beside 3fr). */
export const DOCUMENT_SPLIT_DEFAULT = 0.4
export const DOCUMENT_SPLIT_MIN = 0.3
export const DOCUMENT_SPLIT_MAX = 0.7
/** One arrow key press. */
export const DOCUMENT_SPLIT_STEP = 0.02
/** A drag that ends this close to the default lands on it. */
const SNAP_DISTANCE = 0.015

/** Within the bounds, to a tenth of a percent; anything unreadable is the default. */
export function clampSplit(share: number): number {
  if (!Number.isFinite(share)) return DOCUMENT_SPLIT_DEFAULT
  const bounded = Math.min(DOCUMENT_SPLIT_MAX, Math.max(DOCUMENT_SPLIT_MIN, share))
  return Math.round(bounded * 1000) / 1000
}

/** A share close to the default is the default. */
export function snapSplit(share: number): number {
  return Math.abs(share - DOCUMENT_SPLIT_DEFAULT) <= SNAP_DISTANCE ? DOCUMENT_SPLIT_DEFAULT : share
}

/**
 * The share that puts the divider, the middle of the gap, under the pointer:
 * `pointerX` from the container's left edge, `width` the container's, `gap`
 * the space between the columns.
 */
export function splitAtPointer(pointerX: number, width: number, gap: number): number {
  const shared = width - gap
  if (!(shared > 0)) return DOCUMENT_SPLIT_DEFAULT
  return snapSplit(clampSplit((pointerX - gap / 2) / shared))
}

/** One arrow key press: -1 narrows the document, 1 widens it. */
export function stepSplit(share: number, direction: -1 | 1): number {
  return clampSplit(share + direction * DOCUMENT_SPLIT_STEP)
}

/** The stored share when it is one, else null (nothing stored, or a value from elsewhere). */
export function storedSplit(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  if (value < DOCUMENT_SPLIT_MIN || value > DOCUMENT_SPLIT_MAX) return null
  return value
}

/** The share as a whole percent, for aria-valuenow. */
export function splitPercent(share: number): number {
  return Math.round(share * 100)
}
