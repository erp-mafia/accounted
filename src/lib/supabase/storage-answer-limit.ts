/**
 * A file read that storage never answers, ended while its caller still has
 * time left.
 *
 * Storage answers a read within a second or two, or it says why not. Now and
 * then a request gets nothing at all: the connection is dead and neither end
 * is told. fetch waits 300 s for a response to begin, which is as long as the
 * longest function here may run, so one such read took its whole run with it:
 * the document worker was killed with the files it had in hand, and nobody
 * could take them over for ten minutes; a person who opened a document looked
 * at a spinner until the platform gave up.
 *
 * So a read whose answer has not begun after STORAGE_ANSWER_LIMIT_MS fails as
 * any other read that storage did not answer (a StorageUnknownError, isOutage
 * in lib/errors/outage.ts): the worker tries the document again, a route says
 * so. Only the wait for the answer to begin is limited. A large file may take
 * its time to arrive, and an upload is answered only once it is all sent.
 *
 * In the fetch every server client sends with (lib/supabase/server.ts,
 * lib/supabase/service-client.ts) and in the file proxy (app/api/storage), so
 * no caller has to think of it. Not for the database's requests: their own
 * statement timeout ends the long ones, and a signal on a read takes it out of
 * the sharing React does between equal reads of one page.
 *
 * Isomorphic: no server-only imports.
 */
import { TimeoutError } from '@/lib/http/fetch-with-timeout'

export const STORAGE_ANSWER_LIMIT_MS = 30_000

/** True for a request that reads an object, or facts about one: a GET or HEAD under /storage/v1/object/. */
function isObjectRead(input: RequestInfo | URL, init?: RequestInit): boolean {
  const request = typeof input === 'string' || input instanceof URL ? null : input
  const method = (init?.method ?? request?.method ?? 'GET').toUpperCase()
  if (method !== 'GET' && method !== 'HEAD') return false
  const url = request?.url ?? String(input)
  try {
    return new URL(url).pathname.includes('/storage/v1/object/')
  } catch {
    // Not an absolute URL, so not a request to storage.
    return false
  }
}

/**
 * A fetch for supabase-js (global.fetch) that gives up a file read whose
 * answer does not begin in time. Every other request passes through as it is.
 * `base` is the fetch to send with, the global one when absent, looked up per
 * request as supabase-js does.
 */
export function withStorageAnswerLimit(base?: typeof fetch): typeof fetch {
  return async (input, init) => {
    const send = base ?? globalThis.fetch
    if (!isObjectRead(input, init)) return send(input, init)
    const limit = new AbortController()
    const timer = setTimeout(
      () => limit.abort(new TimeoutError(`Storage did not answer within ${STORAGE_ANSWER_LIMIT_MS / 1000} s`)),
      STORAGE_ANSWER_LIMIT_MS,
    )
    try {
      return await send(input, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, limit.signal]) : limit.signal })
    } finally {
      clearTimeout(timer)
    }
  }
}
