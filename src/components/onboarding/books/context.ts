import type { Dispatch } from 'react'
import type { BooksFindings } from '@/lib/onboarding/findings'
import type { BooksAction, BooksFlags, BooksState } from '@/lib/onboarding-books/reducer'

/** What every step of the books act receives from the shell. */
export interface BooksCtx {
  state: BooksState
  dispatch: Dispatch<BooksAction>
  flags: BooksFlags
  findings: BooksFindings | null
  loadingFindings: boolean
  /** The last findings read failed (a failed answer or no connection). */
  findingsFailed: boolean
  loadFindings: () => Promise<BooksFindings | null>
  /** Error text a redirect brought back (?bank_error=, ?skv_error=). */
  landedError: string | null
  /**
   * The user is leaving the act (a skip was confirmed). Import loops ask it
   * before starting the next year or file: the one running finishes on the
   * server, the rest are not started (lib/onboarding-books/skip).
   */
  isLeaving: () => boolean
  /**
   * Leave the act for another page, with the setup still open. A plain link
   * there is sent back by the first-session gate, which only the exit clears.
   * The browser's Back returns to the step it was followed from.
   */
  leaveTo: (href: string) => void
}
