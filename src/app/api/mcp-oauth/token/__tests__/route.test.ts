import { createHash } from 'crypto'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { RESOLVER_FAILURES } from '@/tests/fixtures/company-resolver-failures'

const mocks = vi.hoisted(() => ({
  supabaseFactory: vi.fn(),
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
  logInfo: vi.fn(),
  logWarn: vi.fn(),
}))

vi.mock('@/lib/logger', () => {
  const logger = {
    info: mocks.logInfo,
    warn: mocks.logWarn,
    error: vi.fn(),
    child: (): unknown => logger,
  }
  return { createLogger: () => logger }
})

vi.mock('@/lib/auth/api-keys', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/auth/api-keys')>()
  return {
    ...actual,
    createServiceClientNoCookies: () => mocks.supabaseFactory(),
  }
})

vi.mock('@/lib/auth/oauth-codes', () => ({
  decryptAuthCode: vi.fn(),
  verifyPkce: vi.fn(),
  hashAuthCode: vi.fn(() => 'auth-code-hash'),
}))

vi.mock('@/lib/company/context', () => ({
  getActiveCompanyId: (...args: unknown[]) => mocks.getActiveCompanyId(...args),
}))

import { POST } from '../route'
import { decryptAuthCode, verifyPkce } from '@/lib/auth/oauth-codes'
import {
  ALL_SCOPES,
  STAGING_SCOPES,
  generateRefreshToken,
  hashApiKey,
  hashRefreshToken,
  type ApiKeyScope,
} from '@/lib/auth/api-keys'

function formRequest(body: Record<string, string>) {
  return new Request('http://localhost/api/mcp-oauth/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(body).toString(),
  })
}

const codeExchange = {
  grant_type: 'authorization_code',
  code: 'ciphertext',
  code_verifier: 'verifier',
  redirect_uri: 'https://claude.ai/api/cb',
}

/** The paused-connector lookup answering "not paused". */
const NOT_PAUSED = { data: [], error: null }

/**
 * Query results in the order handleAuthorizationCodeGrant issues them:
 * used-code insert, expired-code cleanup, (role lookup when a company is
 * known), paused connector lookup, create_api_key_with_allowlist RPC. The
 * role step is skipped for companyless grants. A registration lookup (for a
 * redirect URI that is not built in) goes in at index 3, before the pause
 * lookup.
 */
function exchangeResults(role: { role: string } | null | 'skip' = { role: 'owner' }) {
  const results: { data?: unknown; error?: unknown }[] = [
    { data: null, error: null }, // insert into oauth_used_codes
    { data: null, error: null }, // delete expired codes (best-effort)
  ]
  if (role !== 'skip') results.push({ data: role, error: null }) // company_members role
  results.push(NOT_PAUSED) // agent_identities: no paused connector
  results.push({ data: 'key-9', error: null }) // create_api_key_with_allowlist RPC (new key id)
  return results
}

/**
 * Named arguments of the create_api_key_with_allowlist call: the key row and
 * its allowlist rows are one RPC, so this is where the minted key's shape is
 * asserted.
 */
function createKeyArgs(
  supabase: ReturnType<typeof createQueuedMockSupabase>['supabase'],
): Record<string, unknown> {
  const call = supabase.rpc.mock.calls.find((c) => c[0] === 'create_api_key_with_allowlist')
  expect(call).toBeDefined()
  return call![1] as Record<string, unknown>
}

