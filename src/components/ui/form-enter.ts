import { isVoucherSubmitChord } from '@/lib/bookkeeping/voucher-enter-key'

/** What holdImplicitSubmit reads of a key event: a React keyboard event on the form fits. */
export interface FormKeyEvent {
  key: string
  altKey: boolean
  ctrlKey: boolean
  metaKey: boolean
  shiftKey: boolean
  defaultPrevented: boolean
  target: EventTarget | null
  currentTarget: { contains(other: Node | null): boolean; requestSubmit(): void }
  preventDefault(): void
}

/**
 * onKeyDown for a <form> whose submit books something. A browser submits a
 * form on Enter in any of its one-line fields, so a half-filled one was sent
 * by the key people press to finish a field. Here plain Enter in a field
 * stays in the field, as in the invoice editor and the verifikat form, and
 * Ctrl or Cmd with Enter presses the primary from any field.
 *
 * Left alone: a key another handler took (a combobox picked an option, an
 * amount settled), a button, a link or a textarea with plain Enter (their
 * own), and a key from a dialog or list portaled out of the form, which
 * reaches it through React only. `enabled` is the condition that enables the
 * primary.
 */
export function holdImplicitSubmit(event: FormKeyEvent, enabled: boolean): void {
  if (event.key !== 'Enter' || event.defaultPrevented) return
  if (!event.currentTarget.contains(event.target as Node)) return
  if (isVoucherSubmitChord(event)) {
    event.preventDefault()
    if (enabled) event.currentTarget.requestSubmit()
    return
  }
  if ((event.target as Element | null)?.tagName === 'INPUT') event.preventDefault()
}
