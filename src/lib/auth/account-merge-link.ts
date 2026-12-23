/**
 * Names shared by the account-merge routes and pages (migration
 * *_account_merge.sql, lib/auth/account-merge.ts).
 *
 * No imports: the settings form and the merge page are client components and
 * read these too.
 */

/**
 * What POST /api/account/email answers when the address already belongs to
 * another login. The settings form recognises it and offers the merge.
 */
export const ACCOUNT_EMAIL_TAKEN = 'ACCOUNT_EMAIL_TAKEN'

/**
 * The request header the merge page sends the link's token in. A header,
 * never a query parameter: a URL is written to access logs, kept in browser
 * history and can leave in a Referer header (CASA 2.1.1).
 */
export const ACCOUNT_MERGE_TOKEN_HEADER = 'X-Merge-Token'

/**
 * Where the merge page keeps the token for the tab. The mailed link
 * /account/merge/<token> stores it here and moves on to /account/merge, so
 * the token leaves the address bar at once and a sign-in or the second step
 * on the way returns to a URL that carries none.
 */
export const ACCOUNT_MERGE_TOKEN_STORAGE_KEY = 'account-merge-token'

/**
 * The address the merged login had, kept for the tab once the merge is done:
 * the page offers it as the new sign-in address, also after a detour through
 * the second step.
 */
export const ACCOUNT_MERGE_DONE_EMAIL_STORAGE_KEY = 'account-merge-done-email'

/** The page the mailed link opens, without the token. */
export const ACCOUNT_MERGE_PAGE = '/account/merge'

/** What the confirm page shows before the merge (GET /api/account/merge/confirm). */
export interface AccountMergePreview {
  state: 'ready'
  /** The address of the login that will be merged. */
  from_email: string
  /** Active companies the other login reaches that this one does not yet. */
  companies: Array<{ id: string; name: string; role: string }>
  /** Byrå teams the other login is in that this one is not yet. */
  teams: Array<{ id: string; name: string; role: string }>
  /** The other login's live agent keys: they stop at the merge. */
  agent_keys: number
}
