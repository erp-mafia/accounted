/**
 * The address of Inkorg, the decision inbox (lib/worklist/decision-inbox.ts),
 * and of a row in it: what the menu, the routes that lead there and the page
 * agree on. Kept apart from the list's logic so the menu, which is on every
 * page, reads an address and nothing more.
 *
 * Pure: no client, no I/O, no React.
 */

/** The inbox's page. */
export const DECISION_INBOX_PATH = '/att-gora'

/** The address parameter that names the open row (its key in the list). */
export const DECISION_INBOX_ROW_PARAM = 'rad'

/** The key of a question's row: a link to the question opens this row. */
export function questionRowKey(questionId: string): string {
  return `q:${questionId}`
}

/** The key of a proposal's row: a link to the proposal opens this row. */
export function proposalRowKey(operationId: string): string {
  return `op:${operationId}`
}

/** The row keys the list makes (to-book.ts and next-step-list.ts): a prefix and an id. */
const ROW_KEY_RE = /^(tx|doc|skv|q|op|si|task|reading):[A-Za-z0-9-]{1,64}$/

/** A row key from an address, or null for anything that is not one. */
export function parseRowKey(raw: string | readonly string[] | null | undefined): string | null {
  const value = (typeof raw === 'string' ? raw : raw?.[0])?.trim()
  return value && ROW_KEY_RE.test(value) ? value : null
}

/** The inbox's address, with a row open when one is named. */
export function decisionInboxHref(rowKey?: string | null): string {
  const key = parseRowKey(rowKey)
  return key ? `${DECISION_INBOX_PATH}?${new URLSearchParams({ [DECISION_INBOX_ROW_PARAM]: key })}` : DECISION_INBOX_PATH
}

/**
 * The address parameter that keeps a proposal's full review (/pending/[id])
 * where the inbox is switched on: Att godkänna's own walk, and the inbox's way
 * to a proposal it does not decide in its pane (a daily batch, a proposal no
 * longer in its list). Without it the address opens the proposal's row in the
 * inbox.
 */
export const PROPOSAL_REVIEW_PARAM = 'granska'

/** A proposal's full review on Att godkänna's page, kept there with the inbox switched on. */
export function proposalReviewHref(operationId: string): string {
  return `/pending/${encodeURIComponent(operationId)}?${PROPOSAL_REVIEW_PARAM}=1`
}

/** Whether an address to a proposal asks for its full review rather than its row in the inbox. */
export function wantsProposalReview(query: Readonly<Record<string, string | string[] | undefined>>): boolean {
  return query[PROPOSAL_REVIEW_PARAM] !== undefined
}

/** Where a link to one proposal leads with the inbox switched on: its row, open. */
export function proposalInInboxHref(operationId: string): string {
  return decisionInboxHref(proposalRowKey(operationId))
}
