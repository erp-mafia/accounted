/**
 * A row count that keeps its connection, and reads nothing but the count.
 *
 * supabase-js counts rows with a HEAD request ({ count: 'exact', head: true }),
 * and that costs more than the count. Node's fetch closes the connection after
 * every HEAD, in case a server sent a body along, so the next query opens a
 * new one: a TCP and a TLS handshake, 0.7 ms of CPU and two round trips. And
 * PostgREST reads the matching rows too, up to max-rows of them, before it
 * answers without them: for a count of 1,000, 1,009 blocks where the count
 * itself reads 5.
 *
 * The same question as a GET for no rows (limit=0) has neither cost, and
 * names the same total in Content-Range. The caller gets what it gets for a
 * HEAD: the status and the headers, and no body, an error's neither.
 *
 * Two kinds of count are sent as they are, because PostgREST refuses them for
 * no rows: a page with an offset (416) and .single() (406).
 *
 * Isomorphic: no server-only imports.
 */
import { isPostgrestRequest } from '@/lib/supabase/page-past-end'

/** The URL to GET for a count that can be asked for no rows; null for any other request. */
function countUrl(input: RequestInfo | URL, init?: RequestInit): string | null {
  if (init?.method !== 'HEAD' || input instanceof Request || !isPostgrestRequest(input)) return null
  if (new Headers(init.headers).get('accept')?.includes('vnd.pgrst.object')) return null
  const url = new URL(input)
  if (url.searchParams.has('offset')) return null
  url.searchParams.set('limit', '0')
  return url.href
}

/**
 * A fetch for supabase-js (global.fetch) that sends a count as a GET for no
 * rows. Every other request passes through as it is. `base` is the fetch to
 * send with, the global one when absent, looked up per request as supabase-js
 * does.
 */
export function withCountsAsGet(base?: typeof fetch): typeof fetch {
  return async (input, init) => {
    const send = base ?? globalThis.fetch
    const url = countUrl(input, init)
    if (!url) return send(input, init)
    const answer = await send(url, { ...init, method: 'GET' })
    // Read to its end: only then is the connection free for the next request.
    await answer.arrayBuffer()
    return new Response(null, { status: answer.status, statusText: answer.statusText, headers: answer.headers })
  }
}
