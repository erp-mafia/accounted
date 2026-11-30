/**
 * The keys of the one-at-a-time review of proposals (ReviewWalk in
 * components/pending-operations/ProposalReview.tsx): what a key press does,
 * and the legend of the keys that work.
 *
 *   j or the right arrow   the next proposal
 *   k or the left arrow    the previous proposal
 *   Enter                  presses the primary (approve); a held Enter does not repeat it
 *   e                      the reasons to reject, starting on the wrong account
 *   x                      the reasons to reject
 *   Escape                 back to the list
 *
 * No key acts while a modifier is held, while the focus is in a field, or
 * while an overlay (a dialog, a menu) is open: those own the keys. Enter on a
 * button, a link or the file is that control's own. Pure: the component reads
 * the event and the page's state, and carries out the action.
 */

export type WalkKeyAction = 'next' | 'previous' | 'approve' | 'wrong_account' | 'reject' | 'leave'

/** A key press, as the walk reads it. */
export interface WalkKeyPress {
  key: string
  metaKey: boolean
  ctrlKey: boolean
  altKey: boolean
  /** Another handler already acted on it. */
  defaultPrevented: boolean
  /** The key is held down and the browser repeats it. */
  repeat?: boolean
}

/** Where the key was pressed and what the proposal on screen allows. */
export interface WalkKeyContext {
  /** A dialog, an alert dialog, a menu or a listbox is open. */
  overlayOpen: boolean
  /** The focus is in a field (input, textarea, select, editable text). */
  typing: boolean
  /** The focus is on a control that owns Enter (a button, a link, a summary, the embedded file). */
  onControl: boolean
  hasNext: boolean
  hasPrevious: boolean
  /** The primary may be pressed now: there is one, it is enabled, nothing is missing, and the person may write. */
  canApprove: boolean
  /** Avvisa may be pressed now. */
  canReject: boolean
  /** The proposal books (it states the verifikat it posts), so its account can be what is wrong. */
  books: boolean
}

/** What a key press does in the walk; null when the walk leaves it alone. */
export function resolveWalkKey(press: WalkKeyPress, context: WalkKeyContext): WalkKeyAction | null {
  if (press.defaultPrevented || press.metaKey || press.ctrlKey || press.altKey) return null
  if (context.overlayOpen || context.typing) return null
  switch (press.key) {
    case 'j':
    case 'ArrowRight':
      return context.hasNext ? 'next' : null
    case 'k':
    case 'ArrowLeft':
      return context.hasPrevious ? 'previous' : null
    case 'Enter':
      // A held key repeats: it must not reach a second press (lib/pending-operations/second-press.ts).
      if (context.onControl || press.repeat) return null
      return context.canApprove ? 'approve' : null
    case 'e':
      return context.canReject && context.books ? 'wrong_account' : null
    case 'x':
      return context.canReject ? 'reject' : null
    case 'Escape':
      return 'leave'
    default:
      return null
  }
}

export type WalkLegendAction = 'browse' | 'approve' | 'wrong_account' | 'reject'

export interface WalkLegendEntry {
  /** The key caps, as shown. */
  keys: readonly string[]
  action: WalkLegendAction
}

/**
 * The keys the legend names, in order: only the ones that work in this view.
 * It follows what the person may do (a read-only member approves and rejects
 * nothing) and what the proposal is (one that books nothing has no account to
 * call wrong), never a passing state such as an approval on its way, so the
 * line does not change under the person while they work.
 */
export function walkKeyLegend(view: {
  /** More than one proposal in the walk. */
  several: boolean
  /** The person may approve and reject. */
  canWrite: boolean
  /** The proposal on screen books. */
  books: boolean
}): WalkLegendEntry[] {
  const entries: WalkLegendEntry[] = []
  if (view.several) entries.push({ keys: ['J', 'K'], action: 'browse' })
  if (view.canWrite) {
    entries.push({ keys: ['⏎'], action: 'approve' })
    if (view.books) entries.push({ keys: ['E'], action: 'wrong_account' })
    entries.push({ keys: ['X'], action: 'reject' })
  }
  return entries
}
