/**
 * Whether a call failed because the service behind it was away or had no room
 * for it (the database, the storage, the auth service, another system's API), and
 * not because it refused what it was asked.
 *
 * Such a failure says nothing of the file or the row the call was for: the same
 * call goes through once the service is back. So a job nobody waits on leaves
 * the item for a new try, or stops and says that it is not finished. It never
 * writes the item off.
 *
 * Read from what the service answered, not from a message's words: the HTTP
 * status, else the database's own code. A code this does not know is an answer,
 * so an item that fails for a reason of its own is counted and passed. A
 * database error with no code is no answer of the database's: a fetch that
 * failed, or a page from the gateway in front of it.
 *
 * Not isTransientFailure (get-structured-error.ts), which words an answer to a
 * person or an agent and decides retries where money moves: it knows only what
 * is safe to repeat there. Nor a row another transaction holds (55P03), which
 * has its waits and its verdict in retryWhileLocked.
 */

interface FailureLike {
  name?: unknown
  message?: unknown
  code?: unknown
  status?: unknown
  statusCode?: unknown
  cause?: unknown
  outage?: unknown
}

/**
 * PGRST000 to PGRST003: PostgREST has no connection to the database. Classes 08
 * (connection), 53 (out of resources), 57 (shut down, or a statement timeout)
 * and 58 (a fault outside Postgres), a conflict with another transaction
 * (40001, 40003, 40P01) and a database that takes no writes for now (25006).
 */
const OUTAGE_CODE = /^(?:PGRST00[0-3]|(?:08|53|57|58)[0-9A-Z]{3}|40001|40003|40P01|25006)$/

/** An SQLSTATE or a PostgREST code. Every one has a digit; a network code of five letters (EPIPE) has none. */
export const DATABASE_CODE = /^(?:PGRST\d+|(?=.*\d)[0-9A-Z]{5})$/

/** The status the service answered. Storage often answers 400 and names the real one, as text, in statusCode. */
function answeredStatus(failure: FailureLike): number | null {
  for (const value of [failure.statusCode, failure.status]) {
    if (typeof value === 'number' && value > 0) return value
    if (typeof value === 'string' && /^\d{3}$/.test(value)) return Number(value)
  }
  return null
}

export function isOutage(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false
  const failure = error as FailureLike

  const status = answeredStatus(failure)
  if (status !== null) return status >= 500 || status === 408 || status === 425 || status === 429
  if (typeof failure.code === 'string' && DATABASE_CODE.test(failure.code)) return OUTAGE_CODE.test(failure.code)
  // Read once already, on the driver's own error (dbError).
  if (failure.outage === true) return true

  // No answer in time, or none at all: fetch itself, and storage-js and auth-js around it.
  if (failure.name === 'TimeoutError' || failure.name === 'AbortError' || failure.name === 'StorageUnknownError' || failure.name === 'AuthRetryableFetchError') return true
  if (failure.name === 'TypeError') return /^(?:fetch failed|terminated)$/.test(String(failure.message))
  // The error half of a supabase-js answer, which is no Error.
  if (!(error instanceof Error) || failure.name === 'PostgrestError') {
    return typeof failure.message === 'string' && !failure.code
  }
  // An error of our own says it with what it was made from.
  return isOutage(failure.cause)
}
