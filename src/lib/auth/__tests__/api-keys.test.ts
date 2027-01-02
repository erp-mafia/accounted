import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

vi.mock('@supabase/supabase-js', () => ({
  createClient: vi.fn(),
}))

const contextMocks = vi.hoisted(() => ({
  getActiveCompanyId: vi.fn(),
  liveCompanyIdsOfUser: vi.fn(),
}))

vi.mock('@/lib/company/active-company', () => ({
  getActiveCompanyId: (...args: unknown[]) => contextMocks.getActiveCompanyId(...args),
  liveCompanyIdsOfUser: (...args: unknown[]) => contextMocks.liveCompanyIdsOfUser(...args),
}))

import {
  generateApiKey,
  hashApiKey,
  hashRefreshToken,
  deriveRotatedCredentials,
  extractBearerToken,
  validateScopes,
  hasScope,
  validateApiKey,
  credentialActor,
  allowlistReachesCompany,
  OAUTH_MCP_KEY_NAME,
  findStageApproveConflict,
  DEFAULT_SCOPES,
  DEFAULT_OAUTH_SCOPES,
  STAGING_SCOPES,
  TOOL_SCOPE_MAP,
  API_KEY_SCOPES,
  RATE_LIMIT_RETRY_AFTER_SECONDS,
  COMPANY_ARCHIVED_ANSWER,
  KEY_UNREAD_ANSWER,
} from '../api-keys'
import { createClient } from '@supabase/supabase-js'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { RESOLVER_FAILURES } from '@/tests/fixtures/company-resolver-failures'

const mockCreateClient = vi.mocked(createClient)

/**
 * What a key is answered when a read behind it failed: the same for every
 * key, a 503 the caller may repeat, never the 401 of a key that is not there.
 */
const UNREAD = { error: 'The key could not be read', status: 503, code: 'TRANSIENT_ERROR', answer: KEY_UNREAD_ANSWER }

/** What connection_limits_for_key answers: no limits unless a test says so. */
let limitsAnswer: () => { data: unknown; error: unknown }

/** Whether the database has api_key_caller (migration 20270102100837). */
let hasCaller = false

/**
 * The client of a test, with the limits answered apart: they are read with
 * every validation, so the test's own rpc mock still sees only the calls the
 * validation makes. On a database with api_key_caller it answers that from
 * the same two, as the function does (tests/pg/api-key-caller.pg.test.ts).
 */
function besideLimits<T extends { rpc: (...args: never[]) => unknown }>(client: T): T {
  const rpc = client.rpc as unknown as (...args: unknown[]) => Promise<{ data: unknown; error: unknown }>
  return {
    ...client,
    rpc: async (name: string, args: Record<string, unknown>) => {
      if (name === 'connection_limits_for_key') return limitsAnswer()
      if (name !== 'api_key_caller') return rpc(name, args)
      if (!hasCaller) return { data: null, error: { code: 'PGRST202', message: 'Could not find the function' } }
      const key = await rpc('validate_and_increment_api_key', { p_key_hash: args.p_key_hash, ...(args.p_count ? {} : { p_count: false }) })
      const limits = limitsAnswer()
      if (key.error || limits.error) return { data: null, error: key.error ?? limits.error }
      const row = (key.data as unknown[] | null)?.[0]
      return { data: row ? { key: row, limits: limits.data, client_name: null } : null, error: null }
    },
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  limitsAnswer = () => ({ data: [], error: null })
})

// ============================================================
// generateApiKey
// ============================================================

describe('generateApiKey', () => {
  it('returns key starting with "gnubok_sk_"', () => {
    const { key } = generateApiKey()
    expect(key.startsWith('gnubok_sk_')).toBe(true)
  })

  it('returns 64-char hex SHA-256 hash', () => {
    const { hash } = generateApiKey()
    expect(hash).toMatch(/^[0-9a-f]{64}$/)
  })

  it('returns prefix of KEY_PREFIX + 8 chars', () => {
    const { key, prefix } = generateApiKey()
    expect(prefix).toBe(key.slice(0, 'gnubok_sk_'.length + 8))
  })

  it('generates unique keys on successive calls', () => {
    const a = generateApiKey()
    const b = generateApiKey()
    expect(a.key).not.toBe(b.key)
    expect(a.hash).not.toBe(b.hash)
  })

  it('hash matches hashApiKey(key)', () => {
    const { key, hash } = generateApiKey()
    expect(hashApiKey(key)).toBe(hash)
  })
})

// ============================================================
// hashApiKey
// ============================================================

describe('hashApiKey', () => {
  it('returns 64-char hex string', () => {
    const hash = hashApiKey('gnubok_sk_test-key')
    expect(hash).toMatch(/^[0-9a-f]{64}$/)
  })

  it('is deterministic for same input', () => {
    const hash1 = hashApiKey('gnubok_sk_deterministic')
    const hash2 = hashApiKey('gnubok_sk_deterministic')
    expect(hash1).toBe(hash2)
  })

  it('produces different hashes for different inputs', () => {
    const hash1 = hashApiKey('gnubok_sk_key-a')
    const hash2 = hashApiKey('gnubok_sk_key-b')
    expect(hash1).not.toBe(hash2)
  })
})

// ============================================================
// deriveRotatedCredentials (crm#1043)
// ============================================================

describe('deriveRotatedCredentials', () => {
  beforeEach(() => {
    vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'test-service-role-secret')
  })
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('rotates the same refresh token into the same pair every time', () => {
    const a = deriveRotatedCredentials('gnubok_rt_presented')
    const b = deriveRotatedCredentials('gnubok_rt_presented')
    expect(b).toEqual(a)
  })

  it('returns well-formed tokens whose hashes are what the database stores', () => {
    const { refresh, key } = deriveRotatedCredentials('gnubok_rt_presented')
    expect(refresh.token).toMatch(/^gnubok_rt_[A-Za-z0-9_-]{43}$/)
    expect(key.key).toMatch(/^gnubok_sk_[A-Za-z0-9_-]{43}$/)
    expect(refresh.hash).toBe(hashRefreshToken(refresh.token))
    expect(key.hash).toBe(hashApiKey(key.key))
    expect(key.prefix).toBe(key.key.slice(0, 'gnubok_sk_'.length + 8))
  })

  it('gives different tokens a different successor, and never the token itself', () => {
    const a = deriveRotatedCredentials('gnubok_rt_one')
    const b = deriveRotatedCredentials('gnubok_rt_two')
    expect(a.refresh.token).not.toBe(b.refresh.token)
    expect(a.key.key).not.toBe(b.key.key)
    expect(a.refresh.token).not.toBe('gnubok_rt_one')
    // Access key and refresh token are independent derivations.
    expect(a.key.key.slice('gnubok_sk_'.length)).not.toBe(a.refresh.token.slice('gnubok_rt_'.length))
  })

  it('cannot be computed without the server secret', () => {
    const withSecret = deriveRotatedCredentials('gnubok_rt_presented')
    vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'another-secret')
    expect(deriveRotatedCredentials('gnubok_rt_presented').refresh.token).not.toBe(withSecret.refresh.token)
    vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', '')
    expect(() => deriveRotatedCredentials('gnubok_rt_presented')).toThrow('SUPABASE_SERVICE_ROLE_KEY')
  })
})

