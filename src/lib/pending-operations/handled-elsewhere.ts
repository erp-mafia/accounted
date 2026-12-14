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

export type HandledElsewhereReason = typeof HANDLED_ELSEWHERE_REASON | typeof ACCOUNT_EXISTS_REASON

const REASONS: ReadonlySet<string> = new Set([HANDLED_ELSEWHERE_REASON, ACCOUNT_EXISTS_REASON])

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
