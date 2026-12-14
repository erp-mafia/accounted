/**
 * The keyboard path through a dialog (components/ui/dialog.tsx): where the
 * focus lands when it opens. Plain functions, so they are tested without a
 * DOM or Radix.
 */

/** Marks the "?" that opens a help popover (components/ui/help-popover.tsx). */
export const HELP_TRIGGER_ATTRIBUTE = 'data-help-trigger'

/**
 * The order to try the dialog's tabbable elements in for the opening focus,
 * or null to leave it to Radix (focus the first). A dialog header carries
 * its help "?" right after the title (design convention 7), so it is the
 * first tabbable and Radix put the focus on it instead of the first field.
 * The help triggers move behind everything else: the first field (or button)
 * gets the focus, and a dialog with nothing but the "?" still focuses it.
 */
export function helpTriggersLast<T extends { hasAttribute(name: string): boolean }>(
  tabbables: readonly T[],
): T[] | null {
  const isHelp = (element: T) => element.hasAttribute(HELP_TRIGGER_ATTRIBUTE)
  if (!tabbables.some(isHelp)) return null
  return [...tabbables.filter((element) => !isHelp(element)), ...tabbables.filter(isHelp)]
}

/**
 * The elements Radix's FocusScope (@radix-ui/react-focus-scope 1.1)
 * considers for the opening focus, by its own rule: in document order,
 * tabIndex 0 or more, not disabled, not hidden, not a hidden input, and no
 * links.
 */
function tabbablesIn(container: HTMLElement): HTMLElement[] {
  const nodes: HTMLElement[] = []
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_ELEMENT, {
    acceptNode: (node) => {
      const element = node as HTMLElement & { disabled?: boolean; type?: string }
      const isHiddenInput = element.tagName === 'INPUT' && element.type === 'hidden'
      if (element.disabled || element.hidden || isHiddenInput) return NodeFilter.FILTER_SKIP
      return element.tabIndex >= 0 ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP
    },
  })
  while (walker.nextNode()) nodes.push(walker.currentNode as HTMLElement)
  return nodes.filter((element) => element.tagName !== 'A')
}

type Focusable = Pick<HTMLElement, 'focus' | 'tagName'> & { select?: () => void }

/**
 * Focuses the first candidate that takes the focus (one that is not shown
 * refuses it) and selects a text field's text, as Radix does; when none
 * takes it, the fallback (the dialog itself). Returns what got the focus.
 */
export function focusFirst(candidates: readonly Focusable[], fallback: Focusable): Focusable {
  const before = document.activeElement
  for (const candidate of candidates) {
    candidate.focus({ preventScroll: true })
    if (document.activeElement !== before) {
      if (candidate.tagName === 'INPUT' && typeof candidate.select === 'function') candidate.select()
      return candidate
    }
  }
  fallback.focus({ preventScroll: true })
  return fallback
}

/**
 * onOpenAutoFocus of every dialog: the focus skips the help "?" and lands on
 * the first field. Radix dispatches the event on the dialog content, so
 * currentTarget is the dialog; preventing it stops Radix's own choice. A
 * dialog without a help trigger is left to Radix, unchanged.
 */
export function focusPastHelpTrigger(event: Event): void {
  const container = event.currentTarget as HTMLElement | null
  if (!container?.querySelector(`[${HELP_TRIGGER_ATTRIBUTE}]`)) return
  const order = helpTriggersLast(tabbablesIn(container))
  if (!order) return
  event.preventDefault()
  focusFirst(order, container)
}