describe('POST /api/mcp-oauth/token', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.getActiveCompanyId.mockResolvedValue('company-1')
    // The refresh grant derives the successor pair from this secret.
    vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'test-service-role-secret')
  })

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  describe('grant_type validation', () => {
    it('rejects unknown grant types', async () => {
      const res = await POST(formRequest({ grant_type: 'password' }))
      expect(res.status).toBe(400)
      const body = await res.json()
      expect(body.error).toBe('unsupported_grant_type')
      // RFC 6749 section 5.2 errors leave the token endpoint under the same rule.
      expect(res.headers.get('Cache-Control')).toBe('no-store')
    })

    it('rejects unsupported content type', async () => {
      const req = new Request('http://localhost/api/mcp-oauth/token', {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain' },
        body: 'grant_type=authorization_code',
      })
      const res = await POST(req)
      expect(res.status).toBe(400)
    })
  })

  describe('authorization_code grant', () => {
    it('returns access_token, refresh_token, and expires_in on success', async () => {
      vi.mocked(decryptAuthCode).mockReturnValue({
        userId: 'user-1',
        codeChallenge: 'challenge',
        redirectUri: 'https://claude.ai/api/cb',
        exp: Date.now() + 60_000,
      })
      vi.mocked(verifyPkce).mockReturnValue(true)

      const { supabase, enqueueMany } = createQueuedMockSupabase()
      mocks.supabaseFactory.mockReturnValue(supabase)
      enqueueMany(exchangeResults())

      const res = await POST(formRequest(codeExchange))
      expect(res.status).toBe(200)
      const body = await res.json()
      expect(body.access_token).toMatch(/^gnubok_sk_/)
      expect(body.refresh_token).toMatch(/^gnubok_rt_/)
      expect(body.token_type).toBe('Bearer')
      expect(body.expires_in).toBe(3600)
      // RFC 6749 section 5.1: a response that carries tokens is never cached.
      expect(res.headers.get('Cache-Control')).toBe('no-store')
      expect(res.headers.get('Pragma')).toBe('no-cache')
    })

    describe('spending the code', () => {
      beforeEach(() => {
        vi.mocked(decryptAuthCode).mockReturnValue({
          userId: 'user-1',
          codeChallenge: 'challenge',
          redirectUri: 'https://claude.ai/api/cb',
          companyId: 'company-1',
          exp: Date.now() + 60_000,
        })
        vi.mocked(verifyPkce).mockReturnValue(true)
      })

      // Whether it was used is not known: no key is minted, and the client is
      // not told that its fresh code is used up.
      it.each(RESOLVER_FAILURES)('answers temporarily_unavailable and mints no key when the database does not answer: %s', async (_case, error) => {
        const { supabase, enqueue } = createQueuedMockSupabase()
        mocks.supabaseFactory.mockReturnValue(supabase)
        enqueue({ error })

        const res = await POST(formRequest(codeExchange))
        expect(res.status).toBe(503)
        expect(res.headers.get('Retry-After')).toBe('5')
        expect(res.headers.get('Cache-Control')).toBe('no-store')
        const body = await res.json()
        expect(body.error).toBe('temporarily_unavailable')
        expect(body).not.toHaveProperty('access_token')
        expect(body.error_description).toMatch(/^[\x20-\x21\x23-\x5B\x5D-\x7E]+$/)
        expect(supabase.rpc).not.toHaveBeenCalled()
      })

      it.each(['42501', '42P01'])('answers server_error, and no wait, for a fault that stays (%s)', async (code) => {
        const { supabase, enqueue } = createQueuedMockSupabase()
        mocks.supabaseFactory.mockReturnValue(supabase)
        enqueue({ error: { code, message: 'x' } })

        const res = await POST(formRequest(codeExchange))
        expect(res.status).toBe(500)
        expect(res.headers.get('Retry-After')).toBeNull()
        expect(await res.json()).toEqual({ error: 'server_error', error_description: 'The authorization code could not be checked' })
        expect(supabase.rpc).not.toHaveBeenCalled()
      })

      it('answers an OAuth error, uncached, when a read after the code was spent throws', async () => {
        vi.mocked(decryptAuthCode).mockReturnValue({
          userId: 'user-1',
          codeChallenge: 'challenge',
          redirectUri: 'https://claude.ai/api/cb',
          exp: Date.now() + 60_000,
        })
        mocks.getActiveCompanyId.mockRejectedValue(new Error('company not resolved'))
        const { supabase, enqueueMany } = createQueuedMockSupabase()
        mocks.supabaseFactory.mockReturnValue(supabase)
        enqueueMany([{}, {}])

        const res = await POST(formRequest(codeExchange))
        expect(res.status).toBe(500)
        expect(res.headers.get('Cache-Control')).toBe('no-store')
        expect(await res.json()).toEqual({ error: 'server_error', error_description: 'The request could not be completed' })
        expect(supabase.rpc).not.toHaveBeenCalled()
      })

      it('mints no key when the client behind the redirect URI could not be read', async () => {
        // Read as "no client" it would skip the client's own authentication.
        vi.mocked(decryptAuthCode).mockReturnValue({
          userId: 'user-1',
          codeChallenge: 'challenge',
          redirectUri: 'https://tool.example/cb',
          companyId: 'company-1',
          exp: Date.now() + 60_000,
        })
        const { supabase, enqueueMany } = createQueuedMockSupabase()
        mocks.supabaseFactory.mockReturnValue(supabase)
        const down = { error: RESOLVER_FAILURES[0][1] }
        enqueueMany([{}, {}, { data: { role: 'owner' } }, down, down, down, down])

        const res = await POST(formRequest({ ...codeExchange, redirect_uri: 'https://tool.example/cb' }))
        expect(res.status).toBe(500)
        // The code is spent by now, so repeating cannot help.
        expect((await res.json()).error).toBe('server_error')
        expect(supabase.rpc).not.toHaveBeenCalled()
      })
    })

    it('mints an unbound key (company_id null) when the user has no company yet', async () => {
      // Signup inside the OAuth popup (issue #1814): the account exists, the
      // company does not. The key is stored unbound and validateApiKey binds
      // it on the first call after the company is created. No company means
      // no role to cap against: the consented scopes go through as-is.
      vi.mocked(decryptAuthCode).mockReturnValue({
        userId: 'user-1',
        codeChallenge: 'challenge',
        redirectUri: 'https://claude.ai/api/cb',
        scopes: ['companies:read', 'companies:write'],
        companyId: null,
        exp: Date.now() + 60_000,
      })
      vi.mocked(verifyPkce).mockReturnValue(true)
      mocks.getActiveCompanyId.mockResolvedValueOnce(null)

      const { supabase, enqueueMany, findCall } = createQueuedMockSupabase()
      mocks.supabaseFactory.mockReturnValue(supabase)
      enqueueMany(exchangeResults('skip'))

      const res = await POST(formRequest(codeExchange))
      expect(res.status).toBe(200)
      const body = await res.json()
      expect(body.access_token).toMatch(/^gnubok_sk_/)
      expect(body.scope).toBe('companies:read companies:write')

      const created = createKeyArgs(supabase)
      expect(created.p_user_id).toBe('user-1')
      expect(created.p_company_id).toBeNull()
      expect(created.p_company_ids).toBeNull()
      expect(findCall('company_members', 'select')).toBeUndefined()
    })

    it('records which built-in client minted the key, from the redirect URI in the code', async () => {
      vi.mocked(decryptAuthCode).mockReturnValue({
        userId: 'user-1',
        codeChallenge: 'challenge',
        redirectUri: 'https://chatgpt.com/connector_platform_oauth_redirect',
        exp: Date.now() + 60_000,
      })
      vi.mocked(verifyPkce).mockReturnValue(true)

      const { supabase, enqueueMany } = createQueuedMockSupabase()
      mocks.supabaseFactory.mockReturnValue(supabase)
      enqueueMany(exchangeResults())

      const res = await POST(formRequest({ ...codeExchange, redirect_uri: 'https://chatgpt.com/connector_platform_oauth_redirect' }))
      expect(res.status).toBe(200)
      expect(createKeyArgs(supabase).p_client).toBe('chatgpt')
    })

    it('records gemini for a Gemini custom-app callback on Google\'s relay', async () => {
      const redirectUri = 'https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-1234567890-app_accounted_se'
      vi.mocked(decryptAuthCode).mockReturnValue({ userId: 'user-1', codeChallenge: 'challenge', redirectUri, exp: Date.now() + 60_000 })
      vi.mocked(verifyPkce).mockReturnValue(true)

      const { supabase, enqueueMany } = createQueuedMockSupabase()
      mocks.supabaseFactory.mockReturnValue(supabase)
      enqueueMany(exchangeResults())

      const res = await POST(formRequest({ ...codeExchange, redirect_uri: redirectUri }))
      expect(res.status).toBe(200)
      expect(createKeyArgs(supabase).p_client).toBe('gemini')
    })

    it("records copilot for a Copilot Studio connector on Power Platform's consent callback", async () => {
      const redirectUri = 'https://global.consent.azure-apim.net/redirect/cr7d9-5fmonday-20mcp-20test-2077-5f0f516cbecf05asda'
      vi.mocked(decryptAuthCode).mockReturnValue({ userId: 'user-1', codeChallenge: 'challenge', redirectUri, exp: Date.now() + 60_000 })
      vi.mocked(verifyPkce).mockReturnValue(true)

      const { supabase, enqueueMany } = createQueuedMockSupabase()
      mocks.supabaseFactory.mockReturnValue(supabase)
      enqueueMany(exchangeResults())

      const res = await POST(formRequest({ ...codeExchange, redirect_uri: redirectUri }))
      expect(res.status).toBe(200)
      expect(createKeyArgs(supabase).p_client).toBe('copilot')
    })

    it("records native_app for an app's own reverse-domain scheme", async () => {
      const redirectUri = 'se.example.dashboard:/oauth/callback'
      vi.mocked(decryptAuthCode).mockReturnValue({ userId: 'user-1', codeChallenge: 'challenge', redirectUri, exp: Date.now() + 60_000 })
      vi.mocked(verifyPkce).mockReturnValue(true)

      const { supabase, enqueueMany } = createQueuedMockSupabase()
      mocks.supabaseFactory.mockReturnValue(supabase)
      enqueueMany(exchangeResults())

      const res = await POST(formRequest({ ...codeExchange, redirect_uri: redirectUri }))
      expect(res.status).toBe(200)
      expect(createKeyArgs(supabase).p_client).toBe('native_app')
    })

    it('stores client null for a redirect URI without a live registration', async () => {
      vi.mocked(decryptAuthCode).mockReturnValue({
        userId: 'user-1',
        codeChallenge: 'challenge',
        redirectUri: 'https://agent.testbrand.example/oauth/callback',
        exp: Date.now() + 60_000,
      })
      vi.mocked(verifyPkce).mockReturnValue(true)

      const { supabase, enqueueMany } = createQueuedMockSupabase()
      mocks.supabaseFactory.mockReturnValue(supabase)
      // Not a built-in client: the route looks the redirect URI up among the
      // live registrations first (none here), then mints the key.
      const results = exchangeResults()
      results.splice(3, 0, { data: null, error: null })
      enqueueMany(results)

      const res = await POST(formRequest({ ...codeExchange, redirect_uri: 'https://agent.testbrand.example/oauth/callback' }))
      expect(res.status).toBe(200)
      expect(createKeyArgs(supabase).p_client).toBeNull()
    })

    it('stores a registered client reference without changing the OAuth key classification', async () => {
      const redirectUri = 'https://agent.testbrand.example/oauth/callback'
      vi.mocked(decryptAuthCode).mockReturnValue({ userId: 'user-1', codeChallenge: 'challenge', redirectUri, exp: Date.now() + 60_000 })
      vi.mocked(verifyPkce).mockReturnValue(true)
      const { supabase, enqueueMany, findCall } = createQueuedMockSupabase()
      mocks.supabaseFactory.mockReturnValue(supabase)
      const results = exchangeResults()
      // No partner row for the host, then the user's own registration of the
      // URI: several users may each hold one (crm#1654).
      results.splice(3, 0, { data: [], error: null }, { data: [{ id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', user_id: 'user-1', client_name: 'Agent' }], error: null })
      enqueueMany(results)
      const res = await POST(formRequest({ ...codeExchange, redirect_uri: redirectUri }))
      expect(res.status).toBe(200)
      // The key is minted by the atomic RPC, never a direct insert.
      expect(createKeyArgs(supabase)).toMatchObject({
        p_client: 'registered:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        p_name: 'MCP-klient (OAuth)',
      })
      expect(findCall('api_keys', 'insert')).toBeUndefined()
      expect(findCall('oauth_client_registrations', 'eq')).toEqual(['redirect_uri', redirectUri])
      expect(findCall('oauth_client_registrations', 'is')).toEqual(['revoked_at', null])
    })

    it('stores a partner client as partner:<slug> and never reads the member registrations', async () => {
      const redirectUri = 'https://partner.example.com/oauth/callback'
      vi.mocked(decryptAuthCode).mockReturnValue({ userId: 'user-1', codeChallenge: 'challenge', redirectUri, exp: Date.now() + 60_000 })
      vi.mocked(verifyPkce).mockReturnValue(true)
      const { supabase, enqueueMany, findCall } = createQueuedMockSupabase()
      mocks.supabaseFactory.mockReturnValue(supabase)
      const results = exchangeResults()
      results.splice(
        3,
        0,
        {
          data: [{ id: 'p-1', slug: 'acme', name: 'Acme', host: 'partner.example.com', path: '/oauth/callback', match: 'exact', created_at: '2026-11-19T12:00:00Z' }],
          error: null,
        },
        { data: 'public', error: null }, // oauth_client_authentication: the partner holds no secret
      )
      enqueueMany(results)
      const res = await POST(formRequest({ ...codeExchange, redirect_uri: redirectUri }))
      expect(res.status).toBe(200)
      expect(createKeyArgs(supabase)).toMatchObject({ p_client: 'partner:acme', p_name: 'MCP-klient (OAuth)' })
      expect(findCall('oauth_partner_clients', 'eq')).toEqual(['host', 'partner.example.com'])
      expect(findCall('oauth_client_registrations', 'eq')).toBeUndefined()
      // A code from before /authorize bound the client is checked all the same.
      expect(supabase.rpc).toHaveBeenCalledWith('oauth_client_authentication', {
        p_client: 'partner:acme',
        p_client_id: null,
        p_client_secret_hash: null,
      })
    })

    describe('a partner client with a per-minute limit for byrå users', () => {
      const redirectUri = 'https://partner.example.com/oauth/callback'
      const partnerExchange = (afterKey: { data?: unknown; error?: unknown }[]) => {
        vi.mocked(decryptAuthCode).mockReturnValue({ userId: 'user-1', codeChallenge: 'challenge', redirectUri, exp: Date.now() + 60_000 })
        vi.mocked(verifyPkce).mockReturnValue(true)
        const q = createQueuedMockSupabase()
        mocks.supabaseFactory.mockReturnValue(q.supabase)
        const results = exchangeResults()
        results.splice(
          3,
          0,
          { data: [{ id: 'p-1', slug: 'acme', name: 'Acme', host: 'partner.example.com', path: '/oauth/callback', match: 'exact', created_at: '2026-11-19T12:00:00Z' }], error: null },
          { data: 'public', error: null }, // oauth_client_authentication: no secret
        )
        q.enqueueMany([...results, ...afterKey])
        return q
      }
      const byraMember = { data: [{ team_id: 't-1', role: 'member', teams: { id: 't-1', name: 'Byrå', kind: 'byra', created_at: '2026-10-01T00:00:00Z' } }], error: null }

      it("sets the partner's limit on the new key of a user who works in a byrå team", async () => {
        const { findCall, findCalls } = partnerExchange([
          { data: [{ byra_rate_limit_rpm: 600 }], error: null }, // the partner row's limit
          byraMember, // team_members: a byrå team
          { data: null, error: null }, // api_keys update
        ])
        const res = await POST(formRequest({ ...codeExchange, redirect_uri: redirectUri }))
        expect(res.status).toBe(200)
        expect(findCalls('oauth_partner_clients', 'eq')).toContainEqual(['slug', 'acme'])
        expect(findCall('api_keys', 'update')).toEqual([{ rate_limit_rpm: 600 }])
        expect(findCall('api_keys', 'eq')?.[0]).toBe('key_hash')
      })

      it('keeps the default for a user in no byrå team, and for a partner without a limit', async () => {
        const noTeam = partnerExchange([{ data: [{ byra_rate_limit_rpm: 600 }], error: null }, { data: [], error: null }])
        expect((await POST(formRequest({ ...codeExchange, redirect_uri: redirectUri }))).status).toBe(200)
        expect(noTeam.findCall('api_keys', 'update')).toBeUndefined()

        const noLimit = partnerExchange([{ data: [{ byra_rate_limit_rpm: null }], error: null }])
        expect((await POST(formRequest({ ...codeExchange, redirect_uri: redirectUri }))).status).toBe(200)
        expect(noLimit.findCall('api_keys', 'update')).toBeUndefined()
      })

      it('never sets more than the ceiling, and a failed read sets nothing', async () => {
        const high = partnerExchange([{ data: [{ byra_rate_limit_rpm: 5000 }], error: null }, byraMember, { data: null, error: null }])
        expect((await POST(formRequest({ ...codeExchange, redirect_uri: redirectUri }))).status).toBe(200)
        expect(high.findCall('api_keys', 'update')).toEqual([{ rate_limit_rpm: 1000 }])

        const failed = partnerExchange([{ data: null, error: { code: '42501', message: 'denied' } }])
        expect((await POST(formRequest({ ...codeExchange, redirect_uri: redirectUri }))).status).toBe(200)
        expect(failed.findCall('api_keys', 'update')).toBeUndefined()
      })
    })

    it('rejects an already-used auth code (replay)', async () => {
      vi.mocked(decryptAuthCode).mockReturnValue({
        userId: 'user-1',
        codeChallenge: 'challenge',
        redirectUri: 'https://claude.ai/api/cb',
        exp: Date.now() + 60_000,
      })
      vi.mocked(verifyPkce).mockReturnValue(true)

      const { supabase, enqueue } = createQueuedMockSupabase()
      mocks.supabaseFactory.mockReturnValue(supabase)
      enqueue({ data: null, error: { code: '23505', message: 'duplicate key value violates unique constraint "oauth_used_codes_pkey"' } })

      const res = await POST(formRequest(codeExchange))
      expect(res.status).toBe(400)
      const body = await res.json()
      expect(body.error).toBe('invalid_grant')
    })

    it('rejects when PKCE verification fails', async () => {
      vi.mocked(decryptAuthCode).mockReturnValue({
        userId: 'user-1',
        codeChallenge: 'challenge',
        redirectUri: 'https://claude.ai/api/cb',
        exp: Date.now() + 60_000,
      })
      vi.mocked(verifyPkce).mockReturnValue(false)

      const res = await POST(formRequest({ ...codeExchange, code_verifier: 'wrong' }))
      expect(res.status).toBe(400)
      const body = await res.json()
      expect(body.error).toBe('invalid_grant')
      expect(body.error_description).toContain('PKCE')
    })
  })

  describe('company binding and role cap', () => {
    beforeEach(() => {
      vi.mocked(verifyPkce).mockReturnValue(true)
    })

    it('binds the key to the company carried in the code instead of re-resolving the active company', async () => {
      // The consent page showed company-7 and capped the grant to the user's
      // role there; the key must land on that company, not on whatever the
      // user switched to in the meantime.
      vi.mocked(decryptAuthCode).mockReturnValue({
        userId: 'user-1',
        codeChallenge: 'challenge',
        redirectUri: 'https://claude.ai/api/cb',
        scopes: ['reports:read'],
        companyId: 'company-7',
        exp: Date.now() + 60_000,
      })

      const { supabase, enqueueMany, findCalls } = createQueuedMockSupabase()
      mocks.supabaseFactory.mockReturnValue(supabase)
      enqueueMany(exchangeResults({ role: 'member' }))

      const res = await POST(formRequest(codeExchange))
      expect(res.status).toBe(200)

      expect(mocks.getActiveCompanyId).not.toHaveBeenCalled()
      expect(createKeyArgs(supabase).p_company_id).toBe('company-7')
      // The role lookup ran against that same company.
      const eqArgs = findCalls('company_members', 'eq')
      expect(eqArgs).toContainEqual(['company_id', 'company-7'])
      expect(eqArgs).toContainEqual(['user_id', 'user-1'])
    })

    it('viewer consent yields a read-only key even when the code carries write scopes', async () => {
      vi.mocked(decryptAuthCode).mockReturnValue({
        userId: 'user-1',
        codeChallenge: 'challenge',
        redirectUri: 'https://claude.ai/api/cb',
        scopes: ['transactions:read', 'transactions:write', 'pending_operations:approve', 'reports:read'],
        companyId: 'company-1',
        exp: Date.now() + 60_000,
      })

      const { supabase, enqueueMany } = createQueuedMockSupabase()
      mocks.supabaseFactory.mockReturnValue(supabase)
      enqueueMany(exchangeResults({ role: 'viewer' }))

      const res = await POST(formRequest(codeExchange))
      expect(res.status).toBe(200)
      const body = await res.json()
      expect(body.scope.split(' ').sort()).toEqual(['reports:read', 'transactions:read'])

      const created = createKeyArgs(supabase)
      expect(created.p_scopes).toEqual(['transactions:read', 'reports:read'])
      expect(created.p_sod_acknowledged_at).toBeNull()
      expect(created.p_sod_acknowledged_by).toBeNull()
    })

    it('viewer whose code carries only write scopes falls back to the read-only defaults', async () => {
      vi.mocked(decryptAuthCode).mockReturnValue({
        userId: 'user-1',
        codeChallenge: 'challenge',
        redirectUri: 'https://claude.ai/api/cb',
        scopes: ['bookkeeping:write'],
        companyId: 'company-1',
        exp: Date.now() + 60_000,
      })

      const { supabase, enqueueMany } = createQueuedMockSupabase()
      mocks.supabaseFactory.mockReturnValue(supabase)
      enqueueMany(exchangeResults({ role: 'viewer' }))

      const res = await POST(formRequest(codeExchange))
      expect(res.status).toBe(200)
      const granted = (await res.json()).scope.split(' ')
      expect(granted).toContain('reports:read')
      expect(granted).not.toContain('bookkeeping:write')
      expect(granted.every((s: string) => s.endsWith(':read'))).toBe(true)
    })

    it('membership removed between consent and exchange caps to read-only', async () => {
      vi.mocked(decryptAuthCode).mockReturnValue({
        userId: 'user-1',
        codeChallenge: 'challenge',
        redirectUri: 'https://claude.ai/api/cb',
        scopes: ['transactions:read', 'transactions:write'],
        companyId: 'company-1',
        exp: Date.now() + 60_000,
      })

      const { supabase, enqueueMany } = createQueuedMockSupabase()
      mocks.supabaseFactory.mockReturnValue(supabase)
      enqueueMany(exchangeResults(null))

      const res = await POST(formRequest(codeExchange))
      expect(res.status).toBe(200)
      expect((await res.json()).scope).toBe('transactions:read')
    })

    it('records the segregation-of-duties acknowledgement when stage and approve are both granted', async () => {
      // Mirrors app/api/settings/api-keys: the combination is allowed for a
      // writer role but leaves a durable self-attestation on the key row.
      vi.mocked(decryptAuthCode).mockReturnValue({
        userId: 'user-1',
        codeChallenge: 'challenge',
        redirectUri: 'https://claude.ai/api/cb',
        scopes: ['transactions:write', 'pending_operations:approve'],
        companyId: 'company-1',
        exp: Date.now() + 60_000,
      })

      const { supabase, enqueueMany } = createQueuedMockSupabase()
      mocks.supabaseFactory.mockReturnValue(supabase)
      enqueueMany(exchangeResults({ role: 'member' }))

      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const res = await POST(formRequest(codeExchange))
      warn.mockRestore()
      expect(res.status).toBe(200)

      const created = createKeyArgs(supabase)
      expect(created.p_scopes).toEqual(['transactions:write', 'pending_operations:approve'])
      expect(typeof created.p_sod_acknowledged_at).toBe('string')
      expect(created.p_sod_acknowledged_by).toBe('user-1')
    })

    it('records no acknowledgement for a non-conflicting grant', async () => {
      vi.mocked(decryptAuthCode).mockReturnValue({
        userId: 'user-1',
        codeChallenge: 'challenge',
        redirectUri: 'https://claude.ai/api/cb',
        scopes: ['transactions:write', 'pending_operations:read'],
        companyId: 'company-1',
        exp: Date.now() + 60_000,
      })

      const { supabase, enqueueMany } = createQueuedMockSupabase()
      mocks.supabaseFactory.mockReturnValue(supabase)
      enqueueMany(exchangeResults({ role: 'owner' }))

      const res = await POST(formRequest(codeExchange))
      expect(res.status).toBe(200)
      expect(createKeyArgs(supabase).p_sod_acknowledged_at).toBeNull()
    })

    // Issue #3408: the consent click counts as the acknowledgement only when
    // the key really gets both halves of the conflict, after the role cap.
    describe('acknowledgement only when approve and a staging scope are both granted', () => {
      async function exchange(scopes: ApiKeyScope[], role = 'owner') {
        vi.mocked(decryptAuthCode).mockReturnValue({
          userId: 'user-1',
          codeChallenge: 'challenge',
          redirectUri: 'https://claude.ai/api/cb',
          scopes,
          companyId: 'company-1',
          exp: Date.now() + 60_000,
        })
        const { supabase, enqueueMany } = createQueuedMockSupabase()
        mocks.supabaseFactory.mockReturnValue(supabase)
        enqueueMany(exchangeResults({ role }))
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
        const res = await POST(formRequest(codeExchange))
        warn.mockRestore()
        expect(res.status).toBe(200)
        return createKeyArgs(supabase)
      }

      it('records nothing for the default one-click grant (every scope except approve)', async () => {
        const created = await exchange(ALL_SCOPES.filter((s) => s !== 'pending_operations:approve'))
        expect(created.p_scopes).toContain('transactions:write')
        expect(created.p_sod_acknowledged_at).toBeNull()
        expect(created.p_sod_acknowledged_by).toBeNull()
      })

      it('records nothing for approve without any staging scope', async () => {
        const created = await exchange([
          'transactions:read',
          'pending_operations:read',
          'pending_operations:approve',
          // Writes that stage nothing (memory, webhooks) are not half of the conflict.
          'agent:write',
          'webhooks:manage',
        ])
        expect(created.p_scopes).toContain('pending_operations:approve')
        expect(created.p_sod_acknowledged_at).toBeNull()
        expect(created.p_sod_acknowledged_by).toBeNull()
      })

      it.each(STAGING_SCOPES)('records it for approve together with %s', async (stagingScope) => {
        const created = await exchange([stagingScope, 'pending_operations:approve'])
        expect(typeof created.p_sod_acknowledged_at).toBe('string')
        expect(created.p_sod_acknowledged_by).toBe('user-1')
      })

      it('records it when an owner ticked approve on top of the full default', async () => {
        const created = await exchange([...ALL_SCOPES])
        expect(typeof created.p_sod_acknowledged_at).toBe('string')
        expect(created.p_sod_acknowledged_by).toBe('user-1')
      })

      it('records nothing when the role cap strips the staging half before the key is minted', async () => {
        const created = await exchange(['transactions:write', 'pending_operations:approve', 'reports:read'], 'viewer')
        expect(created.p_scopes).toEqual(['reports:read'])
        expect(created.p_sod_acknowledged_at).toBeNull()
      })
    })

    it('returns 500 and mints no key when the role lookup fails', async () => {
      vi.mocked(decryptAuthCode).mockReturnValue({
        userId: 'user-1',
        codeChallenge: 'challenge',
        redirectUri: 'https://claude.ai/api/cb',
        scopes: ['transactions:read'],
        companyId: 'company-1',
        exp: Date.now() + 60_000,
      })

      const { supabase, enqueueMany } = createQueuedMockSupabase()
      mocks.supabaseFactory.mockReturnValue(supabase)
      enqueueMany([
        { data: null, error: null },
        { data: null, error: null },
        { data: null, error: { message: 'connection reset' } },
      ])

      const error = vi.spyOn(console, 'error').mockImplementation(() => {})
      const res = await POST(formRequest(codeExchange))
      error.mockRestore()
      expect(res.status).toBe(500)
      expect((await res.json()).error).toBe('server_error')
      expect(supabase.rpc).not.toHaveBeenCalled()
    })
  })

  describe('company allowlist (per-key company scoping)', () => {
    const A = '11111111-1111-4111-8111-111111111111'
    const B = '22222222-2222-4222-8222-222222222222'

    beforeEach(() => {
      vi.mocked(verifyPkce).mockReturnValue(true)
    })

    function codeWith(companyId: string | null, companyIds: unknown) {
      vi.mocked(decryptAuthCode).mockReturnValue({
        userId: 'user-1',
        codeChallenge: 'challenge',
        redirectUri: 'https://claude.ai/api/cb',
        scopes: ['reports:read'],
        companyId,
        companyIds: companyIds as string[] | null,
        exp: Date.now() + 60_000,
      })
    }

    it('passes the consented companies to the RPC so key and allowlist rows are one transaction', async () => {
      codeWith(A, [A, B])
      const { supabase, enqueueMany, findCall } = createQueuedMockSupabase()
      mocks.supabaseFactory.mockReturnValue(supabase)
      enqueueMany([
        { data: null, error: null }, // oauth_used_codes insert
        { data: null, error: null }, // expired-code cleanup
        { data: { role: 'owner' }, error: null }, // role lookup in the default company
        NOT_PAUSED, // agent_identities pause lookup
        { data: 'key-9', error: null }, // create_api_key_with_allowlist RPC
      ])

      const res = await POST(formRequest(codeExchange))
      expect(res.status).toBe(200)

      expect(supabase.rpc).toHaveBeenCalledTimes(1)
      const created = createKeyArgs(supabase)
      expect(created.p_company_id).toBe(A)
      expect(created.p_company_ids).toEqual([A, B])
      expect(created.p_name).toBe('MCP-klient (OAuth)')
      expect(created.p_mode).toBeNull()
      expect(created.p_unattended_commit_limit).toBeNull()
      expect(typeof created.p_refresh_token_hash).toBe('string')
      // Never a separate allowlist insert, never a compensating revoke.
      expect(findCall('api_key_companies', 'insert')).toBeUndefined()
      expect(findCall('api_keys', 'insert')).toBeUndefined()
      expect(findCall('api_keys', 'update')).toBeUndefined()
    })

    it('falls back to the first allowed company as default when the consented one is outside the allowlist', async () => {
      // /authorize guarantees the default sits inside the selection; the
      // code is still a hostile boundary, so a default outside it is fixed
      // here rather than trusted.
      codeWith('company-elsewhere', [B])
      const { supabase, enqueueMany, findCalls } = createQueuedMockSupabase()
      mocks.supabaseFactory.mockReturnValue(supabase)
      enqueueMany([
        { data: null, error: null },
        { data: null, error: null },
        { data: { role: 'owner' }, error: null },
        NOT_PAUSED,
        { data: 'key-9', error: null },
      ])

      const res = await POST(formRequest(codeExchange))
      expect(res.status).toBe(200)
      const created = createKeyArgs(supabase)
      expect(created.p_company_id).toBe(B)
      expect(created.p_company_ids).toEqual([B])
      // The role cap ran against the effective default, not the stale one.
      expect(findCalls('company_members', 'eq')).toContainEqual(['company_id', B])
      expect(mocks.getActiveCompanyId).not.toHaveBeenCalled()
    })

    it('answers server_error and hands out no key when the RPC fails', async () => {
      // One transaction: a refused allowlist (or any failure) leaves no key
      // row behind, so there is nothing to revoke and nothing to return.
      codeWith(A, [A, B])
      const { supabase, enqueueMany, findCall } = createQueuedMockSupabase()
      mocks.supabaseFactory.mockReturnValue(supabase)
      enqueueMany([
        { data: null, error: null },
        { data: null, error: null },
        { data: { role: 'owner' }, error: null },
        NOT_PAUSED,
        { data: null, error: { code: '42501', message: 'user is not a live member of company' } }, // RPC
      ])

      const error = vi.spyOn(console, 'error').mockImplementation(() => {})
      const res = await POST(formRequest(codeExchange))
      error.mockRestore()

      expect(res.status).toBe(500)
      const body = await res.json()
      expect(body.error).toBe('server_error')
      expect(body.access_token).toBeUndefined()
      expect(body.refresh_token).toBeUndefined()

      // No compensation path: nothing was written outside the transaction.
      expect(findCall('api_keys', 'update')).toBeUndefined()
      expect(findCall('api_keys', 'insert')).toBeUndefined()
      expect(findCall('api_key_companies', 'insert')).toBeUndefined()
    })

    it('passes null for an unrestricted consent (companyIds null)', async () => {
      codeWith(A, null)
      const { supabase, enqueueMany } = createQueuedMockSupabase()
      mocks.supabaseFactory.mockReturnValue(supabase)
      enqueueMany(exchangeResults({ role: 'owner' }))

      const res = await POST(formRequest(codeExchange))
      expect(res.status).toBe(200)
      const created = createKeyArgs(supabase)
      expect(created.p_company_ids).toBeNull()
      expect(created.p_company_id).toBe(A)
    })

    it('passes null when the code predates the allowlist field (companyIds absent)', async () => {
      codeWith(A, undefined)
      const { supabase, enqueueMany } = createQueuedMockSupabase()
      mocks.supabaseFactory.mockReturnValue(supabase)
      enqueueMany(exchangeResults({ role: 'owner' }))

      const res = await POST(formRequest(codeExchange))
      expect(res.status).toBe(200)
      expect(createKeyArgs(supabase).p_company_ids).toBeNull()
    })

    it('drops non-uuid entries and keeps the valid ones (narrows, never widens)', async () => {
      codeWith(A, ['nope', A, 42, A])
      const { supabase, enqueueMany } = createQueuedMockSupabase()
      mocks.supabaseFactory.mockReturnValue(supabase)
      enqueueMany(exchangeResults({ role: 'owner' }))

      const res = await POST(formRequest(codeExchange))
      expect(res.status).toBe(200)
      expect(createKeyArgs(supabase).p_company_ids).toEqual([A])
    })

    it.each([
      ['no uuid-shaped entries', ['nope', 42]],
      ['an empty list', []],
      ['a non-array value', A],
    ])('fails closed with invalid_grant and mints no key for an allowlist with %s', async (_label, companyIds) => {
      // A present allowlist that parses to nothing must never be read as
      // "unrestricted": that would mint a key reaching every company from a
      // consent that ticked a subset.
      codeWith(A, companyIds)
      const { supabase, enqueueMany, findCall } = createQueuedMockSupabase()
      mocks.supabaseFactory.mockReturnValue(supabase)
      enqueueMany(exchangeResults({ role: 'owner' }))

      const res = await POST(formRequest(codeExchange))
      expect(res.status).toBe(400)
      const body = await res.json()
      expect(body.error).toBe('invalid_grant')
      expect(body.access_token).toBeUndefined()
      expect(body.refresh_token).toBeUndefined()
      expect(supabase.rpc).not.toHaveBeenCalled()
      expect(findCall('oauth_used_codes', 'insert')).toBeUndefined()
    })
  })

  describe('read-only companies (per-company access level)', () => {
    const A = '11111111-1111-4111-8111-111111111111'
    const B = '22222222-2222-4222-8222-222222222222'
    const C = '33333333-3333-4333-8333-333333333333'

    beforeEach(() => {
      vi.mocked(verifyPkce).mockReturnValue(true)
    })

    function codeWith(companyIds: unknown, readOnlyCompanyIds: unknown) {
      vi.mocked(decryptAuthCode).mockReturnValue({
        userId: 'user-1',
        codeChallenge: 'challenge',
        redirectUri: 'https://claude.ai/api/cb',
        scopes: ['reports:read', 'invoices:write'],
        companyId: A,
        companyIds: companyIds as string[] | null,
        readOnlyCompanyIds: readOnlyCompanyIds as string[] | null,
        exp: Date.now() + 60_000,
      })
    }

    it('passes the read-only companies to the same RPC call as the key and its allowlist', async () => {
      codeWith([A, B], [B])
      const { supabase, enqueueMany } = createQueuedMockSupabase()
      mocks.supabaseFactory.mockReturnValue(supabase)
      enqueueMany(exchangeResults({ role: 'owner' }))

      const res = await POST(formRequest(codeExchange))
      expect(res.status).toBe(200)
      expect(supabase.rpc).toHaveBeenCalledTimes(1)
      const created = createKeyArgs(supabase)
      expect(created.p_company_ids).toEqual([A, B])
      expect(created.p_read_only_company_ids).toEqual([B])
    })

    it('passes null when the code carries no read-only company (absent or null)', async () => {
      for (const readOnly of [undefined, null]) {
        codeWith([A, B], readOnly)
        const { supabase, enqueueMany } = createQueuedMockSupabase()
        mocks.supabaseFactory.mockReturnValue(supabase)
        enqueueMany(exchangeResults({ role: 'owner' }))

        const res = await POST(formRequest(codeExchange))
        expect(res.status).toBe(200)
        expect(createKeyArgs(supabase).p_read_only_company_ids).toBeNull()
      }
    })

    it.each([
      ['an empty list', [A, B], []],
      ['a non-array value', [A, B], B],
      // Unlike the allowlist, dropping a bad entry here would WIDEN the key
      // (a company meant read-only would get write), so one bad entry
      // refuses the whole code.
      ['one entry that is not a uuid', [A, B], ['nope', B]],
      ['a company outside the allowlist', [A, B], [C]],
      ['an unrestricted key', null, [A]],
    ])('fails closed with invalid_grant and mints no key for a read-only list with %s', async (_label, companyIds, readOnly) => {
      codeWith(companyIds, readOnly)
      const { supabase, enqueueMany, findCall } = createQueuedMockSupabase()
      mocks.supabaseFactory.mockReturnValue(supabase)
      enqueueMany(exchangeResults({ role: 'owner' }))

      const res = await POST(formRequest(codeExchange))
      expect(res.status).toBe(400)
      const body = await res.json()
      expect(body.error).toBe('invalid_grant')
      expect(body.access_token).toBeUndefined()
      expect(supabase.rpc).not.toHaveBeenCalled()
      expect(findCall('oauth_used_codes', 'insert')).toBeUndefined()
    })
  })

  describe('paused agent', () => {
    beforeEach(() => {
      vi.mocked(verifyPkce).mockReturnValue(true)
    })

    it('refuses the exchange before any key exists when the connector of this user and client is paused', async () => {
      vi.mocked(decryptAuthCode).mockReturnValue({
        userId: 'user-1',
        codeChallenge: 'challenge',
        redirectUri: 'https://claude.ai/api/cb',
        exp: Date.now() + 60_000,
      })
      const { supabase, enqueueMany, findCall, findCalls } = createQueuedMockSupabase()
      mocks.supabaseFactory.mockReturnValue(supabase)
      const results = exchangeResults()
      results[3] = { data: [{ id: 'identity-1' }], error: null } // a paused connector
      enqueueMany(results)

      const res = await POST(formRequest(codeExchange))
      expect(res.status).toBe(400)
      const body = await res.json()
      expect(body.error).toBe('invalid_grant')
      expect(body.error_description).toMatch(/^AGENT_PAUSED: /)
      expect(body.access_token).toBeUndefined()
      expect(supabase.rpc).not.toHaveBeenCalled()

      // The lookup is the live connector of exactly this user and client.
      expect(findCalls('agent_identities', 'eq')).toEqual([
        ['sponsor_user_id', 'user-1'],
        ['kind', 'connector'],
        ['client', 'claude'],
      ])
      expect(findCall('agent_identities', 'is')).toEqual(['revoked_at', null])
      expect(findCall('agent_identities', 'not')).toEqual(['paused_at', 'is', null])
    })

    it('looks up the connector without a client as client null', async () => {
      const redirectUri = 'https://agent.testbrand.example/oauth/callback'
      vi.mocked(decryptAuthCode).mockReturnValue({ userId: 'user-1', codeChallenge: 'challenge', redirectUri, exp: Date.now() + 60_000 })
      const { supabase, enqueueMany, findCalls } = createQueuedMockSupabase()
      mocks.supabaseFactory.mockReturnValue(supabase)
      const results = exchangeResults()
      results.splice(3, 0, { data: [], error: null }, { data: null, error: null }) // no partner row, no live registration
      results[5] = { data: [{ id: 'identity-1' }], error: null } // paused
      enqueueMany(results)

      const res = await POST(formRequest({ ...codeExchange, redirect_uri: redirectUri }))
      expect(res.status).toBe(400)
      expect(findCalls('agent_identities', 'is')).toContainEqual(['client', null])
    })

    it('lets the exchange through when the lookup fails (the key is refused at every call anyway)', async () => {
      vi.mocked(decryptAuthCode).mockReturnValue({
        userId: 'user-1',
        codeChallenge: 'challenge',
        redirectUri: 'https://claude.ai/api/cb',
        exp: Date.now() + 60_000,
      })
      const { supabase, enqueueMany } = createQueuedMockSupabase()
      mocks.supabaseFactory.mockReturnValue(supabase)
      const results = exchangeResults()
      results[3] = { data: null, error: { code: 'PGRST205', message: 'relation not found' } }
      enqueueMany(results)

      const res = await POST(formRequest(codeExchange))
      expect(res.status).toBe(200)
      expect(createKeyArgs(supabase).p_client).toBe('claude')
    })
  })

  describe('refresh_token grant', () => {
    function refreshRequest(refreshToken: string) {
      return formRequest({ grant_type: 'refresh_token', refresh_token: refreshToken })
    }

    function rotateArgs(
      supabase: ReturnType<typeof createQueuedMockSupabase>['supabase'],
      call = 0,
    ): Record<string, unknown> {
      const calls = supabase.rpc.mock.calls.filter((c) => c[0] === 'rotate_mcp_refresh_token')
      expect(calls.length).toBeGreaterThan(call)
      return calls[call][1] as Record<string, unknown>
    }

    it('rotates: the RPC stores exactly the pair the client receives', async () => {
      const { token: refreshToken } = generateRefreshToken()

      const { supabase, enqueue } = createQueuedMockSupabase()
      mocks.supabaseFactory.mockReturnValue(supabase)
      enqueue({ data: [{ outcome: 'rotated', scopes: null, api_key_id: 'key-1' }], error: null })

      const res = await POST(refreshRequest(refreshToken))

      expect(res.status).toBe(200)
      const body = await res.json()
      expect(body.access_token).toMatch(/^gnubok_sk_/)
      expect(body.refresh_token).toMatch(/^gnubok_rt_/)
      expect(body.refresh_token).not.toBe(refreshToken) // rotated
      expect(body.expires_in).toBe(3600)
      expect(res.headers.get('Cache-Control')).toBe('no-store')
      expect(res.headers.get('Pragma')).toBe('no-cache')

      const args = rotateArgs(supabase)
      expect(args.p_presented_hash).toBe(hashRefreshToken(refreshToken))
      expect(args.p_new_refresh_hash).toBe(hashRefreshToken(body.refresh_token))
      expect(args.p_new_key_hash).toBe(hashApiKey(body.access_token))
      expect(args.p_new_key_prefix).toBe(body.access_token.slice(0, 'gnubok_sk_'.length + 8))
      // The grace covers only the superseded access key (in-flight requests).
      expect(args.p_grace_seconds).toBe(120)
      expect(mocks.logWarn).not.toHaveBeenCalled()
    })

    it('answers a replay of the same token, before its successor is used, with the same pair (crm#1043)', async () => {
      // A lost response, two concurrent refreshes or a client that did not
      // persist the rotated token all present the same refresh token twice.
      // Both answers must be the same pair, whichever the client keeps; the
      // RPC tells the two calls apart ('rotated', then 'replayed') and the
      // route hands out the same derived successor both times.
      const { token: refreshToken } = generateRefreshToken()

      const { supabase, enqueue } = createQueuedMockSupabase()
      mocks.supabaseFactory.mockReturnValue(supabase)
      enqueue({ data: [{ outcome: 'rotated', scopes: ['transactions:read'], api_key_id: 'key-1' }], error: null })
      enqueue({ data: [{ outcome: 'replayed', scopes: ['transactions:read'], api_key_id: 'key-1' }], error: null })

      const first = await POST(refreshRequest(refreshToken))
      const replay = await POST(refreshRequest(refreshToken))

      expect(first.status).toBe(200)
      expect(replay.status).toBe(200)
      const a = await first.json()
      const b = await replay.json()
      expect(b.access_token).toBe(a.access_token)
      expect(b.refresh_token).toBe(a.refresh_token)
      expect(b.scope).toBe('transactions:read')
      // Same candidate hashes both times: the RPC can see a replay of the
      // pair it already stored and write nothing.
      expect(rotateArgs(supabase, 1)).toEqual(rotateArgs(supabase, 0))
      expect(mocks.logInfo).toHaveBeenCalledWith(
        'refresh token replayed: same successor returned',
        { apiKeyId: 'key-1', outcome: 'replayed' }
      )
      expect(mocks.logWarn).not.toHaveBeenCalled()
    })

    it('derives a different successor for a different refresh token', async () => {
      const { supabase, enqueue } = createQueuedMockSupabase()
      mocks.supabaseFactory.mockReturnValue(supabase)
      enqueue({ data: [{ outcome: 'rotated', scopes: null, api_key_id: 'key-1' }], error: null })
      enqueue({ data: [{ outcome: 'rotated', scopes: null, api_key_id: 'key-2' }], error: null })

      const a = await (await POST(refreshRequest(generateRefreshToken().token))).json()
      const b = await (await POST(refreshRequest(generateRefreshToken().token))).json()
      expect(a.refresh_token).not.toBe(b.refresh_token)
      expect(a.access_token).not.toBe(b.access_token)
    })

    it('replay after the successor was used revokes: 400 invalid_grant and a warning with the key id, never the token', async () => {
      // The RPC found the token two or more generations behind (its
      // successor was already used: RFC 9700 4.14.2 reuse) and revoked the
      // grant. Which generations count is pinned against real SQL in
      // tests/pg/mcp-oauth-refresh-idempotent-replay.pg.test.ts.
      const { token: refreshToken } = generateRefreshToken()
      const { supabase, enqueue } = createQueuedMockSupabase()
      mocks.supabaseFactory.mockReturnValue(supabase)
      enqueue({ data: [{ outcome: 'reuse_revoked', scopes: null, api_key_id: 'key-7' }], error: null })

      const res = await POST(refreshRequest(refreshToken))

      expect(res.status).toBe(400)
      const body = await res.json()
      expect(body.error).toBe('invalid_grant')
      expect(body.error_description).toBe('Refresh token revoked')
      expect(body.access_token).toBeUndefined()
      expect(mocks.logWarn).toHaveBeenCalledTimes(1)
      expect(mocks.logWarn).toHaveBeenCalledWith('refresh token reuse: grant revoked', {
        apiKeyId: 'key-7',
        outcome: 'reuse_revoked',
      })
      const logged = JSON.stringify([...mocks.logWarn.mock.calls, ...mocks.logInfo.mock.calls])
      expect(logged).not.toContain(refreshToken)
      expect(logged).not.toContain('gnubok_rt_')
      expect(logged).not.toContain(hashRefreshToken(refreshToken))
    })

    it('returns 400 when refresh_token is missing', async () => {
      const res = await POST(formRequest({ grant_type: 'refresh_token' }))
      expect(res.status).toBe(400)
      const body = await res.json()
      expect(body.error).toBe('invalid_request')
    })

    it('returns 400 when refresh_token is unknown', async () => {
      const { supabase, enqueue } = createQueuedMockSupabase()
      mocks.supabaseFactory.mockReturnValue(supabase)
      enqueue({ data: [{ outcome: 'invalid', scopes: null, api_key_id: null }], error: null })

      const res = await POST(refreshRequest('gnubok_rt_unknown'))
      expect(res.status).toBe(400)
      const body = await res.json()
      expect(body.error).toBe('invalid_grant')
      expect(body.error_description).toBe('Invalid or expired refresh token')
      expect(mocks.logWarn).not.toHaveBeenCalled()
    })

    it('returns 400 when the api_key is revoked', async () => {
      const { supabase, enqueue } = createQueuedMockSupabase()
      mocks.supabaseFactory.mockReturnValue(supabase)
      enqueue({ data: [{ outcome: 'revoked', scopes: null, api_key_id: 'key-1' }], error: null })

      const res = await POST(refreshRequest('gnubok_rt_anything'))
      expect(res.status).toBe(400)
      const body = await res.json()
      expect(body.error).toBe('invalid_grant')
      expect(body.error_description).toContain('revoked')
      // Already revoked earlier (disconnect, earlier reuse): not a new event.
      expect(mocks.logWarn).not.toHaveBeenCalled()
    })

    it('refuses a refresh while the agent is paused, with AGENT_PAUSED and no new pair', async () => {
      const { supabase, enqueue } = createQueuedMockSupabase()
      mocks.supabaseFactory.mockReturnValue(supabase)
      enqueue({ data: [{ outcome: 'paused', scopes: null, api_key_id: 'key-1' }], error: null })

      const res = await POST(refreshRequest('gnubok_rt_anything'))
      expect(res.status).toBe(400)
      const body = await res.json()
      expect(body.error).toBe('invalid_grant')
      expect(body.error_description).toMatch(/^AGENT_PAUSED: /)
      // RFC 6749 5.2: error_description is printable ASCII.
      expect(body.error_description).toMatch(/^[\x20-\x21\x23-\x5B\x5D-\x7E]+$/)
      expect(body.access_token).toBeUndefined()
      expect(body.refresh_token).toBeUndefined()
      expect(mocks.logInfo).toHaveBeenCalledWith('refresh refused: agent paused', { apiKeyId: 'key-1', outcome: 'paused' })
    })

    // invalid_grant makes a client drop the grant, and server_error makes the
    // MCP clients start a new sign-in beside it. The grant is still good.
    it.each(RESOLVER_FAILURES)('answers temporarily_unavailable when the database does not answer: %s', async (_case, error) => {
      const { supabase, enqueue } = createQueuedMockSupabase()
      mocks.supabaseFactory.mockReturnValue(supabase)
      enqueue({ data: null, error })

      const res = await POST(refreshRequest('gnubok_rt_anything'))
      expect(res.status).toBe(503)
      expect(res.headers.get('Retry-After')).toBe('5')
      expect(res.headers.get('Cache-Control')).toBe('no-store')
      const body = await res.json()
      expect(body.error).toBe('temporarily_unavailable')
      expect(body).not.toHaveProperty('access_token')
      expect(body).not.toHaveProperty('refresh_token')
      expect(body.error_description).toMatch(/^[\x20-\x21\x23-\x5B\x5D-\x7E]+$/)
    })

    // Told to wait, a client would wait for as long as the fault lasts.
    it.each(['42883', 'PGRST202'])('answers server_error, and no wait, for a fault that stays (%s)', async (code) => {
      const { supabase, enqueue } = createQueuedMockSupabase()
      mocks.supabaseFactory.mockReturnValue(supabase)
      enqueue({ data: null, error: { code, message: 'x' } })

      const res = await POST(refreshRequest('gnubok_rt_anything'))
      expect(res.status).toBe(500)
      expect(res.headers.get('Retry-After')).toBeNull()
      expect(await res.json()).toEqual({ error: 'server_error', error_description: 'The refresh token could not be checked' })
    })
  })

  describe('client authentication (a partner client that holds a secret)', () => {
    const PARTNER_URI = 'https://partner.example.com/oauth/callback'
    const SECRET = `accounted_cs_${'ab'.repeat(32)}`
    const SECRET_HASH = createHash('sha256').update(SECRET).digest('hex')

    function tokenRequest(body: Record<string, string>, headers: Record<string, string> = {}) {
      return new Request('http://localhost/api/mcp-oauth/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...headers },
        body: new URLSearchParams(body).toString(),
      })
    }

    /** RFC 6749 section 2.3.1: both halves form-encoded, then Base64. */
    function basic(clientId: string, secret: string): string {
      return `Basic ${Buffer.from(`${encodeURIComponent(clientId)}:${encodeURIComponent(secret)}`).toString('base64')}`
    }

    /** A code /authorize bound to the partner client acme. */
    function partnerCode() {
      vi.mocked(decryptAuthCode).mockReturnValue({
        userId: 'user-1',
        codeChallenge: 'challenge',
        redirectUri: PARTNER_URI,
        partnerClientId: 'acme',
        exp: Date.now() + 60_000,
      })
      vi.mocked(verifyPkce).mockReturnValue(true)
    }

    /** exchangeResults with the client-authentication answer before the pause lookup. */
    function boundExchange(answer: { data?: unknown; error?: unknown }) {
      const results = exchangeResults()
      results.splice(3, 0, answer)
      return results
    }

    const partnerExchange = { ...codeExchange, redirect_uri: PARTNER_URI }

    function rpcNames(supabase: ReturnType<typeof createQueuedMockSupabase>['supabase']): string[] {
      return supabase.rpc.mock.calls.map((c) => c[0] as string)
    }

    describe('authorization_code grant', () => {
      it('exchanges the code for a client that authenticates with HTTP Basic (client_secret_basic)', async () => {
        partnerCode()
        const { supabase, enqueueMany, findCall, findCalls } = createQueuedMockSupabase()
        mocks.supabaseFactory.mockReturnValue(supabase)
        enqueueMany(boundExchange({ data: 'authenticated', error: null }))

        const res = await POST(tokenRequest(partnerExchange, { Authorization: basic('acme', SECRET) }))
        expect(res.status).toBe(200)
        expect(supabase.rpc).toHaveBeenCalledWith('oauth_client_authentication', {
          p_client: 'partner:acme',
          p_client_id: 'acme',
          p_client_secret_hash: SECRET_HASH,
        })
        // The key belongs to the client the code was bound to; the redirect
        // URI is not looked up again (the partner row is read by slug only, for its limit).
        expect(createKeyArgs(supabase).p_client).toBe('partner:acme')
        expect(findCalls('oauth_partner_clients', 'eq').filter((c) => c[0] === 'host')).toEqual([])
        expect(findCall('oauth_client_registrations', 'select')).toBeUndefined()
      })

      it('accepts client_id and client_secret in the form body (client_secret_post)', async () => {
        partnerCode()
        const { supabase, enqueueMany } = createQueuedMockSupabase()
        mocks.supabaseFactory.mockReturnValue(supabase)
        enqueueMany(boundExchange({ data: 'authenticated', error: null }))

        const res = await POST(tokenRequest({ ...partnerExchange, client_id: 'acme', client_secret: SECRET }))
        expect(res.status).toBe(200)
        expect(supabase.rpc).toHaveBeenCalledWith('oauth_client_authentication', {
          p_client: 'partner:acme',
          p_client_id: 'acme',
          p_client_secret_hash: SECRET_HASH,
        })
      })

      it('refuses a request without credentials: 401 invalid_client with a Basic challenge, and no key', async () => {
        partnerCode()
        const { supabase, enqueueMany } = createQueuedMockSupabase()
        mocks.supabaseFactory.mockReturnValue(supabase)
        enqueueMany(boundExchange({ data: 'refused', error: null }))

        const res = await POST(tokenRequest({ ...partnerExchange, client_id: 'acme' }))
        expect(res.status).toBe(401)
        expect(res.headers.get('WWW-Authenticate')).toBe('Basic realm="oauth"')
        const body = await res.json()
        expect(body.error).toBe('invalid_client')
        expect(body.access_token).toBeUndefined()
        expect(supabase.rpc).toHaveBeenCalledWith('oauth_client_authentication', {
          p_client: 'partner:acme',
          p_client_id: null,
          p_client_secret_hash: null,
        })
        expect(rpcNames(supabase)).not.toContain('create_api_key_with_allowlist')
      })

      it('refuses a wrong secret the same way, and sends only its hash', async () => {
        partnerCode()
        const { supabase, enqueueMany } = createQueuedMockSupabase()
        mocks.supabaseFactory.mockReturnValue(supabase)
        enqueueMany(boundExchange({ data: 'refused', error: null }))

        const res = await POST(tokenRequest(partnerExchange, { Authorization: basic('acme', 'not-the-secret') }))
        expect(res.status).toBe(401)
        expect((await res.json()).error).toBe('invalid_client')
        const args = supabase.rpc.mock.calls.find((c) => c[0] === 'oauth_client_authentication')![1] as Record<string, unknown>
        expect(args.p_client_secret_hash).toBe(createHash('sha256').update('not-the-secret').digest('hex'))
        expect(JSON.stringify(supabase.rpc.mock.calls)).not.toContain('not-the-secret')
        expect(rpcNames(supabase)).not.toContain('create_api_key_with_allowlist')
      })

      it('answers invalid_request for a client that authenticates two ways at once', async () => {
        partnerCode()
        const { supabase, enqueueMany } = createQueuedMockSupabase()
        mocks.supabaseFactory.mockReturnValue(supabase)
        enqueueMany(boundExchange({ data: 'refused', error: null }))

        const res = await POST(tokenRequest(
          { ...partnerExchange, client_id: 'acme', client_secret: SECRET },
          { Authorization: basic('acme', SECRET) },
        ))
        expect(res.status).toBe(400)
        expect((await res.json()).error).toBe('invalid_request')
        expect(rpcNames(supabase)).not.toContain('create_api_key_with_allowlist')
      })

      it('answers 500 and mints nothing when the lookup fails, rather than treat the client as public', async () => {
        partnerCode()
        const { supabase, enqueueMany } = createQueuedMockSupabase()
        mocks.supabaseFactory.mockReturnValue(supabase)
        enqueueMany(boundExchange({ data: null, error: { code: 'PGRST202', message: 'function not found' } }))

        const res = await POST(tokenRequest(partnerExchange, { Authorization: basic('acme', SECRET) }))
        expect(res.status).toBe(500)
        expect((await res.json()).error).toBe('server_error')
        expect(rpcNames(supabase)).not.toContain('create_api_key_with_allowlist')
      })

      it('refuses a code resolved to the partner by its redirect URI too (a code from before the binding)', async () => {
        vi.mocked(decryptAuthCode).mockReturnValue({ userId: 'user-1', codeChallenge: 'challenge', redirectUri: PARTNER_URI, exp: Date.now() + 60_000 })
        vi.mocked(verifyPkce).mockReturnValue(true)
        const { supabase, enqueueMany } = createQueuedMockSupabase()
        mocks.supabaseFactory.mockReturnValue(supabase)
        const results = exchangeResults()
        results.splice(
          3,
          0,
          {
            data: [{ id: 'p-1', slug: 'acme', name: 'Acme', host: 'partner.example.com', path: '/oauth/callback', match: 'exact', created_at: '2026-11-19T12:00:00Z' }],
            error: null,
          },
          { data: 'refused', error: null },
        )
        enqueueMany(results)

        const res = await POST(tokenRequest(partnerExchange))
        expect(res.status).toBe(401)
        expect(rpcNames(supabase)).not.toContain('create_api_key_with_allowlist')
      })

      // Public clients: Claude, ChatGPT and Gemini register as public clients
      // (register/__tests__) and are never asked for credentials. Whatever
      // they send is not read, and their exchange makes no new call.
      it.each([
        ['Claude with no credentials', 'https://claude.ai/api/cb', {}, {}],
        ['ChatGPT with its client_id in the body', 'https://chatgpt.com/connector_platform_oauth_redirect', { client_id: 'b9f6a1e2-1111-4222-8333-944455556666' }, {}],
        [
          'Gemini, which asked for client_secret_post at registration, with an empty secret',
          'https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-1234567890-app_accounted_se',
          { client_id: 'b9f6a1e2-1111-4222-8333-944455556666', client_secret: '' },
          {},
        ],
        ['a public client with a Basic header and an empty password', 'https://claude.ai/api/cb', {}, { Authorization: basic('b9f6a1e2-1111-4222-8333-944455556666', '') }],
        ['a public client with a secret it was never issued', 'https://claude.ai/api/cb', { client_id: 'b9f6a1e2-1111-4222-8333-944455556666', client_secret: 'stray' }, {}],
        ['a public client with credentials sent two ways', 'https://claude.ai/api/cb', { client_secret: 'stray' }, { Authorization: basic('x', 'y') }],
      ])('exchanges the code of %s exactly as before', async (_name, redirectUri, extraBody, headers) => {
        vi.mocked(decryptAuthCode).mockReturnValue({ userId: 'user-1', codeChallenge: 'challenge', redirectUri, exp: Date.now() + 60_000 })
        vi.mocked(verifyPkce).mockReturnValue(true)
        const { supabase, enqueueMany } = createQueuedMockSupabase()
        mocks.supabaseFactory.mockReturnValue(supabase)
        enqueueMany(exchangeResults())

        const res = await POST(tokenRequest({ ...codeExchange, redirect_uri: redirectUri, ...extraBody }, headers))
        expect(res.status).toBe(200)
        expect(rpcNames(supabase)).toEqual(['create_api_key_with_allowlist'])
      })
    })

    describe('refresh_token grant', () => {
      const refreshBody = (token: string, extra: Record<string, string> = {}) => ({ grant_type: 'refresh_token', refresh_token: token, ...extra })

      it('hands the credentials to the rotation, which checks them in its own transaction', async () => {
        const { token: refreshToken } = generateRefreshToken()
        const { supabase, enqueue } = createQueuedMockSupabase()
        mocks.supabaseFactory.mockReturnValue(supabase)
        enqueue({ data: [{ outcome: 'rotated', scopes: ['reports:read'], api_key_id: 'key-1' }], error: null })

        const res = await POST(tokenRequest(refreshBody(refreshToken), { Authorization: basic('acme', SECRET) }))
        expect(res.status).toBe(200)
        expect(rpcNames(supabase)).toEqual(['rotate_mcp_refresh_token_for_client'])
        expect(supabase.rpc.mock.calls[0]![1]).toMatchObject({
          p_presented_hash: hashRefreshToken(refreshToken),
          p_grace_seconds: 120,
          p_client_id: 'acme',
          p_client_secret_hash: SECRET_HASH,
        })
      })

      it('answers 401 invalid_client and no new pair when the grant needs the client to authenticate', async () => {
        const { supabase, enqueue } = createQueuedMockSupabase()
        mocks.supabaseFactory.mockReturnValue(supabase)
        enqueue({ data: [{ outcome: 'client_auth_required', scopes: null, api_key_id: 'key-1' }], error: null })

        const res = await POST(tokenRequest(refreshBody(generateRefreshToken().token, { client_id: 'acme' })))
        expect(res.status).toBe(401)
        expect(res.headers.get('WWW-Authenticate')).toBe('Basic realm="oauth"')
        const body = await res.json()
        expect(body.error).toBe('invalid_client')
        expect(body.access_token).toBeUndefined()
        expect(body.refresh_token).toBeUndefined()
        expect(mocks.logInfo).toHaveBeenCalledWith('refresh refused: client authentication failed', {
          apiKeyId: 'key-1',
          outcome: 'client_auth_required',
          credentials: 'none',
        })
      })

      it('answers invalid_request when the grant needs the client and it authenticated two ways at once', async () => {
        const { supabase, enqueue } = createQueuedMockSupabase()
        mocks.supabaseFactory.mockReturnValue(supabase)
        enqueue({ data: [{ outcome: 'client_auth_required', scopes: null, api_key_id: 'key-1' }], error: null })

        const res = await POST(tokenRequest(
          refreshBody(generateRefreshToken().token, { client_id: 'acme', client_secret: SECRET }),
          { Authorization: basic('acme', SECRET) },
        ))
        expect(res.status).toBe(400)
        expect((await res.json()).error).toBe('invalid_request')
        // Unreadable credentials are not handed on: the rotation sees none.
        expect(rpcNames(supabase)).toEqual(['rotate_mcp_refresh_token'])
      })

      it('makes the same call as before for a public client, whose client_id is not a credential', async () => {
        const { token: refreshToken } = generateRefreshToken()
        const { supabase, enqueue } = createQueuedMockSupabase()
        mocks.supabaseFactory.mockReturnValue(supabase)
        enqueue({ data: [{ outcome: 'rotated', scopes: null, api_key_id: 'key-1' }], error: null })

        const res = await POST(tokenRequest(refreshBody(refreshToken, { client_id: 'b9f6a1e2-1111-4222-8333-944455556666' })))
        expect(res.status).toBe(200)
        expect(rpcNames(supabase)).toEqual(['rotate_mcp_refresh_token'])
        expect(Object.keys(supabase.rpc.mock.calls[0]![1] as object).sort()).toEqual([
          'p_grace_seconds',
          'p_new_key_hash',
          'p_new_key_prefix',
          'p_new_refresh_hash',
          'p_presented_hash',
        ])
      })
    })
  })

  describe('scope plumbing', () => {
    it('falls back to read-only DEFAULT_OAUTH_SCOPES when the auth code carries no scopes', async () => {
      vi.mocked(decryptAuthCode).mockReturnValue({
        userId: 'user-1',
        codeChallenge: 'challenge',
        redirectUri: 'https://claude.ai/api/cb',
        exp: Date.now() + 60_000,
      })
      vi.mocked(verifyPkce).mockReturnValue(true)

      const { supabase, enqueueMany } = createQueuedMockSupabase()
      mocks.supabaseFactory.mockReturnValue(supabase)
      enqueueMany(exchangeResults())

      const res = await POST(formRequest(codeExchange))
      expect(res.status).toBe(200)
      const body = await res.json()
      // DEFAULT_OAUTH_SCOPES is read-only by design. Write and approval scopes
      // must be requested explicitly by the client AND ticked by the user on
      // the consent screen, GDPR Art. 25(2), ISO 27001:2022 A.5.18 / A.8.2,
      // SOC 2 CC6.3, ASVS V8.1.1 / V10.2.1.
      const granted = body.scope.split(' ')
      expect(granted).toContain('transactions:read')
      expect(granted).toContain('invoices:read')
      expect(granted).toContain('suppliers:read')
      expect(granted).toContain('reports:read')
      // No silent write or approval grants:
      expect(granted).not.toContain('transactions:write')
      expect(granted).not.toContain('invoices:write')
      expect(granted).not.toContain('suppliers:write')
      expect(granted).not.toContain('customers:write')
      expect(granted).not.toContain('documents:write')
      expect(granted).not.toContain('pending_operations:approve')
      expect(granted).not.toContain('bookkeeping:write')
      expect(granted).not.toContain('payroll:write')
      expect(granted).not.toContain('webhooks:manage')
    })

    it('honours scopes from the auth code when present', async () => {
      vi.mocked(decryptAuthCode).mockReturnValue({
        userId: 'user-1',
        codeChallenge: 'challenge',
        redirectUri: 'https://claude.ai/api/cb',
        scopes: ['transactions:read', 'invoices:read'],
        exp: Date.now() + 60_000,
      })
      vi.mocked(verifyPkce).mockReturnValue(true)

      const { supabase, enqueueMany } = createQueuedMockSupabase()
      mocks.supabaseFactory.mockReturnValue(supabase)
      enqueueMany(exchangeResults())

      const res = await POST(formRequest(codeExchange))
      expect(res.status).toBe(200)
      const body = await res.json()
      expect(body.scope).toBe('transactions:read invoices:read')
    })

    it('keeps an owner grant with write scopes intact (no cap for writer roles)', async () => {
      vi.mocked(decryptAuthCode).mockReturnValue({
        userId: 'user-1',
        codeChallenge: 'challenge',
        redirectUri: 'https://claude.ai/api/cb',
        scopes: ['transactions:read', 'transactions:write', 'bookkeeping:write'],
        companyId: 'company-1',
        exp: Date.now() + 60_000,
      })
      vi.mocked(verifyPkce).mockReturnValue(true)

      const { supabase, enqueueMany } = createQueuedMockSupabase()
      mocks.supabaseFactory.mockReturnValue(supabase)
      enqueueMany(exchangeResults({ role: 'owner' }))

      const res = await POST(formRequest(codeExchange))
      expect(res.status).toBe(200)
      const body = await res.json()
      expect(body.scope).toBe('transactions:read transactions:write bookkeeping:write')
    })

    it('rejects a code whose embedded scopes are all unknown', async () => {
      // V9.2.1 defense-in-depth: even though /authorize already filters
      // unknown scopes, the token endpoint must not silently mint a
      // key with empty scopes: the auth code payload boundary is
      // treated as hostile.
      vi.mocked(decryptAuthCode).mockReturnValue({
        userId: 'user-1',
        codeChallenge: 'challenge',
        redirectUri: 'https://claude.ai/api/cb',
        scopes: ['unknown:scope', 'definitely:not:real'] as unknown as string[],
        exp: Date.now() + 60_000,
      })
      vi.mocked(verifyPkce).mockReturnValue(true)

      const { supabase, enqueueMany } = createQueuedMockSupabase()
      mocks.supabaseFactory.mockReturnValue(supabase)
      enqueueMany([
        { data: null, error: null }, // insert into oauth_used_codes
        { data: null, error: null }, // delete expired codes
      ])

      const res = await POST(formRequest(codeExchange))
      expect(res.status).toBe(400)
      const body = await res.json()
      expect(body.error).toBe('invalid_grant')
    })
  })

  describe('refresh_token scope response', () => {
    it('returns the granular scopes the api_key was minted with', async () => {
      // Greptile P1: refresh response previously hardcoded scope:'mcp',
      // causing OAuth 2.1 clients to think they had lost their grant.
      const { supabase, enqueue } = createQueuedMockSupabase()
      mocks.supabaseFactory.mockReturnValue(supabase)
      enqueue({
        data: [
          {
            outcome: 'rotated',
            scopes: ['transactions:read', 'invoices:read', 'invoices:write'],
          },
        ],
        error: null,
      })

      const res = await POST(
        formRequest({
          grant_type: 'refresh_token',
          refresh_token: 'gnubok_rt_anything',
        })
      )
      expect(res.status).toBe(200)
      const body = await res.json()
      expect(body.scope.split(' ').sort()).toEqual(
        ['transactions:read', 'invoices:read', 'invoices:write'].sort()
      )
    })

    it('falls back to read-only DEFAULT_OAUTH_SCOPES for legacy keys with null scopes', async () => {
      const { supabase, enqueue } = createQueuedMockSupabase()
      mocks.supabaseFactory.mockReturnValue(supabase)
      enqueue({ data: [{ outcome: 'rotated', scopes: null }], error: null })

      const res = await POST(
        formRequest({
          grant_type: 'refresh_token',
          refresh_token: 'gnubok_rt_anything',
        })
      )
      expect(res.status).toBe(200)
      const body = await res.json()
      const granted = body.scope.split(' ')
      expect(granted).toContain('transactions:read')
      // No silent grant of write or approval scopes (GDPR Art. 25(2),
      // SoD per findStageApproveConflict, see lib/auth/api-keys.ts).
      expect(granted).not.toContain('transactions:write')
      expect(granted).not.toContain('pending_operations:approve')
      expect(granted).not.toContain('bookkeeping:write')
      expect(granted).not.toContain('payroll:write')
    })
  })
})
