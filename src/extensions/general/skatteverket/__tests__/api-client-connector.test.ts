import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

// Mock the token-store to bypass DB and supply a fresh access token.
vi.mock('../lib/token-store', () => ({
  getTokens: vi.fn(async () => ({
    access_token: 'user-skv-token',
    refresh_token: 'user-skv-refresh',
    expires_at: Date.now() + 60 * 60_000,
    refresh_count: 0,
    scope: 'momsdeklaration',
    row_id: 'row-live',
    stored_at: Date.now(),
  })),
  storeTokens: vi.fn(),
  deleteTokens: vi.fn(),
}))

vi.mock('../lib/oauth', () => ({
  refreshAccessToken: vi.fn(async () => ({
    access_token: 'refreshed',
    refresh_token: 'refreshed-r',
    expires_at: Date.now() + 60 * 60_000,
    refresh_count: 1,
  })),
  exchangeCodeForTokens: vi.fn(),
}))

// The transport writes an audit row per call; these tests are about the call
// itself, so the writer is stubbed (transport-audit.test.ts covers the rows).
vi.mock('../lib/audit', () => ({ writeSkatteverketAudit: vi.fn() }))

import { skvRequest, SkatteverketAuthError, getSkatteverketEnvironment } from '../lib/api-client'

const fakeSupabase = {} as unknown as Parameters<typeof skvRequest>[0]

const AUDIT = { endpoint: 'test' }
const SYSTEM_AUDIT = { endpoint: 'test', companyId: 'comp-1', userId: null }

const ENV_VARS = [
  'SKATTEVERKET_APIGW_CLIENT_ID',
  'SKATTEVERKET_APIGW_CLIENT_SECRET',
  'SKATTEVERKET_OAUTH2_CLIENT_ID',
  'SKATTEVERKET_API_BASE_URL',
  'SKATTEVERKET_AGD_PERIOD_API_BASE_URL',
  'GNUBOK_CONNECTOR_KEY',
  'GNUBOK_CONNECT_URL',
  'CONNECT_SKV_CANARY_COMPANIES',
]

/**
 * Connector-mode env: a self-host with a connector key and NO own SKV
 * credentials. Env is stubbed in beforeEach, never at module top: a base-URL
 * const captured at import time would not see module-top stubs.
 */
beforeEach(() => {
  for (const v of ENV_VARS) delete process.env[v]
  process.env.GNUBOK_CONNECTOR_KEY = 'gnubok_ck_test'
  process.env.GNUBOK_CONNECT_URL = 'https://app.hosted.example'
  vi.restoreAllMocks()
})

afterEach(() => {
  for (const v of ENV_VARS) delete process.env[v]
})

function mockFetchStatus(status: number, body = '', headers?: HeadersInit) {
  const mock = vi.fn(async () => new Response(body, { status, headers }))
  global.fetch = mock as unknown as typeof fetch
  return mock
}

function lastFetchCall(mock: ReturnType<typeof vi.fn>): [string, RequestInit] {
  return mock.mock.calls[0] as unknown as [string, RequestInit]
}

