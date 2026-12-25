/**
 * The database gave no answer, so nothing is known and nothing was decided.
 *
 * supabase-js answers a failed read with `error` and no data, and code that
 * takes only the data reads that as "there is none": a phone link that works
 * was called revoked and its receipt skipped for good, a receipt went to
 * another company than the one chosen, an answer to another receipt. The
 * worker hands the message back to the sweep, and the webhook asks the sender
 * to send it again.
 */
export class UnansweredError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'UnansweredError'
  }
}

export function readFailed(what: string, error: { message: string }): UnansweredError {
  return new UnansweredError(`${what} could not be read: ${error.message}`)
}

export function writeFailed(what: string, error: { message: string }): UnansweredError {
  return new UnansweredError(`${what} could not be saved: ${error.message}`)
}
