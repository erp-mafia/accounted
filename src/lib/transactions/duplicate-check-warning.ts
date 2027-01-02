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

/** The warning of a booking whose checks say the duplicate read failed (lib/suggestion-log/checks.ts); none otherwise. */
export function unreadDuplicateWarnings(checks: readonly DecisionCheck[]): OperationWarning[] {
  const unread = checks.some((check) => check.id === 'duplicate' && check.detail === ('detection_failed' satisfies DuplicateVerdict['kind']))
  return unread ? [DUPLICATE_CHECK_FAILED_WARNING] : []
}

type SessionWarnings = { warnings?: Array<{ code: string; message: string; message_en: string }> }

/** The session doors' `warnings` field, for a door that keeps the checks it ran. */
export function duplicateCheckWarnings(checks: readonly DecisionCheck[]): SessionWarnings {
  return sessionWarnings(unreadDuplicateWarnings(checks))
}

/** The same field for a door that is told whether the check could be read. */
export function unreadCheckWarnings(unread: boolean): SessionWarnings {
  return sessionWarnings(unread ? [DUPLICATE_CHECK_FAILED_WARNING] : [])
}

/** The same field for a door whose core hands it the warnings. */
export function sessionWarnings(warnings: readonly OperationWarning[]): SessionWarnings {
  if (warnings.length === 0) return {}
  return { warnings: warnings.map(({ code, message_sv, message_en }) => ({ code, message: message_sv, message_en })) }
}