describe('skvRequestWithAuth: connector mode', () => {
  it('routes to the data proxy with remapped headers and NO gateway credentials', async () => {
    const fetchMock = mockFetchStatus(200, '{"ok":true}')

    const res = await skvRequest(fakeSupabase, 'user-1', 'comp-1', 'GET', '/deklarationer', AUDIT)
    expect(res.status).toBe(200)

    const [url, init] = lastFetchCall(fetchMock)
    // Default (unset) moms base → the moms service segment; the proxy
    // resolves the real upstream from hosted's env, not this instance's.
    expect(url).toBe('https://app.hosted.example/api/connect/skv/api/moms/deklarationer')
    const headers = init.headers as Record<string, string>
    expect(headers['Authorization']).toBe('Bearer gnubok_ck_test')
    expect(headers['X-Connector-Upstream-Authorization']).toBe('Bearer user-skv-token')
    // The gateway credentials are the broker's secret; the instance has none
    // and must not try to read them (getApiGwClientId would throw).
    expect(headers['Client_Id']).toBeUndefined()
    expect(headers['Client_Secret']).toBeUndefined()
  })

  it('maps a per-service baseUrl to its proxy segment', async () => {
    const fetchMock = mockFetchStatus(200, '{}')

    await skvRequest(fakeSupabase, 'user-1', 'comp-1', 'GET', '/kvittenser', AUDIT, undefined, {
      baseUrl: 'https://api.test.skatteverket.se/arbetsgivardeklaration/hanteraredovisningsperiod/v1',
    })

    const [url] = lastFetchCall(fetchMock)
    expect(url).toBe('https://app.hosted.example/api/connect/skv/api/agd-period/kvittenser')
  })

  it('mirrors the content type to the upstream content-type header on bodied requests', async () => {
    const fetchMock = mockFetchStatus(200, '{}')

    await skvRequest(fakeSupabase, 'user-1', 'comp-1', 'POST', '/underlag', AUDIT, '<xml/>', {
      baseUrl: 'https://api.test.skatteverket.se/arbetsgivardeklaration/inlamning/v1',
      contentType: 'application/xml',
    })

    const [url, init] = lastFetchCall(fetchMock)
    expect(url).toBe('https://app.hosted.example/api/connect/skv/api/agd-inlamning/underlag')
    const headers = init.headers as Record<string, string>
    expect(headers['Content-Type']).toBe('application/xml')
    expect(headers['X-Connector-Upstream-Content-Type']).toBe('application/xml')
    expect(init.body).toBe('<xml/>')
  })

  it('classifies a broker key refusal as ACCESS_DENIED with connector guidance, not APIGW guidance', async () => {
    mockFetchStatus(401, '{"error":"Invalid connector key","code":"CONNECTOR_KEY_INVALID"}')
    try {
      await skvRequest(fakeSupabase, 'user-1', 'comp-1', 'GET', '/x', AUDIT)
      expect.fail('expected throw')
    } catch (e) {
      expect(e).toBeInstanceOf(SkatteverketAuthError)
      expect((e as SkatteverketAuthError).code).toBe('ACCESS_DENIED')
      const { message } = e as SkatteverketAuthError
      // The operator's actual knob, not the hosted APIGW's.
      expect(message).toMatch(/GNUBOK_CONNECTOR_KEY/)
      expect(message).not.toMatch(/SKATTEVERKET_APIGW_CLIENT_ID|Utvecklarportalen/)
    }
  })

  it('classifies CONNECTOR_NOT_OWNED (ledger no longer vouches) as SESSION_EXPIRED', async () => {
    mockFetchStatus(404, '{"error":"Unknown Skatteverket connection for this key","code":"CONNECTOR_NOT_OWNED"}')
    try {
      await skvRequest(fakeSupabase, 'user-1', 'comp-1', 'GET', '/x', AUDIT)
      expect.fail('expected throw')
    } catch (e) {
      expect((e as SkatteverketAuthError).code).toBe('SESSION_EXPIRED')
      expect((e as SkatteverketAuthError).message).toMatch(/BankID/)
    }
  })

  it('names the stored token a NOT_OWNED call went out with, so the flag cannot land on the one another job stored', async () => {
    // The race: B read R1 just before the refresh margin, A refreshed and
    // stored R2, and B's call carried R1's token, which the broker no longer
    // vouches for. markNeedsReconsent compares on R1's row id and
    // refresh_count, so R2 (another row) is not flagged.
    const { getTokens } = await import('../lib/token-store')
    vi.mocked(getTokens).mockResolvedValueOnce({
      access_token: 'r1-access',
      refresh_token: 'r1-refresh',
      expires_at: Date.now() + 6 * 60_000,
      refresh_count: 3,
      scope: 'momsdeklaration',
      row_id: 'row-r1',
      stored_at: Date.now() - 54 * 60_000,
    })
    mockFetchStatus(404, '{"error":"Unknown Skatteverket connection for this key","code":"CONNECTOR_NOT_OWNED"}')

    const thrown = await skvRequest(fakeSupabase, 'user-1', 'comp-1', 'GET', '/x', AUDIT).then(
      () => null,
      (e: unknown) => e,
    )

    expect((thrown as SkatteverketAuthError).code).toBe('SESSION_EXPIRED')
    expect((thrown as SkatteverketAuthError).tokenRow).toEqual({ userId: 'user-1', version: { rowId: 'row-r1', refreshCount: 3 } })
  })

  it('classifies CONNECTOR_RATE_LIMITED as RATE_LIMITED', async () => {
    mockFetchStatus(429, '{"error":"busy","code":"CONNECTOR_RATE_LIMITED"}')
    try {
      await skvRequest(fakeSupabase, 'user-1', 'comp-1', 'GET', '/x', AUDIT)
      expect.fail('expected throw')
    } catch (e) {
      expect((e as SkatteverketAuthError).code).toBe('RATE_LIMITED')
    }
    expect(global.fetch).toHaveBeenCalledTimes(1)
  })

  // A connector key acts only for the companies on its list, and the broker
  // says so in its own codes. Each is told as the reason it is: none of them
  // is a wiring fault to look for in the instance's environment.
  it.each([
    ['CONNECTOR_COMPANY_NOT_LISTED', 403, 'ACCESS_DENIED', /bolagslista/],
    ['CONNECTOR_PERIOD_ENDED', 403, 'ACCESS_DENIED', /betalda period/],
    ['CONNECTOR_COMPANY_DAILY_LIMIT', 429, 'RATE_LIMITED', /dagens anrop/],
    ['CONNECTOR_COMPANY_MISMATCH', 403, 'SESSION_EXPIRED', /BankID/],
  ] as const)('classifies %s (%i) as %s with its own sentence', async (connectorCode, status, code, text) => {
    mockFetchStatus(status, JSON.stringify({ error: 'refused', code: connectorCode, retryable: false }))
    const thrown = await skvRequest(fakeSupabase, 'user-1', 'comp-1', 'GET', '/x', AUDIT).then(
      () => null,
      (e: unknown) => e,
    )
    expect((thrown as SkatteverketAuthError).code).toBe(code)
    expect((thrown as SkatteverketAuthError).message).toMatch(text)
    expect((thrown as SkatteverketAuthError).message).not.toMatch(/GNUBOK_CONNECTOR_KEY|SKATTEVERKET_APIGW_CLIENT_ID/)
    // The broker's own limit is no throttle of Skatteverket's: the read is not sent again.
    expect(global.fetch).toHaveBeenCalledTimes(1)
  })

  it('still maps an upstream SKV body passed through the proxy with the normal rules', async () => {
    // No CONNECTOR_* code → this is Skatteverket answering through the
    // proxy; the pre-connector classification must keep applying.
    mockFetchStatus(403, 'Behörighet saknas för aktören')
    try {
      await skvRequest(fakeSupabase, 'user-1', 'comp-1', 'GET', '/x', AUDIT)
      expect.fail('expected throw')
    } catch (e) {
      expect((e as SkatteverketAuthError).code).toBe('BEHORIGHET_SAKNAS')
    }
  })

  it('keeps the passed-through WWW-Authenticate classification: insufficient_scope → MISSING_SCOPE', async () => {
    // The proxy forwards SKV's diagnostic headers, so the direct path's
    // scope classification must keep working through the connector.
    mockFetchStatus(401, '', {
      'WWW-Authenticate': 'Bearer error="insufficient_scope", scope="agd"',
    })
    try {
      await skvRequest(fakeSupabase, 'user-1', 'comp-1', 'GET', '/x', AUDIT)
      expect.fail('expected throw')
    } catch (e) {
      expect((e as SkatteverketAuthError).code).toBe('MISSING_SCOPE')
    }
  })

  it('gives connector guidance (never APIGW/Utvecklarportalen) on a body-less passthrough 401', async () => {
    // An empty 401 through the proxy means the HOSTED gateway config
    // refused; the operator's instance has no SKATTEVERKET_APIGW_CLIENT_ID
    // to check, so the direct path's guidance would be a dead end.
    mockFetchStatus(401, '')
    try {
      await skvRequest(fakeSupabase, 'user-1', 'comp-1', 'GET', '/x', AUDIT)
      expect.fail('expected throw')
    } catch (e) {
      expect((e as SkatteverketAuthError).code).toBe('ACCESS_DENIED')
      const { message } = e as SkatteverketAuthError
      expect(message).toMatch(/connectorn/)
      // Points at the connector's operator by host, not at an ambiguous
      // "support": hosted is itself a Connect installation (#2226).
      expect(message).toMatch(/operatör \(app\.hosted\.example\)/)
      expect(message).not.toMatch(/supporten/)
      expect(message).not.toMatch(/SKATTEVERKET_APIGW_CLIENT_ID|Utvecklarportalen/)
    }
  })

  it('gives connector guidance on the APIGW scope-contract 403 passthrough', async () => {
    mockFetchStatus(403, '{"error": "The required scopes are not authorized"}')
    try {
      await skvRequest(fakeSupabase, 'user-1', 'comp-1', 'GET', '/x', AUDIT)
      expect.fail('expected throw')
    } catch (e) {
      expect((e as SkatteverketAuthError).code).toBe('ACCESS_DENIED')
      const { message } = e as SkatteverketAuthError
      expect(message).toMatch(/connectorn/)
      expect(message).toMatch(/operatör \(app\.hosted\.example\)/)
      expect(message).not.toMatch(/supporten/)
      expect(message).not.toMatch(/Utvecklarportalen/)
    }
  })

  it('classifies the broker CONNECTOR_SKV_REFRESH_DEAD dialect as SESSION_EXPIRED', async () => {
    // The everyday case: SKV per-flow refresh tokens die after 65 minutes;
    // the broker re-codes SKV's dead-token dialects as 401
    // CONNECTOR_SKV_REFRESH_DEAD, and the reconnect flow must fire exactly
    // as it does on the direct path.
    const { getTokens } = await import('../lib/token-store')
    const { refreshAccessToken } = await import('../lib/oauth')
    // Stored hours ago (a session left overnight): three reads, getValidToken,
    // the re-read before the refresh, and one look for a token another
    // process may have stored, with no wait (nobody can have refreshed it).
    const expiredTokens = {
      access_token: 'stale',
      refresh_token: 'old-refresh',
      expires_at: Date.now() - 60 * 60_000,
      refresh_count: 1,
      scope: 'momsdeklaration',
      row_id: 'row-1',
      stored_at: Date.now() - 3 * 60 * 60_000,
    }
    vi.mocked(getTokens)
      .mockResolvedValueOnce(expiredTokens)
      .mockResolvedValueOnce(expiredTokens)
      .mockResolvedValueOnce(expiredTokens)
    vi.mocked(refreshAccessToken).mockRejectedValueOnce(
      new Error(
        'Skatteverket token refresh failed (401): {"error":"Skatteverket refresh token is no longer valid; a new BankID consent is required","code":"CONNECTOR_SKV_REFRESH_DEAD"}',
      ),
    )

    try {
      await skvRequest(fakeSupabase, 'user-connector-dead', 'comp-1', 'GET', '/x', AUDIT)
      expect.fail('expected throw')
    } catch (e) {
      expect(e).toBeInstanceOf(SkatteverketAuthError)
      expect((e as SkatteverketAuthError).code).toBe('SESSION_EXPIRED')
      expect((e as SkatteverketAuthError).message).toMatch(/Sessionen har gått ut/)
    }
  })

  it('classifies the broker refresh dialect (404 CONNECTOR_NOT_OWNED) as SESSION_EXPIRED', async () => {
    const { getTokens } = await import('../lib/token-store')
    const { refreshAccessToken } = await import('../lib/oauth')
    const expiredTokens = {
      access_token: 'stale',
      refresh_token: 'dead-refresh',
      expires_at: Date.now() - 60 * 60_000,
      refresh_count: 1,
      scope: 'momsdeklaration',
      row_id: 'row-1',
      stored_at: Date.now() - 3 * 60 * 60_000,
    }
    vi.mocked(getTokens)
      .mockResolvedValueOnce(expiredTokens)
      .mockResolvedValueOnce(expiredTokens)
      .mockResolvedValueOnce(expiredTokens)
    vi.mocked(refreshAccessToken).mockRejectedValueOnce(
      new Error(
        'Skatteverket token refresh failed (404): {"error":"Unknown connection for this key","code":"CONNECTOR_NOT_OWNED"}',
      ),
    )

    try {
      await skvRequest(fakeSupabase, 'user-connector-404', 'comp-1', 'GET', '/x', AUDIT)
      expect.fail('expected throw')
    } catch (e) {
      expect(e).toBeInstanceOf(SkatteverketAuthError)
      expect((e as SkatteverketAuthError).code).toBe('SESSION_EXPIRED')
    }
  })

  it('leaves broker 502s (CONNECTOR_SKV_TOKEN_FAILED) as raw errors, never a reconnect flag', async () => {
    // A transient SKV outage behind the broker must not tell the user to
    // reconnect (#1155): only the 404 not-owned dialect is terminal.
    const { getTokens } = await import('../lib/token-store')
    const { refreshAccessToken } = await import('../lib/oauth')
    const expiredTokens = {
      access_token: 'stale',
      refresh_token: 'r',
      expires_at: Date.now() - 60_000,
      refresh_count: 1,
      scope: 'momsdeklaration',
      row_id: 'row-1',
      stored_at: Date.now() - 3_600_000,
    }
    vi.mocked(getTokens)
      .mockResolvedValueOnce(expiredTokens)
      .mockResolvedValueOnce(expiredTokens)
    vi.mocked(refreshAccessToken).mockRejectedValueOnce(
      new Error(
        'Skatteverket token refresh failed (502): {"error":"Skatteverket token exchange failed","code":"CONNECTOR_SKV_TOKEN_FAILED"}',
      ),
    )

    try {
      await skvRequest(fakeSupabase, 'user-connector-502', 'comp-1', 'GET', '/x', AUDIT)
      expect.fail('expected throw')
    } catch (e) {
      expect(e).not.toBeInstanceOf(SkatteverketAuthError)
      expect((e as Error).message).toMatch(/502/)
    }
  })
})

