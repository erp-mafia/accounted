/**
 * The way to BankID and back for an INK2 or INK3 that is sent to Skatteverket
 * (useYearAtSkatteverket): the person pressed a button, their connection to
 * Skatteverket has ended (it lasts about ten hours), they log in, and what
 * they pressed goes on.
 *
 * What was pressed is kept in the tab's own storage and never in the address:
 * an address can be written by someone else, and opening one must send
 * nothing. It is taken once, for the same räkenskapsår, soon after.
 */

const AUTHORIZE = '/api/extensions/ext/skatteverket/authorize'
const STORAGE_KEY = 'income-tax-after-bankid'
const KEPT_FOR_MS = 15 * 60 * 1000

/** What goes on after the login. */
export type FilingAction = 'send' | 'check'

interface Kept {
  periodId: string
  action: FilingAction
  at: number
}

/**
 * Leave for Skatteverket's BankID login, and come back to this page to go on
 * with `action`: what the person pressed on this page. Null when they pressed
 * nothing yet (only the login), and then nothing goes on by itself.
 */
export function leaveForBankId(periodId: string, action: FilingAction | null): void {
  try {
    if (action) window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify({ periodId, action, at: Date.now() } satisfies Kept))
    else window.sessionStorage.removeItem(STORAGE_KEY)
  } catch {
    // Storage refused: the person comes back connected, and presses once more.
  }
  // The authorize route is an API redirect to Skatteverket's login, not a page: a whole-page visit, as the moms page makes it.
  // eslint-disable-next-line @next/next/no-location-assign-relative-destination
  window.location.href = `${AUTHORIZE}?return_to=${encodeURIComponent(withoutAnswer(window.location))}`
}

/** This page's address without what an earlier login answered in it. */
function withoutAnswer({ pathname, search }: Pick<Location, 'pathname' | 'search'>): string {
  const params = new URLSearchParams(search)
  params.delete('skv_connected')
  params.delete('skv_error')
  const rest = params.toString()
  return rest ? `${pathname}?${rest}` : pathname
}

/** How the person came back from BankID, or null when the page was opened in another way. */
export interface BankIdReturn {
  connected: boolean
  /** Why it did not work, in Skatteverket's callback's words. */
  error: string | null
}

export function bankIdReturn(search: string): BankIdReturn | null {
  const params = new URLSearchParams(search)
  const error = params.get('skv_error')
  if (error) return { connected: false, error }
  return params.get('skv_connected') === 'true' ? { connected: true, error: null } : null
}

/** Take the answer out of the address, so that a reload is an ordinary visit. */
export function clearBankIdReturn(): void {
  window.history.replaceState(window.history.state, '', withoutAnswer(window.location) + window.location.hash)
}

/** What was pressed before the login, once: null for another year, too long ago, or nothing. */
export function takeKeptAction(periodId: string, now: number = Date.now()): FilingAction | null {
  let kept: Partial<Kept> | null
  try {
    const raw = window.sessionStorage.getItem(STORAGE_KEY)
    window.sessionStorage.removeItem(STORAGE_KEY)
    kept = raw ? (JSON.parse(raw) as Partial<Kept> | null) : null
  } catch {
    // Storage refused (a private window), or not what this page wrote: nothing
    // goes on by itself, and the person, back connected, presses once more.
    return null
  }
  if (!kept || kept.periodId !== periodId || typeof kept.at !== 'number' || now - kept.at > KEPT_FOR_MS) return null
  return kept.action === 'send' || kept.action === 'check' ? kept.action : null
}
