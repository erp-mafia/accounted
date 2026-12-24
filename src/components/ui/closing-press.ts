import type { MouseEvent } from 'react'

/**
 * A dialog stays on screen while it fades out, and by then its buttons can be
 * pressed again: the action has its answer. A second press in that moment ran
 * the action once more, so one confirm could create two of a thing.
 *
 * The onClickCapture of a Radix dialog's content: no press counts on a panel
 * that is on its way out. Enter and Space on a button, and Enter in a field of
 * a form, arrive here as clicks too.
 */
export function dropPressWhileClosing(event: MouseEvent<HTMLElement>): void {
  if (event.currentTarget.dataset.state !== 'closed') return
  event.preventDefault()
  event.stopPropagation()
}
