/**
 * The divider between the underlag and the form beside it
 * (components/bookkeeping/DocumentSplit): the share of the width the
 * document takes, as the person drags or steps it. Pure.
 *
 * Until the person drags, the form takes the width its columns need
 * (FORM_AUTO_WIDTH) and the document everything else: a kontering line does
 * not read better wider, a document does, up to about A4 at print size. Once
 * dragged, the share is the person's on every screen.
 *
 * The share is of the width the two columns divide, the gap between them
 * left out, which is how CSS grid shares fr tracks.
 */

/** The form's width before anyone drags: what account, text, debit and credit need, and no more. */
export const FORM_AUTO_WIDTH = 'clamp(560px, 45%, 680px)'
/** The share an unreadable value falls back to. */
export const DOCUMENT_SPLIT_DEFAULT = 0.4
export const DOCUMENT_SPLIT_MIN = 0.3
export const DOCUMENT_SPLIT_MAX = 0.7
/** One arrow key press. */
export const DOCUMENT_SPLIT_STEP = 0.02

/** Within the bounds, to a tenth of a percent; anything unreadable is the default. */
export function clampSplit(share: number): number {
  if (!Number.isFinite(share)) return DOCUMENT_SPLIT_DEFAULT
  const bounded = Math.min(DOCUMENT_SPLIT_MAX, Math.max(DOCUMENT_SPLIT_MIN, share))
  return Math.round(bounded * 1000) / 1000
}

/**
 * The share that puts the divider, the middle of the gap, under the pointer:
 * `pointerX` from the container's left edge, `width` the container's, `gap`
 * the space between the columns.
 */
export function splitAtPointer(pointerX: number, width: number, gap: number): number {
  const shared = width - gap
  if (!(shared > 0)) return DOCUMENT_SPLIT_DEFAULT
  return clampSplit((pointerX - gap / 2) / shared)
}

/**
 * The share the document column has on screen (`documentWidth` of the
 * grid's `width`, the `gap` left out): where a drag or an arrow key starts
 * while the layout is the automatic one.
 */
export function measuredSplit(documentWidth: number, width: number, gap: number): number {
  const shared = width - gap
  if (!(shared > 0) || !(documentWidth >= 0)) return DOCUMENT_SPLIT_DEFAULT
  return clampSplit(documentWidth / shared)
}

/** One arrow key press: -1 narrows the document, 1 widens it. */
export function stepSplit(share: number, direction: -1 | 1): number {
  return clampSplit(share + direction * DOCUMENT_SPLIT_STEP)
}

/** The stored share when it is one, else null: nothing stored, the automatic layout chosen again (null), or a value from elsewhere. */
export function storedSplit(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  if (value < DOCUMENT_SPLIT_MIN || value > DOCUMENT_SPLIT_MAX) return null
  return value
}

/** The share as a whole percent, for aria-valuenow. */
export function splitPercent(share: number): number {
  return Math.round(share * 100)
}
