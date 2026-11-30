import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createTableMockSupabase, type TableMockResolver } from '@/tests/helpers'

const mocks = vi.hoisted(() => ({
  supabaseFactory: vi.fn(),
}))

vi.mock('@/lib/logger', () => {
  const logger = {
    info: vi.fn(),
    warn: vi.fn(),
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

import { POST } from '../route'
import {
  OAUTH_MCP_KEY_NAME,
  generateApiKey,
  generateRefreshToken,
  hashRefreshToken,
} from '@/lib/auth/api-keys'
import { hashClientSecret } from '@/lib/auth/oauth-client-auth'

interface KeyRow {
  id: string
  name: string
  client: string | null
  key_hash: string
  previous_key_hash: string | null
  previous_key_expires_at: string | null
  refresh_token_hash: string | null
  previous_refresh_token_hash: string | null
  revoked_at: string | null
}

/** Partner clients that hold a secret; any other client is public. */
const PARTNER_SECRETS: Record<string, string> = { acme: 'acme-secret', other: 'other-secret' }

/**
 * api_keys as rows: the lookup answers the live row whose filters and `.or()`
 * hash match, and the revoke sets revoked_at on the live row with that id.
 */
function apiKeysTable(rows: KeyRow[]): TableMockResolver {
  return (chain) => {
    const eqs = chain.filter((c) => c.method === 'eq').map((c) => c.args as [keyof KeyRow, unknown])
    const update = chain.find((c) => c.method === 'update')
    if (update) {
      const id = eqs.find(([column]) => column === 'id')?.[1]
      const row = rows.find((r) => r.id === id && r.revoked_at === null)
      if (!row) return { data: null }
      Object.assign(row, update.args[0])
      return { data: { id: row.id } }
    }
    const alternatives = String(chain.find((c) => c.method === 'or')?.args[0] ?? '')
      .split(',')
      .map((part) => {
        const [column, operator, value] = part.split('.')
        expect(operator).toBe('eq')
        return [column as keyof KeyRow, value] as const
      })
    const row = rows.find(
      (r) =>
        r.revoked_at === null &&
        eqs.every(([column, value]) => r[column] === value) &&
        alternatives.some(([column, value]) => r[column] === value),
    )
    return {
      data: row
        ? { id: row.id, client: row.client, key_hash: row.key_hash, previous_key_expires_at: row.previous_key_expires_at }
        : null,
    }
  }
}

const clientAuthentication: TableMockResolver = (chain) => {
  const { p_client, p_client_id, p_client_secret_hash } = chain[0].args[0] as {
    p_client: string | null
    p_client_id: string | null
    p_client_secret_hash: string | null
  }
  const slug = /^partner:(.+)$/.exec(p_client ?? '')?.[1]
  const secret = slug ? PARTNER_SECRETS[slug] : undefined
  if (!secret) return { data: 'public' }
  const authenticated = p_client_id === slug && p_client_secret_hash === hashClientSecret(secret)
  return { data: authenticated ? 'authenticated' : 'refused' }
}

/** One OAuth grant: the current access key and refresh token on one row. */
function grant(id: string, client: string | null) {
  const access = generateApiKey()
  const refresh = generateRefreshToken()
  const previousAccess = generateApiKey()
  const previousRefresh = generateRefreshToken()
  const row: KeyRow = {
    id,
    name: OAUTH_MCP_KEY_NAME,
    client,
    key_hash: access.hash,
    previous_key_hash: previousAccess.hash,
    previous_key_expires_at: new Date(Date.now() + 60_000).toISOString(),
    refresh_token_hash: refresh.hash,
    previous_refresh_token_hash: previousRefresh.hash,
    revoked_at: null,
  }
  return {
    row,
    accessToken: access.key,
    refreshToken: refresh.token,
    previousAccessToken: previousAccess.key,
    previousRefreshToken: previousRefresh.token,
  }
}

function revokeRequest(body: Record<string, string>, headers: Record<string, string> = {}) {
  return new Request('http://localhost/api/mcp-oauth/revoke', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...headers },
    body: new URLSearchParams(body).toString(),
  })
}

function basic(clientId: string, secret: string) {
  return { Authorization: `Basic ${Buffer.from(`${clientId}:${secret}`).toString('base64')}` }
}

describe('POST /api/mcp-oauth/revoke', () => {
  let claude: ReturnType<typeof grant>
  let partner: ReturnType<typeof grant>
  let manual: { row: KeyRow; key: string }
  let db: ReturnType<typeof createTableMockSupabase>

  beforeEach(() => {
    vi.clearAllMocks()
    claude = grant('key-claude', 'claude')
    partner = grant('key-acme', 'partner:acme')
    const manualKey = generateApiKey()
    manual = {
      key: manualKey.key,
      row: {
        id: 'key-manual',
        name: 'Bokföringsskript',
        client: null,
        key_hash: manualKey.hash,
        previous_key_hash: null,
        previous_key_expires_at: null,
        refresh_token_hash: null,
        previous_refresh_token_hash: null,
        revoked_at: null,
      },
    }
    db = createTableMockSupabase({
      api_keys: apiKeysTable([claude.row, partner.row, manual.row]),
      'rpc:oauth_client_authentication': clientAuthentication,
    })
    mocks.supabaseFactory.mockReturnValue(db.supabase)
  })

  /** The ids the route revoked, from the update calls it made. */
  function revokedIds(): unknown[] {
    return db.findCalls('api_keys', 'eq').filter(([column]) => column === 'id').map(([, id]) => id)
  }

  async function expectEmpty200(res: Response) {
    expect(res.status).toBe(200)
    expect(await res.text()).toBe('')
  }

  describe('access token', () => {
    it('revokes the grant the key belongs to and answers 200 with an empty body', async () => {
      const res = await POST(revokeRequest({ token: claude.accessToken, token_type_hint: 'access_token', client_id: 'any' }))

      await expectEmpty200(res)
      expect(claude.row.revoked_at).not.toBeNull()
      expect(partner.row.revoked_at).toBeNull()
      // The same write the app makes when a user removes the connection.
      expect(db.payloads('api_keys', 'update')).toEqual([{ revoked_at: expect.any(String) }])
      expect(db.findCall('api_keys', 'is')).toEqual(['revoked_at', null])
      expect(revokedIds()).toEqual(['key-claude'])
    })

    it('looks only at keys the token endpoint minted', async () => {
      const res = await POST(revokeRequest({ token: claude.accessToken }))

      await expectEmpty200(res)
      expect(db.findCall('api_keys', 'eq')).toEqual(['name', OAUTH_MCP_KEY_NAME])
    })

    it('revokes the grant for the superseded key while its grace window is open', async () => {
      const res = await POST(revokeRequest({ token: claude.previousAccessToken }))

      await expectEmpty200(res)
      expect(claude.row.revoked_at).not.toBeNull()
    })

    it('revokes nothing for a superseded key whose grace window has closed', async () => {
      claude.row.previous_key_expires_at = new Date(Date.now() - 1_000).toISOString()

      const res = await POST(revokeRequest({ token: claude.previousAccessToken }))

      await expectEmpty200(res)
      expect(claude.row.revoked_at).toBeNull()
      expect(db.payloads('api_keys', 'update')).toEqual([])
    })

    it('revokes nothing for a manually created key', async () => {
      const res = await POST(revokeRequest({ token: manual.key }))

      await expectEmpty200(res)
      expect(manual.row.revoked_at).toBeNull()
      expect(db.payloads('api_keys', 'update')).toEqual([])
    })
  })

  describe('refresh token', () => {
    it('revokes the grant and with it the access key it issued', async () => {
      const res = await POST(revokeRequest({ token: claude.refreshToken, token_type_hint: 'refresh_token' }))

      await expectEmpty200(res)
      expect(claude.row.revoked_at).not.toBeNull()
      expect(revokedIds()).toEqual(['key-claude'])
      expect(db.findCall('api_keys', 'or')).toEqual([
        `refresh_token_hash.eq.${hashRefreshToken(claude.refreshToken)},previous_refresh_token_hash.eq.${hashRefreshToken(claude.refreshToken)}`,
      ])
    })

    it('revokes the grant for the predecessor the refresh grant still honours', async () => {
      const res = await POST(revokeRequest({ token: claude.previousRefreshToken }))

      await expectEmpty200(res)
      expect(claude.row.revoked_at).not.toBeNull()
    })

    it('finds the token whatever the hint says, and ignores an unknown hint', async () => {
      const wrongHint = await POST(revokeRequest({ token: claude.refreshToken, token_type_hint: 'access_token' }))
      await expectEmpty200(wrongHint)
      expect(claude.row.revoked_at).not.toBeNull()

      const unknownHint = await POST(revokeRequest({ token: partner.accessToken, token_type_hint: 'id_token' }, basic('acme', 'acme-secret')))
      await expectEmpty200(unknownHint)
      expect(partner.row.revoked_at).not.toBeNull()
    })
  })

  describe('unknown and already revoked tokens', () => {
    it('answers 200 with an empty body for a token no grant knows', async () => {
      for (const token of [generateApiKey().key, generateRefreshToken().token, 'not-a-token']) {
        await expectEmpty200(await POST(revokeRequest({ token })))
      }
      expect(db.payloads('api_keys', 'update')).toEqual([])
    })

    it('answers 200 again for a grant that is already revoked', async () => {
      await expectEmpty200(await POST(revokeRequest({ token: claude.accessToken })))
      await expectEmpty200(await POST(revokeRequest({ token: claude.refreshToken })))
      expect(db.payloads('api_keys', 'update')).toHaveLength(1)
    })
  })

  describe('a token issued to another client', () => {
    it('is not revoked for a partner authenticated as itself, and the answer is still 200', async () => {
      const res = await POST(revokeRequest({ token: claude.accessToken }, basic('other', 'other-secret')))

      await expectEmpty200(res)
      expect(claude.row.revoked_at).toBeNull()
      expect(db.payloads('api_keys', 'update')).toEqual([])
    })

    it('is not revoked without the secret of the partner it was issued to', async () => {
      const res = await POST(revokeRequest({ token: partner.refreshToken, client_id: 'acme' }))

      await expectEmpty200(res)
      expect(partner.row.revoked_at).toBeNull()
      expect(db.payloads('api_keys', 'update')).toEqual([])
    })

    it('is revoked once the partner authenticates as the client it was issued to', async () => {
      const res = await POST(
        revokeRequest({ token: partner.refreshToken, client_id: 'acme', client_secret: 'acme-secret' }),
      )

      await expectEmpty200(res)
      expect(partner.row.revoked_at).not.toBeNull()
      expect(claude.row.revoked_at).toBeNull()
    })
  })

  describe('malformed requests', () => {
    it('answers 400 invalid_request without a token', async () => {
      const res = await POST(revokeRequest({ token_type_hint: 'access_token' }))

      expect(res.status).toBe(400)
      expect((await res.json()).error).toBe('invalid_request')
      expect(db.supabase.from).not.toHaveBeenCalled()
    })

    it('answers 400 invalid_request for a body that is not form encoded', async () => {
      const res = await POST(
        new Request('http://localhost/api/mcp-oauth/revoke', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token: claude.accessToken }),
        }),
      )

      expect(res.status).toBe(400)
      expect((await res.json()).error).toBe('invalid_request')
      expect(claude.row.revoked_at).toBeNull()
    })

    it('answers 400 invalid_request for client credentials sent two ways at once', async () => {
      const res = await POST(
        revokeRequest({ token: partner.accessToken, client_secret: 'acme-secret' }, basic('acme', 'acme-secret')),
      )

      expect(res.status).toBe(400)
      expect((await res.json()).error).toBe('invalid_request')
      expect(partner.row.revoked_at).toBeNull()
    })
  })

  describe('client authentication and failures', () => {
    it('answers 401 invalid_client for a wrong secret, before the token is looked up', async () => {
      const res = await POST(revokeRequest({ token: partner.accessToken }, basic('acme', 'wrong')))

      expect(res.status).toBe(401)
      expect(res.headers.get('WWW-Authenticate')).toContain('Basic')
      expect((await res.json()).error).toBe('invalid_client')
      expect(db.supabase.from).not.toHaveBeenCalled()
      expect(partner.row.revoked_at).toBeNull()
    })

    it('answers 503 when the lookup fails, so the client retries', async () => {
      db.setTable('api_keys', { data: null, error: { code: '57014', message: 'timeout' } })

      const res = await POST(revokeRequest({ token: claude.accessToken }))

      expect(res.status).toBe(503)
      expect(claude.row.revoked_at).toBeNull()
    })
  })
})
