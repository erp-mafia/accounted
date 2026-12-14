import type { ReactNode } from 'react'

/**
 * How long a toast stays before it leaves by itself.
 *
 * Every toast used to stay the Radix default of 5 s, and people working down
 * a list closed each "Godkänt" / "Bokfört" by hand to get the corner back.
 * A plain confirmation now leaves after 3 s, plus reading time for longer
 * text, and never stays longer than before. An error and a toast with a
 * button (undo, open, retry) never get less than the 5 s, and stay for the
 * same reading time when their text takes longer than that to read (an
 * error's reason plus its "Felreferens"), up to 15 s: only one toast shows
 * at a time, so a toast that leaves before it is read cannot be found again.
 * Text this function cannot measure keeps the 5 s. A call site that passes
 * its own `duration` is not affected (use-toast.tsx only asks here when none
 * is set).
 *
 * The timer pauses while the pointer is over the toast, while focus is
 * inside it, and while the window is in the background: Radix does that for
 * every duration, so a short toast can still be held for as long as needed.
 */

/**
 * The Radix default, and what every toast used before: the ceiling for a
 * plain confirmation, the floor for an error or a toast with a button.
 */
export const TOAST_DEFAULT_MS = 5000
/** Ceiling for an error or a toast with a button, however long its text. */
export const TOAST_MAX_MS = 15000
/** Floor for any toast: long enough to read a short confirmation. */
export const TOAST_MIN_MS = 3000
/** Text up to this length is read within the floor. */
const SHORT_TEXT_CHARS = 40
/** Extra time per character beyond that (about 20 characters a second). */
const MS_PER_EXTRA_CHAR = 50

export interface ToastDurationInput {
  variant?: string | null
  title?: ReactNode
  description?: ReactNode
  hasAction?: boolean
}

/**
 * Characters of plain text in a toast node, or null when it holds something
 * that is not plain text (an element, an object) and so cannot be measured.
 */
export function toastTextLength(node: ReactNode): number | null {
  if (node == null || typeof node === 'boolean') return 0
  if (typeof node === 'string') return node.trim().length
  if (typeof node === 'number') return String(node).length
  if (Array.isArray(node)) {
    let total = 0
    for (const child of node) {
      const length = toastTextLength(child as ReactNode)
      if (length === null) return null
      total += length
    }
    return total
  }
  return null
}

export function toastDurationMs({ variant, title, description, hasAction }: ToastDurationInput): number {
  const titleLength = toastTextLength(title)
  const descriptionLength = toastTextLength(description)
  if (titleLength === null || descriptionLength === null) return TOAST_DEFAULT_MS

  const extraChars = Math.max(0, titleLength + descriptionLength - SHORT_TEXT_CHARS)
  const readingMs = TOAST_MIN_MS + extraChars * MS_PER_EXTRA_CHAR
  if (variant === 'destructive' || hasAction) {
    return Math.min(TOAST_MAX_MS, Math.max(TOAST_DEFAULT_MS, readingMs))
  }
  return Math.min(TOAST_DEFAULT_MS, readingMs)
}
