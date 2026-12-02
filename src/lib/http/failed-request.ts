/**
 * Failed requests that asking again does not fix. A retry or a poll that asks
 * again after one of them only adds requests: the answer stays the same until
 * something outside the request changes (the user signs in again, reloads the
 * page). Every other failure (a dropped connection, a 5xx, a 429) may pass on
 * the next ask.
 *
 * Reads `status` (and PostgREST's `code`) from a Response, or from an error
 * that carries them.
 */

function statusAndCode(failure: unknown): { status?: unknown; code?: unknown } {
  return typeof failure === 'object' && failure !== null ? (failure as { status?: unknown; code?: unknown }) : {}
}

/**
 * The server refused the session: 401, or PostgREST's 42501 when a signed-out
 * tab reads as the anonymous role, which may not run the company helper (also
 * answered with 401). It answers the same until the user signs in again; SWR's
 * default retry kept one signed-out tab asking for company settings for hours.
 */
export function sessionRefused(failure: unknown): boolean {
  const { status, code } = statusAndCode(failure)
  return status === 401 || code === '42501'
}

/**
 * Whether a poll of one of our routes ends at this failure: the session was
 * refused (sessionRefused), or the route does not know what is polled (404: an
 * unknown id, or one that belongs to another company than the active one).
 * Asking again changes neither. Any other failure is asked again.
 */
export function failureEndsPolling(failure: unknown): boolean {
  return sessionRefused(failure) || statusAndCode(failure).status === 404
}
