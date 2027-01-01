/**
 * What a rejected supplier invoice is rejected for: one reason, and a note
 * when there is more to say. Kept as the decision's comment, the reason first
 * ("Fel konto: ska vara 5410"), so whoever registered the invoice reads both
 * in one place.
 *
 * Pure: no client, no I/O, no React.
 */
import { ATTEST_COMMENT_MAX } from './attest-policy'

export const ATTEST_REJECT_REASONS = ['wrong_account', 'wrong_amount', 'not_ordered', 'other'] as const
export type AttestRejectReason = (typeof ATTEST_REJECT_REASONS)[number]

export interface AttestRejection {
  reason: AttestRejectReason | null
  note: string
}

export const NO_REJECTION: AttestRejection = { reason: null, note: '' }

/** The decision's comment; null until a reason is picked. "Annat" says nothing beside a note, so the note stands alone. */
export function rejectionComment(rejection: AttestRejection, label: (reason: AttestRejectReason) => string): string | null {
  if (!rejection.reason) return null
  const note = rejection.note.trim()
  const comment = note && rejection.reason === 'other' ? note : [label(rejection.reason), note].filter(Boolean).join(': ')
  return comment.slice(0, ATTEST_COMMENT_MAX)
}
