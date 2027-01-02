/**
 * The marks on a proposal the system closed because what it would do was
 * done another way (resolve-handled.ts). Client-safe: the queue's history
 * reads them to say so instead of "Avvisad".
 */
import type { PendingOperation } from '@/types'

/** result_data.reason when the bank row the proposal would book was booked another way. */
export const HANDLED_ELSEWHERE_REASON = 'already_booked'

/** result_data.reason when the account the proposal would add is in the chart already. */
export const ACCOUNT_EXISTS_REASON = 'account_exists'

/** result_data.reason when the underlag the proposal would book is booked, or registered as a supplier invoice, already. */
export const UNDERLAG_BOOKED_REASON = 'underlag_booked'

/** result_data.reason when every row the proposal would link to a verifikat is linked already. */
export const ROWS_LINKED_REASON = 'already_linked'

/** result_data.reason when someone attested or rejected the supplier invoice since the proposal asked for it. */
export const ATTEST_ANSWERED_REASON = 'attest_answered'

/** result_data.reason when the supplier invoice the proposal would settle is paid already. */
export const INVOICE_PAID_REASON = 'invoice_paid'

/** The words per reason: keys in the `pending` messages. */
export const HANDLED_ELSEWHERE_TEXT = {
  [HANDLED_ELSEWHERE_REASON]: { badge: 'badge_handled_elsewhere', detail: 'handled_elsewhere_detail' },
  [ACCOUNT_EXISTS_REASON]: { badge: 'badge_account_exists', detail: 'account_exists_detail' },
  [UNDERLAG_BOOKED_REASON]: { badge: 'badge_handled_elsewhere', detail: 'underlag_booked_detail' },
  [ROWS_LINKED_REASON]: { badge: 'badge_already_linked', detail: 'already_linked_detail' },
  [ATTEST_ANSWERED_REASON]: { badge: 'badge_handled_elsewhere', detail: 'attest_answered_detail' },
  [INVOICE_PAID_REASON]: { badge: 'badge_invoice_paid', detail: 'invoice_paid_detail' },
} as const

export type HandledElsewhereReason = keyof typeof HANDLED_ELSEWHERE_TEXT

const REASONS: ReadonlySet<string> = new Set(Object.keys(HANDLED_ELSEWHERE_TEXT))

/** Why the system closed this proposal as handled another way; null for every other proposal. */
export function handledElsewhereReason(
  operation: Pick<PendingOperation, 'status' | 'result_data'>,
): HandledElsewhereReason | null {
  const resultData = operation.result_data as { auto_rejected?: boolean; reason?: string } | null
  if (operation.status !== 'rejected' || resultData?.auto_rejected !== true) return null
  const reason = resultData.reason
  return typeof reason === 'string' && REASONS.has(reason) ? (reason as HandledElsewhereReason) : null
}

export function isHandledElsewhere(operation: Pick<PendingOperation, 'status' | 'result_data'>): boolean {
  return handledElsewhereReason(operation) !== null
}
