import { NextResponse } from 'next/server'
import type { SupabaseClient } from '@supabase/supabase-js'
import {
  createServiceClientNoCookies,
  hashApiKey,
  hashRefreshToken,
  isRefreshToken,
  OAUTH_MCP_KEY_NAME,
  revokeApiKey,
} from '@/lib/auth/api-keys'
import {
  authenticateGrantClient,
  clientAuthenticationError,
  readClientCredentials,
  type PresentedClient,
} from '@/lib/auth/oauth-client-auth'
import { partnerClientValue } from '@/lib/auth/oauth-partner-clients'
import { createLogger } from '@/lib/logger'

const log = createLogger('mcp-oauth/revoke')

/** The api_keys row a token belongs to: one row per grant. */
interface Grant {
  id: string
  client: string | null
}

/**
 * RFC 7009: OAuth 2.0 Token Revocation.
 *
 * Takes `token` (an access token, i.e. the API key the token endpoint
 * issued, or a refresh token) and an optional `token_type_hint`. The two
 * token types carry distinct prefixes, so the token itself says which it is
 * and the hint is not needed; any hint value is accepted. Both types end the
 * whole grant: the access key and the refresh tokens live on one api_keys
 * row, and revoking it is the same revocation the app makes when a user
 * removes the connection (revokeApiKey).
 *
 * Client authentication is the token endpoint's: a partner client that holds
 * a secret authenticates with it (Basic or form body) and revokes only its
 * own grants; any other client is public, sends no credentials, and revokes
 * only grants whose client holds no secret.
 *
 * Answers 200 with an empty body whether or not anything was revoked
 * (unknown, invalid, already revoked, or another client's token), 400 for a
 * malformed request, 401 for failed client authentication, and 503 when the
 * lookup or the write fails, so the client retries (RFC 7009 section 2.2.1).
 */
export async function POST(request: Request) {
  const contentType = request.headers.get('content-type') || ''
  if (!contentType.includes('application/x-www-form-urlencoded')) {
    return invalidRequest('Use application/x-www-form-urlencoded')
  }
  const params = new URLSearchParams(await request.text())
  const token = params.get('token')
  if (!token) {
    return invalidRequest('token is required')
  }

  const presented = readClientCredentials(request.headers, params)
  if (presented.kind === 'malformed') {
    return clientAuthenticationError(presented)
  }

  const supabase = createServiceClientNoCookies()

  // The client this request authenticated as, settled before the token is
  // looked at, so the answer to bad credentials is the same for every token.
  const requester = await authenticatedRequester(supabase, presented)
  if (requester === 'unavailable') return temporarilyUnavailable()
  if (requester === 'refused') {
    log.info('revocation refused: client authentication failed', { credentials: presented.kind })
    return clientAuthenticationError(presented)
  }

  const tokenType = isRefreshToken(token) ? 'refresh_token' : 'access_token'
  const grant = await findGrant(supabase, token, tokenType)
  if (grant === 'unavailable') return temporarilyUnavailable()
  if (!grant) return revoked()

  const allowed = await mayRevoke(supabase, grant, requester)
  if (allowed === 'unavailable') return temporarilyUnavailable()
  if (!allowed) {
    log.info('revocation ignored: token issued to another client', { apiKeyId: grant.id, client: grant.client })
    return revoked()
  }

  const { error } = await revokeApiKey(supabase, grant.id)
  if (error) {
    log.error('revocation failed', { apiKeyId: grant.id })
    return temporarilyUnavailable()
  }
  log.info('grant revoked', { apiKeyId: grant.id, client: grant.client, tokenType })
  return revoked()
}

/**
 * The partner client (api_keys.client form) a request with a secret
 * authenticated as, or null for a request without one. A secret sent for a
 * client that holds none is not read, as on the token endpoint.
 */
async function authenticatedRequester(
  supabase: SupabaseClient,
  presented: Exclude<PresentedClient, { kind: 'malformed' }>,
): Promise<string | null | 'refused' | 'unavailable'> {
  if (presented.kind !== 'secret') return null
  const client = partnerClientValue(presented.clientId)
  const outcome = await authenticateGrantClient(supabase, client, presented)
  if (outcome === 'authenticated') return client
  if (outcome === 'public') return null
  return outcome
}

/**
 * The live OAuth grant a token belongs to, or null. An access token matches
 * the current key or the superseded one inside its grace window, the keys
 * validate_and_increment_api_key accepts; a refresh token matches the
 * current one or its predecessor, the tokens the refresh grant accepts.
 * Only rows the token endpoint minted are looked at.
 */
async function findGrant(
  supabase: SupabaseClient,
  token: string,
  tokenType: 'access_token' | 'refresh_token',
): Promise<Grant | null | 'unavailable'> {
  const hash = tokenType === 'refresh_token' ? hashRefreshToken(token) : hashApiKey(token)
  const match =
    tokenType === 'refresh_token'
      ? `refresh_token_hash.eq.${hash},previous_refresh_token_hash.eq.${hash}`
      : `key_hash.eq.${hash},previous_key_hash.eq.${hash}`
  const { data, error } = await supabase
    .from('api_keys')
    .select('id, client, key_hash, previous_key_expires_at')
    .eq('name', OAUTH_MCP_KEY_NAME)
    .is('revoked_at', null)
    .or(match)
    .limit(1)
    .maybeSingle()
  if (error) {
    log.error('grant lookup failed', { code: (error as { code?: string }).code })
    return 'unavailable'
  }
  const row = data as {
    id: string
    client: string | null
    key_hash: string | null
    previous_key_expires_at: string | null
  } | null
  if (!row) return null
  if (tokenType === 'access_token' && row.key_hash !== hash) {
    const graceEnds = row.previous_key_expires_at ? Date.parse(row.previous_key_expires_at) : NaN
    if (!(graceEnds > Date.now())) return null
  }
  return { id: row.id, client: row.client }
}

/**
 * Whether this request may revoke the grant: a request that authenticated as
 * a partner client revokes that client's grants only; a request without
 * client authentication revokes a grant only when its client holds no secret.
 */
async function mayRevoke(
  supabase: SupabaseClient,
  grant: Grant,
  requester: string | null,
): Promise<boolean | 'unavailable'> {
  if (requester !== null) return grant.client === requester
  const outcome = await authenticateGrantClient(supabase, grant.client, { kind: 'none' })
  if (outcome === 'unavailable') return 'unavailable'
  return outcome === 'public'
}

function revoked(): NextResponse {
  return new NextResponse(null, { status: 200, headers: { 'Cache-Control': 'no-store' } })
}

function invalidRequest(description: string): NextResponse {
  return NextResponse.json({ error: 'invalid_request', error_description: description }, { status: 400 })
}

function temporarilyUnavailable(): NextResponse {
  return NextResponse.json(
    { error: 'temporarily_unavailable', error_description: 'Revocation could not be completed, retry later' },
    { status: 503, headers: { 'Retry-After': '5' } },
  )
}
