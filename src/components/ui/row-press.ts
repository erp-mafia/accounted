import type { MouseEvent as ReactMouseEvent } from 'react'

/** What in a row answers a press on its own, so the row leaves the press to it. */
const ROW_CONTROLS = 'a, button, input, select, textarea, label, summary, [role="button"], [role="checkbox"], [role="menuitem"], [role="link"]'

/**
 * A list row that opens something is pressed anywhere on it through its own
 * link: the <tr> takes `onClick={pressRowLink}` and `cursor-pointer`, and the
 * link or button that names the row takes `data-row-link` and stays the
 * row's one tab stop.
 *
 * Never a link stretched over the row with `after:absolute after:inset-0` on
 * a `relative` <tr>: Safari ignores position: relative on a table row
 * (bugs.webkit.org 240961 and 291407), so every row's ::after covers the
 * whole list and the last row takes every press.
 *
 * A press is left alone when it is not a plain one (a modifier key, another
 * button), when it lands on another control in the row, when it comes from a
 * dialog or menu the row opened (React bubbles a portal's events through the
 * row, the DOM does not hold them), and when it ends a drag that selected text.
 */
export function pressRowLink(event: ReactMouseEvent<HTMLElement>): void {
  if (event.defaultPrevented || event.button !== 0) return
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
  const row = event.currentTarget
  const target = event.target as Element
  if (!row.contains(target)) return
  const control = target.closest(ROW_CONTROLS)
  if (control && row.contains(control)) return
  const selection = row.ownerDocument.getSelection()
  if (selection && !selection.isCollapsed) return
  row.querySelector<HTMLElement>('[data-row-link]')?.click()
}