describe('skvRequestWithAuth: connector mode is OFF with own credentials (direct path byte-identical)', () => {
  it('a connector key does not reroute an own-credentials instance', async () => {
    // Hosted, and any self-host running its own SKV client: the direct path
    // must stay exactly as before, connector key or not.
    process.env.SKATTEVERKET_APIGW_CLIENT_ID = 'gw-id'
    process.env.SKATTEVERKET_APIGW_CLIENT_SECRET = 'gw-secret'
    process.env.SKATTEVERKET_API_BASE_URL = 'https://api.test.example/moms'
    const fetchMock = mockFetchStatus(200, '{"ok":true}')

    await skvRequest(fakeSupabase, 'user-1', 'comp-1', 'GET', '/deklarationer', AUDIT)

    const [url, init] = lastFetchCall(fetchMock)
    expect(url).toBe('https://api.test.example/moms/deklarationer')
    const headers = init.headers as Record<string, string>
    expect(headers['Authorization']).toBe('Bearer user-skv-token')
    expect(headers['Client_Id']).toBe('gw-id')
    expect(headers['Client_Secret']).toBe('gw-secret')
    expect(headers['skv_client_correlation_id']).toBeDefined()
    // Nothing connector-shaped leaks to the real upstream.
    expect(headers['X-Connector-Upstream-Authorization']).toBeUndefined()
    expect(headers['X-Connector-Upstream-Content-Type']).toBeUndefined()
    expect(JSON.stringify(headers)).not.toContain('gnubok_ck_')
  })

  it('CONNECT_SKV_CANARY_COMPANIES reroutes only the listed company through the proxy', async () => {
    // Hosted moving to Connect upstream by upstream: a listed company's data
    // calls go through the proxy (no gateway credentials, user Bearer in the
    // upstream-auth header); every other company stays on the direct path.
    process.env.SKATTEVERKET_APIGW_CLIENT_ID = 'gw-id'
    process.env.SKATTEVERKET_APIGW_CLIENT_SECRET = 'gw-secret'
    process.env.SKATTEVERKET_API_BASE_URL = 'https://api.test.example/moms'
    process.env.CONNECT_SKV_CANARY_COMPANIES = 'comp-1'
    const fetchMock = mockFetchStatus(200, '{"ok":true}')

    await skvRequest(fakeSupabase, 'user-1', 'comp-1', 'GET', '/deklarationer', AUDIT)
    const [canaryUrl, canaryInit] = lastFetchCall(fetchMock)
    expect(canaryUrl).toBe('https://app.hosted.example/api/connect/skv/api/moms/deklarationer')
    const canaryHeaders = canaryInit.headers as Record<string, string>
    expect(canaryHeaders['Authorization']).toBe('Bearer gnubok_ck_test')
    expect(canaryHeaders['X-Connector-Upstream-Authorization']).toBe('Bearer user-skv-token')
    expect(canaryHeaders['Client_Id']).toBeUndefined()
    expect(canaryHeaders['Client_Secret']).toBeUndefined()

    await skvRequest(fakeSupabase, 'user-1', 'comp-2', 'GET', '/deklarationer', AUDIT)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    const [directUrl, directInit] = fetchMock.mock.calls[1] as unknown as [string, RequestInit]
    expect(directUrl).toBe('https://api.test.example/moms/deklarationer')
    expect((directInit.headers as Record<string, string>)['Client_Id']).toBe('gw-id')
  })
})

