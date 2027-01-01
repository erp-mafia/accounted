import type { BookedDuplicateCandidate } from './booking-duplicate-detection'

/** The verifikat a TRANSACTION_BOOK_POSSIBLE_DUPLICATE answer names, or null for any other answer. */
export function bookedDuplicateOf(answer: unknown): BookedDuplicateCandidate | null {
  const error = (answer as { error?: { code?: unknown; details?: { candidate?: BookedDuplicateCandidate } } } | null)?.error
  return error?.code === 'TRANSACTION_BOOK_POSSIBLE_DUPLICATE' ? error.details?.candidate ?? null : null
}
