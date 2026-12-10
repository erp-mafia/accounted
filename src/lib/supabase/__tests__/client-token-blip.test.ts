import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { sessionRefused } from '@/lib/http/failed-request'

/**
 * The browser client with the REAL token store and the real supabase-js: what
 * PostgREST and Realtime receive when the page's request for its access token
 * does not come back.
 *
 * supabase-js sends the anon key whenever the token callback answers null.
 * Every company table's read policy calls user_company_ids(), which the anon
 * role may not execute, so such a read can only fail: PostgREST answers 401
 * (42501 in the database log), and the dashboard reads a 401 as "signed out"
 * and does not ask again (lib/http/failed-request.ts). A signed-in tab whose
 * token request was merely dropped (a connection reset when a laptop wakes, a
 * 5xx while a deploy rolls) must never go out as anon. A tab the server signed
 * out (401) still reads as anon at once, as before: the page leaves for /login.
 */

const SUPABASE_URL = 'https://project.supabase.co'
const ANON_KEY = 'anon-key'

function tokenResponse(accessToken: string): Response {
  return new Response(JSON.stringify({ data: { accessToken, expiresAt: 0, expiresIn: 3600 } }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
}

const dropped = () => Promise.reject(new TypeError('Failed to fetch'))
const unavailable = () => new Response('<html>Service unavailable</html>', { status: 503 })

let tokenAnswers: Array<() => Response | Promise<Response>>
let tokenCalls: number
let restAuthorizations: Array<string | null>

beforeEach(() => {
  vi.resetModules()
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  tokenAnswers = []
  tokenCalls = 0
  restAuthorizations = []
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', SUPABASE_URL)
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_ANON_KEY', ANON_KEY)
  vi.stubGlobal('window', {})
  // supabase-js builds its Realtime client eagerly; no test opens a socket.
  vi.stubGlobal('WebSocket', class FakeWebSocket {})
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      if (url === '/api/auth/session-token') {
        const answer = tokenAnswers[tokenCalls] ?? tokenAnswers[tokenAnswers.length - 1]
        tokenCalls += 1
        return answer()
      }
      restAuthorizations.push(new Headers(init?.headers).get('authorization'))
      return new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } })
    }),
  )
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

/** A company_settings read, let run until postgrest-js has finished asking (its retries end within 7 s). */
async function readCompanySettings() {
  const { createClient } = await import('../client')
  // A query builder sends nothing until then() is called: start it now, then
  // move the clock.
  const pending = createClient()
    .from('company_settings')
    .select('*')
    .eq('company_id', 'company-1')
    .then((result) => result)
  await vi.advanceTimersByTimeAsync(10_000)
  return pending
}

describe('browser client when the token request does not come back', () => {
  it('reads with the user token after a dropped connection, never as anon', async () => {
    tokenAnswers = [dropped, () => tokenResponse('user-token')]

    const result = await readCompanySettings()

    expect(result.error).toBeNull()
    expect(restAuthorizations).toEqual(['Bearer user-token'])
    expect(tokenCalls).toBe(2)
  })

  it('reads with the user token after a 5xx from the token route', async () => {
    tokenAnswers = [unavailable, () => tokenResponse('user-token')]

    const result = await readCompanySettings()

    expect(result.error).toBeNull()
    expect(restAuthorizations).toEqual(['Bearer user-token'])
  })

  it('while the token route stays down, fails as unreachable (retried by the page) and sends nothing as anon', async () => {
    tokenAnswers = [unavailable]

    const result = await readCompanySettings()

    expect(restAuthorizations).toEqual([])
    expect(result.status).toBe(0)
    expect(result.error?.message).toContain('BrowserTokenUnavailableError')
    // Not the "signed out" answer the pages stop asking after.
    expect(sessionRefused({ status: result.status, code: result.error?.code })).toBe(false)
  })

  it('keeps Realtime on the token it holds through the outage, never the anon key', async () => {
    tokenAnswers = [() => tokenResponse('t1'), unavailable]
    const { createClient } = await import('../client')
    const realtime = createClient().realtime as unknown as {
      setAuth(token?: string | null): Promise<void>
      accessTokenValue: string | null
    }
    await realtime.setAuth()
    expect(realtime.accessTokenValue).toBe('t1')

    // An hour later the token has run out and the route does not answer.
    vi.advanceTimersByTime(3_601_000)
    await realtime.setAuth()

    expect(realtime.accessTokenValue).toBe('t1')
  })

  it('still reads as anon at once, without asking again, once the server says there is no session', async () => {
    tokenAnswers = [() => new Response('{}', { status: 401 })]
    // As on the dashboard: BrowserSessionGuard clears the store inside the 401
    // and leaves for /login.
    const store = await import('../browser-session-token')
    store.onBrowserSessionLost(() => store.clearBrowserAccessToken())

    await readCompanySettings()

    expect(restAuthorizations).toEqual([`Bearer ${ANON_KEY}`])
    expect(tokenCalls).toBe(1)
  })
})