describe('skvRequestWithAuth: system mode is never brokered', () => {
  it('unconfigured system auth on a connector self-host fails with SYSTEM_AUTH_FAILED before any fetch', async () => {
    // System (CCG/ombud) auth is a hosted-only feature: connector mode must
    // not reroute it, and a credential-less self-host fails cleanly.
    const fetchMock = mockFetchStatus(200, '{}')
    try {
      const { skvRequestWithAuth } = await import('../lib/api-client')
      await skvRequestWithAuth({ mode: 'system' }, 'GET', '/x', SYSTEM_AUDIT)
      expect.fail('expected throw')
    } catch (e) {
      expect(e).toBeInstanceOf(SkatteverketAuthError)
      expect((e as SkatteverketAuthError).code).toBe('SYSTEM_AUTH_FAILED')
    }
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

describe('getSkatteverketEnvironment: connector mode', () => {
  it("reports 'prod' in connector mode (hosted resolves the upstream, instance defaults would lie 'test')", () => {
    expect(getSkatteverketEnvironment()).toBe('prod')
  })

  it('keeps the env-based answer when own credentials disable connector mode', () => {
    process.env.SKATTEVERKET_APIGW_CLIENT_ID = 'gw-id'
    expect(getSkatteverketEnvironment()).toBe('test')
    process.env.SKATTEVERKET_API_BASE_URL = 'https://api.skatteverket.se/momsdeklaration/v1'
    expect(getSkatteverketEnvironment()).toBe('prod')
  })
})