// ============================================================
// extractBearerToken
// ============================================================

describe('extractBearerToken', () => {
  it('extracts token from valid Bearer header', () => {
    const request = new Request('http://localhost', {
      headers: { authorization: 'Bearer my-secret-token' },
    })
    expect(extractBearerToken(request)).toBe('my-secret-token')
  })

  it('returns null when no authorization header', () => {
    const request = new Request('http://localhost')
    expect(extractBearerToken(request)).toBeNull()
  })

  it('returns null when header is not Bearer scheme', () => {
    const request = new Request('http://localhost', {
      headers: { authorization: 'Basic dXNlcjpwYXNz' },
    })
    expect(extractBearerToken(request)).toBeNull()
  })

  it('handles token with special characters', () => {
    const request = new Request('http://localhost', {
      headers: { authorization: 'Bearer gnubok_sk_abc+def/ghi=jkl' },
    })
    expect(extractBearerToken(request)).toBe('gnubok_sk_abc+def/ghi=jkl')
  })
})

// ============================================================
// validateScopes
// ============================================================

describe('validateScopes', () => {
  it('returns null for null input', () => {
    expect(validateScopes(null)).toBeNull()
  })

  it('returns null for undefined input', () => {
    expect(validateScopes(undefined)).toBeNull()
  })

  it('returns null for non-array input', () => {
    expect(validateScopes('transactions:read')).toBeNull()
    expect(validateScopes(42)).toBeNull()
    expect(validateScopes({ scope: 'transactions:read' })).toBeNull()
  })

  it('filters to only valid API_KEY_SCOPES', () => {
    const result = validateScopes(['transactions:read', 'invalid:scope', 'reports:read'])
    expect(result).toEqual(['transactions:read', 'reports:read'])
  })

  it('returns null when no valid scopes remain after filter', () => {
    expect(validateScopes(['invalid:scope', 'also:invalid'])).toBeNull()
  })

  it('preserves valid scopes from mixed input', () => {
    const result = validateScopes(['customers:write', 'bogus', 'invoices:read'])
    expect(result).toEqual(['customers:write', 'invoices:read'])
  })
})

// ============================================================
// hasScope
// ============================================================

describe('hasScope', () => {
  it('returns true when scope present in array', () => {
    expect(hasScope(['transactions:read', 'reports:read'], 'transactions:read')).toBe(true)
  })

  it('returns false when scope absent', () => {
    expect(hasScope(['transactions:read', 'reports:read'], 'invoices:write')).toBe(false)
  })
})

// ============================================================
// findStageApproveConflict
// ============================================================

describe('findStageApproveConflict', () => {
  it('returns null when approve scope is absent', () => {
    expect(findStageApproveConflict(['invoices:write', 'reports:read'])).toBeNull()
  })

  it('returns null when approve scope present but no staging scope', () => {
    expect(
      findStageApproveConflict(['pending_operations:approve', 'reports:read']),
    ).toBeNull()
  })

  it('returns the offending staging scope when both are present', () => {
    expect(
      findStageApproveConflict(['invoices:write', 'pending_operations:approve']),
    ).toBe('invoices:write')
  })

  it('treats every STAGING_SCOPES member as a conflict alongside approve', () => {
    for (const staging of STAGING_SCOPES) {
      expect(findStageApproveConflict([staging, 'pending_operations:approve'])).toBe(staging)
    }
  })

  it('does NOT treat agent:write as a staging scope', () => {
    expect(STAGING_SCOPES).not.toContain('agent:write')
    // agent:write + approve is not a SoD conflict: memory writes don't stage
    // bookkeeping that approve would commit.
    expect(
      findStageApproveConflict(['agent:write', 'pending_operations:approve']),
    ).toBeNull()
  })
})

// ============================================================
// agent:write scope wiring
// ============================================================

describe('agent:write scope', () => {
  it('is a registered scope with a Swedish label and description', () => {
    expect(API_KEY_SCOPES['agent:write']).toBeDefined()
    expect(API_KEY_SCOPES['agent:write'].label).toBe('Agent: skriv')
    expect(typeof API_KEY_SCOPES['agent:write'].description).toBe('string')
  })

  it('maps the memory write tools to agent:write', () => {
    expect(TOOL_SCOPE_MAP.gnubok_remember_fact).toBe('agent:write')
    expect(TOOL_SCOPE_MAP.gnubok_forget_fact).toBe('agent:write')
  })

  it('keeps gnubok_get_agent_briefing on agent:read', () => {
    expect(TOOL_SCOPE_MAP.gnubok_get_agent_briefing).toBe('agent:read')
  })

  it('is excluded from the default scope grants', () => {
    expect(DEFAULT_SCOPES).not.toContain('agent:write')
    expect(DEFAULT_OAUTH_SCOPES).not.toContain('agent:write')
  })
})

// ============================================================
// validateApiKey
// ============================================================

describe('allowlistReachesCompany', () => {
  const COMPANY = 'aaaaaaaa-0000-4000-8000-000000000001'
  const OTHER = 'bbbbbbbb-0000-4000-8000-000000000002'

  it('lets a key without a company list into every company', () => {
    expect(allowlistReachesCompany(null, COMPANY)).toBe(true)
    expect(allowlistReachesCompany(undefined, COMPANY)).toBe(true)
  })

  it('lets a key with a list into the companies on it and no other', () => {
    expect(allowlistReachesCompany([OTHER, COMPANY], COMPANY)).toBe(true)
    expect(allowlistReachesCompany([OTHER], COMPANY)).toBe(false)
  })

  it('compares ids without case', () => {
    expect(allowlistReachesCompany([COMPANY.toUpperCase()], COMPANY)).toBe(true)
    expect(allowlistReachesCompany([COMPANY], COMPANY.toUpperCase())).toBe(true)
  })

  it('lets a list that is present and empty into nothing, as such a key is refused', () => {
    expect(allowlistReachesCompany([], COMPANY)).toBe(false)
  })
})

