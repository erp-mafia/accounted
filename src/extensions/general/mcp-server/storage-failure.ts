/**
 * A Storage call that failed (a signed URL, an upload), as a tool error.
 *
 * Storage answers with an HTTP status, not a SQLSTATE, so dbError cannot
 * carry it. Thrown as a plain Error it reached the agent as UNKNOWN_ERROR,
 * "Något gick fel. Försök igen.", whether the bucket was briefly down or the
 * object was missing. A 5xx, a 429 or a timeout is TRANSIENT_ERROR, which an
 * agent retries; anything else is INTERNAL_ERROR, a fault on our side that no
 * change to the call fixes.
 */
import { storageErrorDetail } from '@/lib/core/documents/storage-key'
import { isTransientFailure } from '@/lib/errors/get-structured-error'
import { codedRefusal } from '@/lib/errors/refusal'

export function storageFailure(error: unknown, context: string): Error {
  const message = `${context}: ${storageErrorDetail(error)}`
  return codedRefusal(isTransientFailure(error, message) ? 'TRANSIENT_ERROR' : 'INTERNAL_ERROR', message)
}
