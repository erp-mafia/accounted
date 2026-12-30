/**
 * What a person is told when their booking went through but it could not be
 * read whether another verifikat already books the payment. The code ends in
 * _FAILED: it leaves something to look at (outcome-toast.tsx).
 */
import type { OperationWarning } from '@/lib/operations/types'
import type { DecisionCheck, DuplicateVerdict } from '@/lib/suggestion-log/checks'

export const DUPLICATE_CHECK_FAILED_WARNING: OperationWarning = {
  code: 'DUPLICATE_CHECK_FAILED',
  message_sv: 'Det gick inte att kontrollera om betalningen redan var bokförd. Titta efter att den inte är bokförd två gånger.',
  message_en: 'We could not check whether the payment was already booked. Make sure it is not booked twice.',
}

/** The session doors' `warnings` field, for a door that keeps the checks it ran (lib/suggestion-log/checks.ts). */
export function duplicateCheckWarnings(checks: readonly DecisionCheck[]): { warnings?: Array<{ code: string; message: string; message_en: string }> } {
  if (!checks.some((check) => check.id === 'duplicate' && check.detail === ('detection_failed' satisfies DuplicateVerdict['kind']))) return {}
  const { code, message_sv, message_en } = DUPLICATE_CHECK_FAILED_WARNING
  return { warnings: [{ code, message: message_sv, message_en }] }
}