describe('validateApiKey: everything a call asks of its key, in one round trip', () => {
  const KEY = 'gnubok_sk_test-key-value'
  const COMPANY = '11111111-1111-4111-8111-111111111111'
  const ROW = { user_id: 'u1', company_id: COMPANY, api_key_id: 'key-1', scopes: null, rate_limited: false }
  const MEMBER = { role: 'admin', companies: { name: 'Registrerat AB', org_number: '5560360793', company_settings: { company_name: 'Visat AB', org_number: null } } }

  /** A database that answers api_key_caller with this, and fails the test when anything else is asked. */
  function database(answer: unknown, error: unknown = null) {
    const rpc = vi.fn(async (name: string) => {
      if (name !== 'api_key_caller') throw new Error(`asked for ${name}`)
      return { data: answer, error }
    })
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    mockCreateClient.mockReturnValue({ rpc } as any)
    return rpc
  }

  it('asks once, and answers the membership and the client name that came with the key', async () => {
    const client = 'registered:22222222-2222-4222-8222-222222222222'
    const rpc = database({ key: { ...ROW, client }, limits: [], client_name: 'Egen app', membership: { company_id: COMPANY, row: MEMBER } })

    const result = await validateApiKey(KEY, { membershipIn: 'default' })

    expect(rpc.mock.calls).toEqual([
      ['api_key_caller', { p_key_hash: hashApiKey(KEY), p_count: true, p_membership: true, p_company_id: null }],
    ])
    expect(result).toMatchObject({
      userId: 'u1',
      clientName: 'Egen app (registered client)',
      membership: { companyId: COMPANY, membership: { role: 'admin', companyName: 'Visat AB', orgNumber: '5560360793' } },
    })
  })

  it('asks for the membership in the company named, and for none when none is wanted', async () => {
    const rpc = database({ key: ROW, limits: [], client_name: null, membership: { company_id: COMPANY, row: null } })
    expect(await validateApiKey(KEY, { membershipIn: COMPANY })).toMatchObject({ membership: { companyId: COMPANY, membership: null } })

    rpc.mockResolvedValue({ data: { key: ROW, limits: [], client_name: null }, error: null })
    expect(await validateApiKey(KEY, { count: false })).toMatchObject({ userId: 'u1', membership: undefined })
    expect(rpc.mock.calls).toEqual([
      ['api_key_caller', { p_key_hash: hashApiKey(KEY), p_count: true, p_membership: true, p_company_id: COMPANY }],
      ['api_key_caller', { p_key_hash: hashApiKey(KEY), p_count: false, p_membership: false, p_company_id: null }],
    ])
  })

  it('refuses a live key whose limits did not come with it', async () => {
    database({ key: ROW, client_name: null })
    expect(await validateApiKey(KEY)).toEqual({ error: 'Invalid API key', status: 401 })
  })

  it('does not ask again when the answer fails: the call would be counted twice', async () => {
    const rpc = database(null, { code: '57014', message: 'timeout' })
    expect(await validateApiKey(KEY)).toEqual(UNREAD)
    expect(rpc).toHaveBeenCalledTimes(1)
  })
})

