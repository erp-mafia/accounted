import crypto from 'crypto'

/**
 * Merging another login into the signed-in one: the server's half of the
 * rules the database holds (migration *_account_merge.sql). The functions
 * there decide what may be merged and do the merge; this module makes the
 * link's token and reads their answers.
 */

/**
 * How long a mailed merge link works, in hours. The request stamps its expiry
 * from here (accountMergeLinkExpiry) and the mail states it, so the two
 * cannot drift. The link only works in the session of the login that asked,
 * so a day costs nothing in safety and covers a mailbox read the next morning.
 */
export const ACCOUNT_MERGE_LINK_TTL_HOURS = 24

/** A link token and the SHA-256 hash the request stores in its place. */
export function generateAccountMergeToken(): { token: string; hash: string } {
  const token = crypto.randomBytes(32).toString('base64url')
  return { token, hash: hashAccountMergeToken(token) }
}

export function hashAccountMergeToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex')
}

export function accountMergeLinkExpiry(now: number = Date.now()): Date {
  return new Date(now + ACCOUNT_MERGE_LINK_TTL_HOURS * 60 * 60 * 1000)
}

/**
 * The structured error code for each word the merge functions answer a
 * refusal with (account_merge_blocker, account_merge_request_state, the
 * DETAIL of merge_user_accounts). Registered in lib/errors/structured-errors.ts,
 * which holds the sentences.
 */
const REFUSAL_CODES: Readonly<Record<string, string>> = Object.freeze({
  no_account: 'ACCOUNT_MERGE_NO_ACCOUNT',
  same_account: 'ACCOUNT_MERGE_SAME_ACCOUNT',
  account_closed: 'ACCOUNT_MERGE_ACCOUNT_CLOSED',
  other_has_second_factor: 'ACCOUNT_MERGE_OTHER_HAS_SECOND_FACTOR',
  other_has_bankid: 'ACCOUNT_MERGE_OTHER_HAS_BANKID',
  other_sponsors_service_account: 'ACCOUNT_MERGE_OTHER_SPONSORS_SERVICE_ACCOUNT',
  too_soon: 'ACCOUNT_MERGE_TOO_SOON',
  not_found: 'ACCOUNT_MERGE_LINK_NOT_FOUND',
  used: 'ACCOUNT_MERGE_LINK_USED',
  expired: 'ACCOUNT_MERGE_LINK_EXPIRED',
  wrong_account: 'ACCOUNT_MERGE_WRONG_ACCOUNT',
  merged: 'ACCOUNT_MERGE_ALREADY_DONE',
})

/** The code for a refusal word, or null for a word the functions do not answer with. */
export function accountMergeRefusalCode(word: unknown): string | null {
  return typeof word === 'string' && Object.hasOwn(REFUSAL_CODES, word) ? REFUSAL_CODES[word]! : null
}

/**
 * The refusal word a failed merge_user_accounts call carries in its DETAIL,
 * or null when the failure is not one of its refusals (a lost connection, a
 * missing grant): the caller answers that as a failure, never as a refusal.
 */
export function mergeRefusalWord(error: { details?: string | null } | null | undefined): string | null {
  const word = error?.details ?? null
  return accountMergeRefusalCode(word) ? word : null
}
