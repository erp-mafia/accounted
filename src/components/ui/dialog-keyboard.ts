/**
 * The keyboard path through a dialog (components/ui/dialog.tsx): where the
 * focus lands when it opens, and Enter in a dialog that is not a form. Plain
 * functions, so they are tested without a DOM or Radix.
 */
import { parseTypedDate } from './typed-date'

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

/** Input types a line of text or a figure is typed into. */
const TEXT_ENTRY_TYPES = new Set(['text', 'search', 'email', 'tel', 'url', 'number', 'password'])
/** The browser's own date and time fields: an Enter there may come mid-entry. */
const NATIVE_DATE_TYPES = new Set(['date', 'time', 'datetime-local', 'month', 'week'])

/** What shouldSubmitOnEnter reads of the element a key was pressed in. */
interface KeyTarget {
  tagName: string
  type?: string
  value?: string
  form?: unknown
  isContentEditable?: boolean
  getAttribute(name: string): string | null
  hasAttribute(name: string): boolean
}

/** What shouldSubmitOnEnter reads of a key event: a React keyboard event on the dialog fits. */
export interface EnterKeyEvent {
  key: string
  altKey: boolean
  ctrlKey: boolean
  metaKey: boolean
  shiftKey: boolean
  defaultPrevented: boolean
  nativeEvent: { isComposing?: boolean; keyCode?: number }
  target: EventTarget | null
  currentTarget: { contains(other: Node | null): boolean }
}

/**
 * Whether Enter in this element belongs to the element, not to the dialog:
 * a textarea (a new line), a select or a combobox (picking an option:
 * AccountCombobox and DimensionCombobox, which have no combobox role, carry
 * data-combobox), a link, an
 * editable region, a field of a form inside the dialog (that form's submit),
 * a browser date field, and the shared date field while its text is not yet
 * a settled date: its own Enter settles it (components/ui/typed-date.ts), and
 * the caller holds the date from before until the next render.
 */
function ownsEnter(element: KeyTarget): boolean {
  const tag = element.tagName
  if (tag === 'TEXTAREA' || tag === 'SELECT' || tag === 'A' || element.isContentEditable) return true
  if (element.getAttribute('role') === 'combobox' || element.hasAttribute('data-combobox')) return true
  const autocomplete = element.getAttribute('aria-autocomplete')
  if (autocomplete && autocomplete !== 'none') return true
  const popup = element.getAttribute('aria-haspopup')
  if (popup && popup !== 'false') return true
  if (element.form) return true
  if (tag !== 'INPUT') return false
  if (NATIVE_DATE_TYPES.has(element.type ?? '')) return true
  const text = element.value ?? ''
  return element.hasAttribute('data-date-field') && parseTypedDate(text) !== text
}

/**
 * Whether a keydown in a dialog that is not a <form> should press its
 * primary. Enter does in a one-line field; Ctrl or Cmd with Enter does from
 * anywhere in the dialog (a tab, a checkbox, a button). Never when the key
 * was handled already (a combobox picked an option), during IME
 * composition, with Shift or Alt, from an element that owns Enter
 * (ownsEnter), or from outside the dialog's own DOM: a portaled companion
 * (a combobox list, a help popover) or a nested dialog, whose keys reach the
 * dialog through React.
 */
export function shouldSubmitOnEnter(event: EnterKeyEvent): boolean {
  if (event.key !== 'Enter' || event.defaultPrevented || event.altKey || event.shiftKey) return false
  // 229 is the composing key code Safari and Android keyboards send with the Enter that ends a composition.
  if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return false
  const element = event.target as unknown as KeyTarget | null
  if (!element || typeof element.tagName !== 'string' || typeof element.getAttribute !== 'function') return false
  if (!event.currentTarget.contains(event.target as Node)) return false
  if (ownsEnter(element)) return false
  if (event.ctrlKey || event.metaKey) return true
  return element.tagName === 'INPUT' && TEXT_ENTRY_TYPES.has(element.type ?? 'text')
}

/**
 * onKeyDown for a dialog whose primary is a button, not a form submit: Enter
 * presses it (shouldSubmitOnEnter). `enabled` is the condition that enables
 * the primary, so a disabled or running primary stays inert; the Enter is
 * the dialog's either way and goes no further.
 */
export function submitOnEnter(
  event: EnterKeyEvent & { preventDefault(): void },
  submit: () => void,
  enabled: boolean,
): void {
  if (!shouldSubmitOnEnter(event)) return
  event.preventDefault()
  if (enabled) submit()
}
