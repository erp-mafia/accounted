/**
 * The keyboard path through a dialog (components/ui/dialog.tsx): where the
 * focus lands when it opens, and Enter in a dialog that is not a form. Plain
 * functions, so they are tested without a DOM or Radix.
 */
import { parseTypedDate } from './typed-date'

/** Marks the "?" that opens a help popover (components/ui/help-popover.tsx). */
export const HELP_TRIGGER_ATTRIBUTE = 'data-help-trigger'

/** Input types a line of text or a figure is typed into. */
const TEXT_ENTRY_TYPES = new Set(['text', 'search', 'email', 'tel', 'url', 'number', 'password'])
/** The browser's own date and time fields: an Enter there may come mid-entry. */
const NATIVE_DATE_TYPES = new Set(['date', 'time', 'datetime-local', 'month', 'week'])

/** What openingField reads of a tabbable element. */
export interface OpeningCandidate {
  tagName: string
  type?: string
  disabled?: boolean
  hasAttribute(name: string): boolean
  getAttribute(name: string): string | null
}

/**
 * A field the opening focus may move onto: a text-like input, a textarea, a
 * select or a combobox. Never a button, a tab, a link, a checkbox, a switch
 * or a radio.
 */
function isField(element: OpeningCandidate): boolean {
  const tag = element.tagName
  if (tag === 'TEXTAREA' || tag === 'SELECT') return true
  if (element.getAttribute('role') === 'combobox' || element.hasAttribute('data-combobox')) return true
  return tag === 'INPUT' && TEXT_ENTRY_TYPES.has(element.type ?? 'text')
}

/**
 * Where the opening focus goes instead of Radix's choice, or null to leave
 * Radix's choice exactly as it is. Radix focuses the first tabbable, and in a
 * dialog with a help "?" after its title (design convention 7) that is the
 * "?". Only then, and only when the next shown, enabled tabbable after it is
 * a field, the focus starts in that field. When the next one is a button, a
 * tab or a checkbox the "?" keeps the focus: a dialog never opens on an
 * action, where a stray Enter or Space would press it. On a touch device
 * nothing moves (`coarsePointer`): a focused field raises a phone's keyboard
 * over a dialog that used to open calmly.
 */
export function openingField<T extends OpeningCandidate>(
  tabbables: readonly T[],
  { shown, coarsePointer }: { shown: (element: T) => boolean; coarsePointer: boolean },
): T | null {
  if (coarsePointer) return null
  const candidates = tabbables.filter((element) => !element.disabled && shown(element))
  if (!candidates[0]?.hasAttribute(HELP_TRIGGER_ATTRIBUTE)) return null
  const next = candidates.find((element) => !element.hasAttribute(HELP_TRIGGER_ATTRIBUTE))
  return next && isField(next) ? next : null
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

/** Whether the primary pointer is a finger (a phone, a tablet). */
function primaryPointerIsCoarse(): boolean {
  return typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches
}

/** Shown on screen, by the check Radix uses for a focus scope's edges. */
function isShown(element: HTMLElement, container: HTMLElement): boolean {
  if (typeof element.checkVisibility === 'function') return element.checkVisibility({ checkVisibilityCSS: true })
  if (getComputedStyle(element).visibility === 'hidden') return false
  for (let node: HTMLElement | null = element; node && node !== container; node = node.parentElement) {
    if (getComputedStyle(node).display === 'none') return false
  }
  return true
}

/**
 * onOpenAutoFocus of every dialog: when Radix would open on the help "?" and
 * a field follows it, the focus starts in the field, its text selected as
 * Radix selects a first field's (openingField). Radix dispatches the event on
 * the dialog content, so currentTarget is the dialog; preventing it stops
 * Radix's own choice. Every other dialog is left to Radix, unchanged.
 */
export function focusPastHelpTrigger(event: Event): void {
  const container = event.currentTarget as HTMLElement | null
  if (!container || !container.querySelector(`[${HELP_TRIGGER_ATTRIBUTE}]`)) return
  const field = openingField(tabbablesIn(container), {
    shown: (element) => isShown(element, container),
    coarsePointer: primaryPointerIsCoarse(),
  })
  if (!field) return
  field.focus({ preventScroll: true })
  // A field that refused the focus leaves Radix's choice in place.
  if (document.activeElement !== field) return
  event.preventDefault()
  if (field instanceof HTMLInputElement) field.select()
}

/** What shouldSubmitOnEnter reads of the element a key was pressed in. */
interface KeyTarget {
  tagName: string
  type?: string
  value?: string
  form?: unknown
  isContentEditable?: boolean
  getAttribute(name: string): string | null
  hasAttribute(name: string): boolean
  closest(selector: string): unknown
}

/**
 * Marks the rows of a kontering editor (KonteringLinesEditor, the edit grid
 * of PaymentPreviewLinesCard): plain Enter there is the editor's own (it
 * moves on, a figure settles) and never books the dialog around it.
 */
const KONTERING_LINES_SELECTOR = '[data-kontering-lines]'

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
 * primary. Enter does in a one-line field of the dialog's own, not in the
 * rows of a kontering editor; Ctrl or Cmd with Enter does from anywhere in
 * the dialog (a tab, a button, a kontering row). Never when the key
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
  if (element.closest(KONTERING_LINES_SELECTOR)) return false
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