describe.each([
  ['in one round trip (api_key_caller)', true],
  ['in parts, on a database without it', false],
])('validateApiKey %s', (_how, caller) => {
  beforeEach(() => {
    hasCaller = caller
  })

  function setupMockRpc(response: { data: unknown; error: unknown }) {
    const mockRpc = vi.fn().mockResolvedValue(response)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    mockCreateClient.mockReturnValue(besideLimits({ rpc: mockRpc }) as any)
  }

  it('rejects keys not starting with "gnubok_sk_"', async () => {
    const result = await validateApiKey('invalid-key-format')
    expect(result).toEqual({ error: 'Invalid API key format', status: 401 })
  })

  it('rejects a refresh token presented as Bearer with a specific message', async () => {
    const result = await validateApiKey('gnubok_rt_some_refresh_token')
    expect('status' in result && result.status).toBe(401)
    expect('error' in result && result.error).toContain('Refresh token')
  })

  // A database that does not answer says nothing about the key. Told 401, a
  // client throws away a key that works.
  describe('a read that failed', () => {
    const LIVE_ROW = { user_id: 'u1', company_id: 'c1', api_key_id: 'key-1', scopes: ['transactions:read'], rate_limited: false }

    it.each([
      ...RESOLVER_FAILURES,
      ['a statement timeout', { code: '57014', message: 'canceling statement due to statement timeout' }],
      ['a database that is starting', { code: '57P03', message: 'the database system is starting up' }],
    ] as const)('says the key could not be checked, not that it is invalid: %s', async (_case, error) => {
      setupMockRpc({ data: null, error })
      expect(await validateApiKey('gnubok_sk_test-key-value')).toEqual(UNREAD)
      expect(await validateApiKey('gnubok_sk_test-key-value', { count: false })).toEqual(UNREAD)
    })

    it.each(['42501', '42P01', '42883', 'PGRST202'])('names no wait for a fault that stays (%s), and does not call the key invalid', async (code) => {
      setupMockRpc({ data: null, error: { code, message: 'permission denied' } })
      expect(await validateApiKey('gnubok_sk_test-key-value', { count: false })).toEqual({
        error: 'The key could not be read',
        status: 500,
        code: 'INTERNAL_ERROR',
      })
    })

    it('answers a missing, a paused, a suspended, a limited and a working key alike, so it never tells whether a key exists', async () => {
      const keys: Array<[unknown[], string | null]> = [
        [[], null],
        [[], 'AGENT_PAUSED'],
        [[], 'SERVICE_ACCOUNT_SUSPENDED'],
        [[{ ...LIVE_ROW, rate_limited: true }], null],
        [[{ ...LIVE_ROW, allowed_company_ids: [] }], null],
        [[LIVE_ROW], null],
      ]
      limitsAnswer = () => ({ data: null, error: { code: '57014', message: 'timeout' } })
      for (const [rows, refusal] of keys) {
        const mockRpc = vi.fn(async (name: string) => ({ data: name === 'api_key_refusal' ? refusal : rows, error: null }))
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        mockCreateClient.mockReturnValue(besideLimits({ rpc: mockRpc }) as any)
        expect(await validateApiKey('gnubok_sk_test-key-value')).toEqual(UNREAD)
      }
    })

    it('says so when the key has no row and why could not be read: it may be a paused key', async () => {
      const mockRpc = vi.fn(async (name: string) =>
        name === 'api_key_refusal'
          ? { data: null, error: { message: 'TypeError: fetch failed', code: '' } }
          : { data: [], error: null },
      )
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      mockCreateClient.mockReturnValue(besideLimits({ rpc: mockRpc }) as any)
      expect(await validateApiKey('gnubok_sk_test-key-value')).toEqual(UNREAD)

      mockRpc.mockImplementation(async (name: string) => {
        if (name === 'api_key_refusal') throw new Error('socket hang up')
        return { data: [], error: null }
      })
      expect(await validateApiKey('gnubok_sk_test-key-value')).toEqual(UNREAD)
    })

    it('is told in both languages to keep the key and try again, and lets nobody in', async () => {
      setupMockRpc({ data: null, error: { message: 'TypeError: fetch failed', code: '' } })
      const result = await validateApiKey('gnubok_sk_test-key-value')
      expect(result).not.toHaveProperty('userId')
      expect(result).not.toHaveProperty('scopes')
      expect(KEY_UNREAD_ANSWER.messageEn).toMatch(/keep it/)
      expect(KEY_UNREAD_ANSWER.messageSv).toMatch(/behåll den/)
      expect(KEY_UNREAD_ANSWER.remediation.description).toMatch(/^Wait 5 seconds/)
    })
  })

  // The MCP handshake is authenticated without counting (migration
  // 20261201214500): count false sends p_count false, and the default keeps
  // the one-argument call every other door makes.
  describe('the per-minute count', () => {
    const ROW = { user_id: 'u1', company_id: 'c1', api_key_id: 'key-1', scopes: null, rate_limited: false }

    it('counts by default: the key hash only', async () => {
      const mockRpc = vi.fn().mockResolvedValue({ data: [ROW], error: null })
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      mockCreateClient.mockReturnValue(besideLimits({ rpc: mockRpc }) as any)

      await validateApiKey('gnubok_sk_test-key-value')
      expect(mockRpc).toHaveBeenCalledTimes(1)
      expect(mockRpc.mock.calls[0][1]).toEqual({ p_key_hash: hashApiKey('gnubok_sk_test-key-value') })
    })

    it('count false authenticates with p_count false', async () => {
      const mockRpc = vi.fn().mockResolvedValue({ data: [ROW], error: null })
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      mockCreateClient.mockReturnValue(besideLimits({ rpc: mockRpc }) as any)

      const result = await validateApiKey('gnubok_sk_test-key-value', { count: false })
      expect(mockRpc).toHaveBeenCalledTimes(1)
      expect(mockRpc.mock.calls[0][1]).toEqual({ p_key_hash: hashApiKey('gnubok_sk_test-key-value'), p_count: false })
      expect(result).toMatchObject({ userId: 'u1', companyId: 'c1', apiKeyId: 'key-1' })
    })

    it.skipIf(caller)('asks again, counted, on a database without p_count', async () => {
      const mockRpc = vi
        .fn()
        .mockResolvedValueOnce({ data: null, error: { code: 'PGRST202', message: 'Could not find the function' } })
        .mockResolvedValueOnce({ data: [ROW], error: null })
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      mockCreateClient.mockReturnValue(besideLimits({ rpc: mockRpc }) as any)

      const result = await validateApiKey('gnubok_sk_test-key-value', { count: false })
      expect(mockRpc).toHaveBeenCalledTimes(2)
      expect(mockRpc.mock.calls[1][1]).toEqual({ p_key_hash: hashApiKey('gnubok_sk_test-key-value') })
      expect(result).toMatchObject({ userId: 'u1', apiKeyId: 'key-1' })
    })

    it('does not ask again on any other failure: the call would be counted twice', async () => {
      const mockRpc = vi.fn().mockResolvedValue({ data: null, error: { code: '57014', message: 'timeout' } })
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      mockCreateClient.mockReturnValue(besideLimits({ rpc: mockRpc }) as any)

      const result = await validateApiKey('gnubok_sk_test-key-value', { count: false })
      expect(mockRpc).toHaveBeenCalledTimes(1)
      expect(result).toEqual(UNREAD)
    })
  })

  it('rejects when RPC returns empty data array', async () => {
    setupMockRpc({ data: [], error: null })

    const result = await validateApiKey('gnubok_sk_test-key-value')
    expect(result).toEqual({ error: 'Invalid API key', status: 401 })
  })

  it('returns rate limit error with the upper-bound wait when the row carries none (DB without 20261119081500)', async () => {
    setupMockRpc({
      data: [{ user_id: 'u1', company_id: 'c1', scopes: null, rate_limited: true }],
      error: null,
    })

    const result = await validateApiKey('gnubok_sk_test-key-value')
    expect(result).toEqual({
      error: 'Rate limit exceeded',
      status: 429,
      rateLimit: {
        retryAfterSeconds: RATE_LIMIT_RETRY_AFTER_SECONDS,
        limitPerMinute: null,
        apiKeyId: null,
        userId: 'u1',
        companyId: 'c1',
      },
    })
  })

  it('returns the seconds left in the window and the key limit when the row carries them', async () => {
    setupMockRpc({
      data: [{
        user_id: 'u1',
        company_id: 'c1',
        api_key_id: 'key-1',
        scopes: null,
        rate_limited: true,
        rate_limit_per_minute: 100,
        retry_after_seconds: 17,
      }],
      error: null,
    })

    const result = await validateApiKey('gnubok_sk_test-key-value')
    expect(result).toEqual({
      error: 'Rate limit exceeded',
      status: 429,
      rateLimit: { retryAfterSeconds: 17, limitPerMinute: 100, apiKeyId: 'key-1', userId: 'u1', companyId: 'c1' },
    })
  })

  it('never answers a wait above the window length or below one second', async () => {
    for (const [stored, expected] of [[600, 60], [0, 60], [-3, 60], ['17', 60]] as const) {
      setupMockRpc({
        data: [{ user_id: 'u1', company_id: 'c1', scopes: null, rate_limited: true, retry_after_seconds: stored }],
        error: null,
      })
      const result = await validateApiKey('gnubok_sk_test-key-value')
      expect('rateLimit' in result && result.rateLimit?.retryAfterSeconds).toBe(expected)
    }
  })

  it('returns userId, companyId, scopes on success', async () => {
    setupMockRpc({
      data: [{
        user_id: 'user-123',
        company_id: 'company-456',
        scopes: ['transactions:read', 'reports:read'],
        rate_limited: false,
      }],
      error: null,
    })

    const result = await validateApiKey('gnubok_sk_test-key-value')
    expect(result).toEqual({
      userId: 'user-123',
      companyId: 'company-456',
      apiKeyId: undefined,
      apiKeyName: undefined,
      scopes: ['transactions:read', 'reports:read'],
      mode: 'live',
      unattendedCommitLimit: null,
      allowedCompanyIds: null,
      readOnlyCompanyIds: null,
      connectionLimits: null,
      pausedCompanyIds: null,
      serviceAccount: null,
      agentIdentityId: null,
      client: null,
      clientName: null,
    })
  })

  it('falls back to DEFAULT_SCOPES when row.scopes is null', async () => {
    setupMockRpc({
      data: [{
        user_id: 'user-123',
        company_id: 'company-456',
        scopes: null,
        rate_limited: false,
      }],
      error: null,
    })

    const result = await validateApiKey('gnubok_sk_test-key-value')
    expect(result).toEqual({
      userId: 'user-123',
      companyId: 'company-456',
      apiKeyId: undefined,
      apiKeyName: undefined,
      scopes: DEFAULT_SCOPES,
      mode: 'live',
      unattendedCommitLimit: null,
      allowedCompanyIds: null,
      readOnlyCompanyIds: null,
      connectionLimits: null,
      pausedCompanyIds: null,
      serviceAccount: null,
      agentIdentityId: null,
      client: null,
      clientName: null,
    })
  })

  it('surfaces mode from the RPC row', async () => {
    setupMockRpc({
      data: [{
        user_id: 'user-123',
        company_id: 'company-456',
        api_key_id: 'ak_1',
        api_key_name: 'CI test key',
        scopes: ['transactions:read'],
        rate_limited: false,
        mode: 'test',
      }],
      error: null,
    })

    const result = await validateApiKey('gnubok_sk_test-key-value')
    expect(result).toEqual({
      userId: 'user-123',
      companyId: 'company-456',
      apiKeyId: 'ak_1',
      apiKeyName: 'CI test key',
      scopes: ['transactions:read'],
      mode: 'test',
      unattendedCommitLimit: null,
      allowedCompanyIds: null,
      readOnlyCompanyIds: null,
      connectionLimits: null,
      pausedCompanyIds: null,
      serviceAccount: null,
      agentIdentityId: null,
      client: null,
      clientName: null,
    })
  })

  describe('agent identities', () => {
    it('returns the agent identity and the client the key belongs to', async () => {
      setupMockRpc({
        data: [{
          user_id: 'user-1',
          company_id: 'company-1',
          api_key_id: 'ak_oauth',
          api_key_name: 'MCP-klient (OAuth)',
          scopes: ['transactions:read'],
          rate_limited: false,
          agent_identity_id: 'identity-1',
          client: 'claude',
        }],
        error: null,
      })

      expect(await validateApiKey('gnubok_sk_test-key-value')).toMatchObject({
        userId: 'user-1',
        agentIdentityId: 'identity-1',
        client: 'claude',
      })
    })

    it('answers a paused agent 403 AGENT_PAUSED, not the bare 401', async () => {
      const mockRpc = vi.fn(async (name: string) =>
        name === 'api_key_refusal' ? { data: 'AGENT_PAUSED', error: null } : { data: [], error: null },
      )
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      mockCreateClient.mockReturnValue(besideLimits({ rpc: mockRpc }) as any)

      const result = await validateApiKey('gnubok_sk_test-key-value')
      expect(result).toEqual({ error: expect.stringMatching(/paused/i), status: 403, code: 'AGENT_PAUSED' })
    })

    it('ignores a refusal code it does not know: the bare 401', async () => {
      const mockRpc = vi.fn(async (name: string) =>
        name === 'api_key_refusal' ? { data: 'SOMETHING_NEW', error: null } : { data: [], error: null },
      )
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      mockCreateClient.mockReturnValue(besideLimits({ rpc: mockRpc }) as any)

      expect(await validateApiKey('gnubok_sk_test-key-value')).toEqual({ error: 'Invalid API key', status: 401 })
    })
  })

  describe('service accounts', () => {
    it('returns the service account the key belongs to', async () => {
      setupMockRpc({
        data: [{
          user_id: 'sponsor-1',
          company_id: 'company-456',
          api_key_id: 'ak_sa',
          api_key_name: 'Nyckel 1',
          scopes: ['invoices:read'],
          rate_limited: false,
          allowed_company_ids: ['company-456'],
          read_only_company_ids: null,
          service_account_id: 'sa-1',
          service_account_name: 'Nattlig fakturasynk',
        }],
        error: null,
      })

      const result = await validateApiKey('gnubok_sk_test-key-value')
      expect(result).toMatchObject({
        userId: 'sponsor-1',
        allowedCompanyIds: ['company-456'],
        serviceAccount: { id: 'sa-1', name: 'Nattlig fakturasynk' },
      })
    })

    it('answers a suspended service account with its own code, not the bare 401', async () => {
      const mockRpc = vi.fn(async (name: string) =>
        name === 'api_key_refusal'
          ? { data: 'SERVICE_ACCOUNT_SUSPENDED', error: null }
          : { data: [], error: null },
      )
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      mockCreateClient.mockReturnValue(besideLimits({ rpc: mockRpc }) as any)

      const result = await validateApiKey('gnubok_sk_test-key-value')
      expect(result).toMatchObject({ status: 403, code: 'SERVICE_ACCOUNT_SUSPENDED' })
      expect(mockRpc).toHaveBeenCalledWith('api_key_refusal', { p_key_hash: expect.any(String) })
    })

    describe('the reason a suspended account gives', () => {
      /**
       * validateApiKey's reads in order: the validation (no row), the
       * refusal's code, then the key's company and whether it is archived.
       */
      function suspendedKey(keyRead: { data?: unknown; error?: unknown }, companyRead: { data?: unknown; error?: unknown } = {}) {
        const mock = createQueuedMockSupabase()
        mock.enqueueMany([{ data: [] }, { data: 'SERVICE_ACCOUNT_SUSPENDED' }, keyRead, companyRead])
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        mockCreateClient.mockReturnValue(besideLimits(mock.supabase) as any)
        return mock
      }

      it('says the company is archived, with sentences of its own, keeping the code and the 403', async () => {
        const mock = suspendedKey({ data: { company_id: 'company-456' } }, { data: { archived_at: '2026-12-03T18:57:33Z' } })

        const result = await validateApiKey('gnubok_sk_test-key-value')

        expect(result).toEqual({
          error: 'Service account suspended: its company is archived',
          status: 403,
          code: 'SERVICE_ACCOUNT_SUSPENDED',
          answer: COMPANY_ARCHIVED_ANSWER,
        })
        const hash = hashApiKey('gnubok_sk_test-key-value')
        // The live service-account key with this hash, current or in its rotation grace.
        expect(mock.findCall('api_keys', 'or')).toEqual([`key_hash.eq.${hash},previous_key_hash.eq.${hash}`])
        expect(mock.findCall('api_keys', 'is')).toEqual(['revoked_at', null])
        expect(mock.findCall('api_keys', 'not')).toEqual(['service_account_id', 'is', null])
        expect(mock.findCall('companies', 'eq')).toEqual(['id', 'company-456'])
        // The archived sentences say nothing of the sponsor's role.
        expect(COMPANY_ARCHIVED_ANSWER.messageEn).toContain('archived')
        expect(COMPANY_ARCHIVED_ANSWER.messageSv).toContain('arkiverat')
        expect(COMPANY_ARCHIVED_ANSWER.messageEn).not.toMatch(/owner|admin/)
      })

      it("keeps the sponsor's reason, and no sentences of its own, when the company is live", async () => {
        suspendedKey({ data: { company_id: 'company-456' } }, { data: { archived_at: null } })

        expect(await validateApiKey('gnubok_sk_test-key-value')).toEqual({
          error: 'Service account suspended: its sponsor is no longer an owner or admin of the company',
          status: 403,
          code: 'SERVICE_ACCOUNT_SUSPENDED',
        })
      })

      it.each([
        ['the key read fails', { error: { code: '57014', message: 'canceling statement due to statement timeout' } }, {}],
        ['the key is not found', { data: null }, {}],
        ['the company read fails', { data: { company_id: 'company-456' } }, { error: { code: '57014', message: 'timeout' } }],
      ])("keeps the 403 and the sponsor's reason when %s", async (_case, keyRead, companyRead) => {
        suspendedKey(keyRead, companyRead)

        expect(await validateApiKey('gnubok_sk_test-key-value')).toEqual({
          error: 'Service account suspended: its sponsor is no longer an owner or admin of the company',
          status: 403,
          code: 'SERVICE_ACCOUNT_SUSPENDED',
        })
      })

      it('reads no company for a paused agent', async () => {
        const mock = createQueuedMockSupabase()
        mock.enqueueMany([{ data: [] }, { data: 'AGENT_PAUSED' }])
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        mockCreateClient.mockReturnValue(besideLimits(mock.supabase) as any)

        expect(await validateApiKey('gnubok_sk_test-key-value')).toMatchObject({ status: 403, code: 'AGENT_PAUSED' })
        expect(mock.supabase.from).not.toHaveBeenCalled()
      })
    })

    it('falls back to the bare 401 on a DB without the refusal function', async () => {
      const mockRpc = vi.fn(async (name: string) =>
        name === 'api_key_refusal'
          ? { data: null, error: { code: 'PGRST202', message: 'not found' } }
          : { data: [], error: null },
      )
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      mockCreateClient.mockReturnValue(besideLimits({ rpc: mockRpc }) as any)

      expect(await validateApiKey('gnubok_sk_test-key-value')).toEqual({ error: 'Invalid API key', status: 401 })
    })

    it('does not look up a refusal when the validation itself failed', async () => {
      const mockRpc = vi.fn().mockResolvedValue({ data: null, error: { message: 'db error' } })
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      mockCreateClient.mockReturnValue(besideLimits({ rpc: mockRpc }) as any)

      expect(await validateApiKey('gnubok_sk_test-key-value')).toEqual(UNREAD)
      expect(mockRpc).toHaveBeenCalledTimes(1)
    })

    it('names the actor service_account for a service account key, api_key otherwise', () => {
      expect(credentialActor({ apiKeyName: 'Nyckel 1', serviceAccount: { id: 'sa-1', name: 'Synk' } })).toEqual({
        type: 'service_account',
        label: 'Synk',
      })
      expect(credentialActor({ apiKeyName: 'Nyckel 1', serviceAccount: null })).toEqual({
        type: 'api_key',
        label: 'Nyckel 1',
      })
      expect(credentialActor({ serviceAccount: null })).toEqual({ type: 'api_key', label: 'Unnamed API key' })
    })

    it.skipIf(caller)("reads a registered client's own name once, for the records", async () => {
      const client = 'registered:11111111-1111-4111-8111-111111111111'
      const maybeSingle = vi.fn().mockResolvedValue({ data: { client_name: 'Egen klient' }, error: null })
      const from = vi.fn(() => ({ select: () => ({ eq: () => ({ maybeSingle }) }) }))
      const rpc = vi.fn().mockResolvedValue({
        data: [{ user_id: 'user-123', company_id: 'company-456', api_key_name: OAUTH_MCP_KEY_NAME, rate_limited: false, client }],
        error: null,
      })
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      mockCreateClient.mockReturnValue(besideLimits({ rpc, from }) as any)

      const result = await validateApiKey('gnubok_sk_test-key-value')

      expect(result).toMatchObject({ client, clientName: 'Egen klient (registered client)' })
      expect(from).toHaveBeenCalledWith('oauth_client_registrations')
    })

    it("names a partner's key by the partner, without the registered-client suffix", async () => {
      const chain: Record<string, unknown> = {}
      for (const method of ['select', 'in', 'order', 'limit']) chain[method] = vi.fn(() => chain)
      chain.then = (resolve: (v: unknown) => void) => resolve({ data: [{ slug: 'acme', name: 'Acme' }], error: null })
      const from = vi.fn(() => chain)
      const rpc = vi.fn().mockResolvedValue({
        data: [{ user_id: 'user-123', company_id: 'company-456', api_key_name: OAUTH_MCP_KEY_NAME, rate_limited: false, client: 'partner:acme' }],
        error: null,
      })
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      mockCreateClient.mockReturnValue(besideLimits({ rpc, from }) as any)

      const result = await validateApiKey('gnubok_sk_test-key-value')

      expect(result).toMatchObject({ client: 'partner:acme', clientName: 'Acme' })
      expect(from).toHaveBeenCalledWith('oauth_partner_clients')
      expect(chain.in).toHaveBeenCalledWith('slug', ['acme'])
      expect(credentialActor({ apiKeyName: OAUTH_MCP_KEY_NAME, client: 'partner:acme', clientName: 'Acme', serviceAccount: null }).label).toBe('Acme')
    })

    it('does not look a built-in client up', async () => {
      const from = vi.fn()
      const rpc = vi.fn().mockResolvedValue({
        data: [{ user_id: 'user-123', company_id: 'company-456', api_key_name: OAUTH_MCP_KEY_NAME, rate_limited: false, client: 'claude' }],
        error: null,
      })
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      mockCreateClient.mockReturnValue(besideLimits({ rpc, from }) as any)

      expect(await validateApiKey('gnubok_sk_test-key-value')).toMatchObject({ client: 'claude', clientName: null })
      expect(from).not.toHaveBeenCalled()
    })

    it('names an OAuth key mcp_oauth with its client, whichever door reads it', () => {
      expect(credentialActor({ apiKeyName: OAUTH_MCP_KEY_NAME, client: 'claude', serviceAccount: null })).toEqual({
        type: 'mcp_oauth',
        label: 'Claude (Anthropic)',
      })
      expect(credentialActor({ apiKeyName: OAUTH_MCP_KEY_NAME, client: 'chatgpt', serviceAccount: null }).label).toBe('ChatGPT (OpenAI)')
      expect(credentialActor({ apiKeyName: OAUTH_MCP_KEY_NAME, client: 'squidler', serviceAccount: null }).label).toBe('Squidler')
      expect(credentialActor({ apiKeyName: OAUTH_MCP_KEY_NAME, client: 'celemine', serviceAccount: null }).label).toBe('Celemine')
      expect(credentialActor({ apiKeyName: OAUTH_MCP_KEY_NAME, client: 'flytt_extension', serviceAccount: null }).label).toBe('Flytta till Accounted')
      expect(credentialActor({ apiKeyName: OAUTH_MCP_KEY_NAME, client: 'native_app', serviceAccount: null }).label).toBe('App')
    })

    it('names a registered client by its own name', () => {
      expect(
        credentialActor({
          apiKeyName: OAUTH_MCP_KEY_NAME,
          client: 'registered:11111111-1111-4111-8111-111111111111',
          clientName: 'Egen klient (registered client)',
          serviceAccount: null,
        }),
      ).toEqual({ type: 'mcp_oauth', label: 'Egen klient (registered client)' })
    })

    it('keeps the reserved name on a connector whose client is not known', () => {
      expect(credentialActor({ apiKeyName: OAUTH_MCP_KEY_NAME, client: null, serviceAccount: null })).toEqual({
        type: 'mcp_oauth',
        label: OAUTH_MCP_KEY_NAME,
      })
      expect(credentialActor({ apiKeyName: OAUTH_MCP_KEY_NAME, client: 'something-new', serviceAccount: null }).label).toBe(OAUTH_MCP_KEY_NAME)
    })

    it('never names a service account an OAuth key, whatever the key is called', () => {
      expect(
        credentialActor({ apiKeyName: OAUTH_MCP_KEY_NAME, serviceAccount: { id: 'sa-1', name: 'Synk' } }),
      ).toEqual({ type: 'service_account', label: 'Synk' })
    })

    it('carries the key\'s unattended ceiling, so every door the request reaches is bound by it (#125)', () => {
      expect(credentialActor({ apiKeyName: 'Nyckel 1', serviceAccount: null, unattendedCommitLimit: 5000 })).toEqual({
        type: 'api_key',
        label: 'Nyckel 1',
        unattendedCommitLimit: 5000,
      })
      expect(
        credentialActor({ serviceAccount: { id: 'sa-1', name: 'Synk' }, unattendedCommitLimit: 5000 }),
      ).toMatchObject({ type: 'service_account', unattendedCommitLimit: 5000 })
      expect(credentialActor({ apiKeyName: 'Nyckel 1', serviceAccount: null, unattendedCommitLimit: null })).toEqual({
        type: 'api_key',
        label: 'Nyckel 1',
      })
    })
  })

  describe('unattended commit limit', () => {
    it('surfaces a positive ceiling from the RPC row', async () => {
      setupMockRpc({
        data: [{
          user_id: 'user-123',
          company_id: 'company-456',
          scopes: ['transactions:read'],
          rate_limited: false,
          // numeric(14,2) comes back from PostgREST as a string.
          unattended_commit_limit: '25000.00',
        }],
        error: null,
      })

      const result = await validateApiKey('gnubok_sk_test-key-value')
      expect(result).toMatchObject({ unattendedCommitLimit: 25000 })
    })

    it('reads anything that is not a positive number as no ceiling', async () => {
      // The whole guard is NULL-first: an unparseable or non-positive value
      // must mean "unlimited", never "block every commit this key attempts".
      for (const raw of [null, undefined, 0, -1, 'abc', {}]) {
        setupMockRpc({
          data: [{
            user_id: 'user-123',
            company_id: 'company-456',
            scopes: ['transactions:read'],
            rate_limited: false,
            unattended_commit_limit: raw,
          }],
          error: null,
        })
        const result = await validateApiKey('gnubok_sk_test-key-value')
        expect(result).toMatchObject({ unattendedCommitLimit: null })
      }
    })
  })

  describe('allowed company ids (per-key allowlist, migration 20260928112721)', () => {
    it('surfaces the allowlist from the RPC row', async () => {
      setupMockRpc({
        data: [{
          user_id: 'user-123',
          company_id: 'company-456',
          scopes: ['transactions:read'],
          rate_limited: false,
          allowed_company_ids: ['company-456', 'company-789'],
        }],
        error: null,
      })

      const result = await validateApiKey('gnubok_sk_test-key-value')
      expect(result).toMatchObject({ allowedCompanyIds: ['company-456', 'company-789'] })
    })

    it('reads an absent or null value as no allowlist', async () => {
      // Absent = a DB that has not run the migration: the key keeps reaching
      // every membership, exactly as before the column existed.
      for (const raw of [undefined, null]) {
        setupMockRpc({
          data: [{
            user_id: 'user-123',
            company_id: 'company-456',
            scopes: ['transactions:read'],
            rate_limited: false,
            allowed_company_ids: raw,
          }],
          error: null,
        })
        const result = await validateApiKey('gnubok_sk_test-key-value')
        expect(result).toMatchObject({ allowedCompanyIds: null })
      }
    })

    it('refuses the key when the allowlist is present but empty or malformed', async () => {
      // Fail closed: reading these as null would turn a restricted key into
      // one that reaches every company the user belongs to.
      for (const raw of [[], 'company-456', { 0: 'x' }, [42], ['']]) {
        setupMockRpc({
          data: [{
            user_id: 'user-123',
            company_id: 'company-456',
            scopes: ['transactions:read'],
            rate_limited: false,
            allowed_company_ids: raw,
          }],
          error: null,
        })
        const result = await validateApiKey('gnubok_sk_test-key-value')
        expect(result).toEqual({ error: 'Invalid API key', status: 401 })
      }
    })
  })

  describe('read-only company ids (per-company access level, migration 20260928112724)', () => {
    function rpcRow(allowed: unknown, readOnly: unknown) {
      return {
        data: [{
          user_id: 'user-123',
          company_id: 'company-456',
          scopes: ['transactions:read', 'invoices:write'],
          rate_limited: false,
          allowed_company_ids: allowed,
          read_only_company_ids: readOnly,
        }],
        error: null,
      }
    }

    it('surfaces the read-only companies from the RPC row', async () => {
      setupMockRpc(rpcRow(['company-456', 'company-789'], ['company-789']))

      const result = await validateApiKey('gnubok_sk_test-key-value')
      expect(result).toMatchObject({
        allowedCompanyIds: ['company-456', 'company-789'],
        readOnlyCompanyIds: ['company-789'],
      })
    })

    it('reads an absent or null value as no read-only company', async () => {
      // Absent = a DB without the column, where no read-only row can exist.
      for (const raw of [undefined, null]) {
        setupMockRpc(rpcRow(['company-456'], raw))
        const result = await validateApiKey('gnubok_sk_test-key-value')
        expect(result).toMatchObject({ readOnlyCompanyIds: null })
      }
    })

    it('refuses the key when the read-only list is present but unreadable or outside the allowlist', async () => {
      // Fail closed: reading any of these as "none" would let the key write
      // in a company the user chose read-only for.
      const cases: Array<[unknown, unknown]> = [
        [['company-456'], []],
        [['company-456'], 'company-456'],
        [['company-456'], [42]],
        [['company-456'], ['company-789']],
        [null, ['company-456']],
      ]
      for (const [allowed, readOnly] of cases) {
        setupMockRpc(rpcRow(allowed, readOnly))
        const result = await validateApiKey('gnubok_sk_test-key-value')
        expect(result).toEqual({ error: 'Invalid API key', status: 401 })
      }
    })
  })

  describe('what the byrå limits (connection_limits, migration 20261220194217)', () => {
    const row = (over: Record<string, unknown> = {}) => ({
      data: [{ user_id: 'user-123', company_id: 'company-456', scopes: ['transactions:read'], rate_limited: false, ...over }],
      error: null,
    })

    it('answers none for a key without limits, and on a database without them', async () => {
      setupMockRpc(row())
      expect(await validateApiKey('gnubok_sk_test-key-value')).toMatchObject({ connectionLimits: null, pausedCompanyIds: null, allowedCompanyIds: null })
      limitsAnswer = () => ({ data: null, error: { code: 'PGRST202', message: 'Could not find the function' } })
      expect(await validateApiKey('gnubok_sk_test-key-value')).toMatchObject({ connectionLimits: null, pausedCompanyIds: null })
    })

    it('hands over the limits per company, and lets them ride with who the key acts as', async () => {
      setupMockRpc(row())
      limitsAnswer = () => ({ data: [{ company_id: 'Company-456', paused: false, levels: { 'bookkeeping.write': 'propose' } }], error: null })
      const result = await validateApiKey('gnubok_sk_test-key-value')
      if ('error' in result) throw new Error(result.error)
      expect(result.connectionLimits?.get('company-456')).toEqual({ 'bookkeeping.write': 'propose' })
      expect(credentialActor(result).connectionLimits).toBe(result.connectionLimits)
      expect(result.allowedCompanyIds).toBeNull()
    })

    it('takes a paused company out of the list, and of its read-only part, and leaves the default as it was', async () => {
      setupMockRpc(row({ allowed_company_ids: ['company-456', 'company-789'], read_only_company_ids: ['company-456'] }))
      limitsAnswer = () => ({ data: [{ company_id: 'company-456', paused: true, levels: {} }], error: null })
      // The default stays the paused one: a call naming no company is refused, never answered for another.
      expect(await validateApiKey('gnubok_sk_test-key-value')).toMatchObject({
        companyId: 'company-456',
        allowedCompanyIds: ['company-789'],
        readOnlyCompanyIds: [],
        pausedCompanyIds: ['company-456'],
      })
    })

    it('writes the list out for a key that reached every company, and lets the key into nothing when it cannot', async () => {
      setupMockRpc(row())
      limitsAnswer = () => ({ data: [{ company_id: 'company-456', paused: true, levels: {} }], error: null })
      contextMocks.liveCompanyIdsOfUser.mockResolvedValueOnce(['company-456', 'company-789'])
      expect(await validateApiKey('gnubok_sk_test-key-value')).toMatchObject({ allowedCompanyIds: ['company-789'] })
      expect(contextMocks.liveCompanyIdsOfUser).toHaveBeenCalledWith(expect.anything(), 'user-123')
      contextMocks.liveCompanyIdsOfUser.mockRejectedValueOnce(new Error('timeout'))
      expect(await validateApiKey('gnubok_sk_test-key-value')).toEqual(UNREAD)
    })

    it.skipIf(caller)('asks once more when the read fails, then says the key could not be checked', async () => {
      setupMockRpc(row())
      const answers = [{ data: null, error: { code: '57014', message: 'timeout' } }, { data: [], error: null }]
      limitsAnswer = () => answers.shift()!
      expect(await validateApiKey('gnubok_sk_test-key-value')).toMatchObject({ userId: 'user-123' })
      limitsAnswer = () => ({ data: null, error: { code: '57014', message: 'timeout' } })
      expect(await validateApiKey('gnubok_sk_test-key-value')).toEqual(UNREAD)
    })

    it('refuses the key on limits it does not understand', async () => {
      setupMockRpc(row())
      for (const bad of [
        { company_id: 'company-456', paused: false, levels: { 'bookkeeping.write': 'sometimes' } },
        { company_id: 'company-456', paused: false, levels: { unknown: 'never' } },
        { company_id: 'company-456', paused: 'yes', levels: {} },
        { company_id: null, paused: true, levels: {} },
      ]) {
        limitsAnswer = () => ({ data: [bad], error: null })
        expect(await validateApiKey('gnubok_sk_test-key-value')).toEqual({ error: 'Invalid API key', status: 401 })
      }
    })
  })

  describe('unbound keys (minted before the first company existed, issue #1814)', () => {
    function setupUnboundKeyClient(rpcRow: Record<string, unknown>) {
      const chain = {
        update: vi.fn(),
        eq: vi.fn(),
        is: vi.fn().mockResolvedValue({ data: null, error: null }),
      }
      chain.update.mockReturnValue(chain)
      chain.eq.mockReturnValue(chain)
      const from = vi.fn().mockReturnValue(chain)
      const rpc = vi.fn().mockResolvedValue({ data: [rpcRow], error: null })
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      mockCreateClient.mockReturnValue(besideLimits({ rpc, from }) as any)
      return { from, chain }
    }

    const unboundRow = {
      user_id: 'user-123',
      company_id: null,
      api_key_id: 'ak_1',
      api_key_name: 'MCP-klient (OAuth)',
      scopes: ['transactions:read'],
      rate_limited: false,
      mode: 'live',
    }

    it('binds the key to the user\'s company once one exists and heals the row', async () => {
      const { from, chain } = setupUnboundKeyClient(unboundRow)
      contextMocks.getActiveCompanyId.mockResolvedValue('company-789')

      const result = await validateApiKey('gnubok_sk_test-key-value')

      expect('companyId' in result && result.companyId).toBe('company-789')
      expect(from).toHaveBeenCalledWith('api_keys')
      expect(chain.update).toHaveBeenCalledWith({ company_id: 'company-789' })
      expect(chain.eq).toHaveBeenCalledWith('id', 'ak_1')
      // Only an unbound row is ever rewritten: a concurrent bind must not be clobbered.
      expect(chain.is).toHaveBeenCalledWith('company_id', null)
    })

    it('returns companyId null while the user still has no company', async () => {
      const { from } = setupUnboundKeyClient(unboundRow)
      contextMocks.getActiveCompanyId.mockResolvedValue(null)

      const result = await validateApiKey('gnubok_sk_test-key-value')

      expect('companyId' in result && result.companyId).toBeNull()
      expect(from).not.toHaveBeenCalled()
    })

    it('does not take a failed company resolution for a user without a company', async () => {
      const { from } = setupUnboundKeyClient(unboundRow)
      contextMocks.getActiveCompanyId.mockRejectedValue(new Error('db blip'))

      expect(await validateApiKey('gnubok_sk_test-key-value')).toEqual(UNREAD)
      expect(from).not.toHaveBeenCalled()
    })

    it('skips the heal when the RPC predates api_key_id in its return shape', async () => {
      const { from } = setupUnboundKeyClient({ ...unboundRow, api_key_id: undefined })
      contextMocks.getActiveCompanyId.mockResolvedValue('company-789')

      const result = await validateApiKey('gnubok_sk_test-key-value')

      expect('companyId' in result && result.companyId).toBe('company-789')
      expect(from).not.toHaveBeenCalled()
    })
  })
})
