import { NextResponse } from 'next/server'
import { decryptAuthCode, verifyPkce, hashAuthCode } from '@/lib/auth/oauth-codes'
import {
  generateApiKey,
  OAUTH_MCP_KEY_NAME,
  generateRefreshToken,
  hashRefreshToken,
  deriveRotatedCredentials,
  createServiceClientNoCookies,
  validateScopes,
  findStageApproveConflict,
  DEFAULT_OAUTH_SCOPES,
  type ApiKeyScope,
} from '@/lib/auth/api-keys'
import { builtInRedirectProvider, capScopesForRole, lookupCompanyRole, resolveRedirectUri } from '@/lib/auth/oauth-allowlist'
import {
  authenticateGrantClient,
  clientAuthenticationError,
  readClientCredentials,
  type PresentedClient,
} from '@/lib/auth/oauth-client-auth'
import { partnerByraRateLimit, partnerClientValue } from '@/lib/auth/oauth-partner-clients'
import { unreadRfc6749Response } from '@/lib/auth/credential-unread'
import { getActiveCompanyId } from '@/lib/company/context'
import { isUuid } from '@/lib/invariants/uuid'
import { toError } from '@/lib/errors/to-error'
import { createLogger } from '@/lib/logger'
import { getByraMembership } from '@/lib/clients/fetch-client-overview'
import { CREDENTIAL_NO_STORE_HEADERS } from '@/lib/api/v1/security-headers'

const ACCESS_TOKEN_TTL_SECONDS = 3600

// How long the access key a refresh supersedes keeps working, so requests
// already in flight with it finish (issue #710). Only the access key: whether
// a replayed refresh token is honoured depends on the grant's state, not on
// time (crm#1043, see handleRefreshTokenGrant).
const ACCESS_KEY_GRACE_SECONDS = 120

const log = createLogger('mcp-oauth/token')

// RFC 6749 5.2 limits error_description to printable ASCII, so this is the
// English sentence; the structured AGENT_PAUSED message every door answers a
// paused agent's key with carries the Swedish one.
const AGENT_PAUSED_DESCRIPTION =
  'AGENT_PAUSED: this agent is paused in Accounted. The person responsible for it can resume it under Settings.'

/**
 * OAuth 2.0 Token Endpoint.
 *
 * Supports two grant types:
 *   - authorization_code: exchange a PKCE-protected auth code for a fresh
 *     api_key (access_token) plus a refresh_token.
 *   - refresh_token: rotate both the refresh_token and the api_key. The
 *     api_key does not expire server-side until a refresh supersedes it or
 *     the grant is revoked (in Settings, or by the client at
 *     app/api/mcp-oauth/revoke); expires_in is a hint so clients refresh on
 *     a cadence.
 *
 * A partner client that holds a secret authenticates on both grants
 * (lib/auth/oauth-client-auth.ts); every other client is public and sends
 * no credentials.
 */
export async function POST(request: Request) {
  // A failure nobody foresaw answers as this endpoint's errors do (RFC 6749
  // section 5.2), not as a 500 with no OAuth error in it.
  const response = await exchange(request).catch((err: unknown) => {
    log.error('token request failed', toError(err))
    return NextResponse.json({ error: 'server_error', error_description: 'The request could not be completed' }, { status: 500 })
  })
  // RFC 6749 section 5.1: no response of the token endpoint is cached, the
  // ones carrying an access and refresh token above all.
  for (const [name, value] of Object.entries(CREDENTIAL_NO_STORE_HEADERS)) {
    response.headers.set(name, value)
  }
  return response
}

async function exchange(request: Request): Promise<Response> {
  let params: URLSearchParams

  const contentType = request.headers.get('content-type') || ''
  if (contentType.includes('application/x-www-form-urlencoded')) {
    const text = await request.text()
    params = new URLSearchParams(text)
  } else if (contentType.includes('application/json')) {
    const json = await request.json()
    params = new URLSearchParams(json as Record<string, string>)
  } else {
    return NextResponse.json({ error: 'unsupported_content_type' }, { status: 400 })
  }

  const grantType = params.get('grant_type')
  const presented = readClientCredentials(request.headers, params)

  if (grantType === 'authorization_code') {
    return handleAuthorizationCodeGrant(params, presented)
  }

  if (grantType === 'refresh_token') {
    return handleRefreshTokenGrant(params, presented)
  }

  return NextResponse.json(
    {
      error: 'unsupported_grant_type',
      error_description: 'Only authorization_code and refresh_token are supported',
    },
    { status: 400 }
  )
}

async function handleAuthorizationCodeGrant(params: URLSearchParams, presented: PresentedClient) {
  const code = params.get('code')
  const codeVerifier = params.get('code_verifier')
  const redirectUri = params.get('redirect_uri')

  if (!code) {
    return NextResponse.json(
      { error: 'invalid_request', error_description: 'Missing code parameter' },
      { status: 400 }
    )
  }

  const payload = decryptAuthCode(code)
  if (!payload) {
    return NextResponse.json(
      { error: 'invalid_grant', error_description: 'Invalid or expired authorization code' },
      { status: 400 }
    )
  }

  if (redirectUri && redirectUri !== payload.redirectUri) {
    return NextResponse.json(
      { error: 'invalid_grant', error_description: 'redirect_uri mismatch' },
      { status: 400 }
    )
  }

  if (!codeVerifier) {
    return NextResponse.json(
      { error: 'invalid_request', error_description: 'code_verifier is required' },
      { status: 400 }
    )
  }

  if (!verifyPkce(codeVerifier, payload.codeChallenge)) {
    return NextResponse.json(
      { error: 'invalid_grant', error_description: 'PKCE verification failed' },
      { status: 400 }
    )
  }

  // A consent that ticked a strict subset of the user's companies carries
  // that subset as companyIds; the key is then restricted to exactly those
  // (api_key_companies rows below). Only an absent list means unrestricted:
  // a list that is present but empty or unreadable fails closed, before the
  // code is consumed and before any key exists.
  const parsedAllowlist = parseCompanyAllowlist(payload.companyIds)
  if (!parsedAllowlist.ok) {
    return NextResponse.json(
      { error: 'invalid_grant', error_description: 'Authorization code carried an invalid company allowlist' },
      { status: 400 }
    )
  }
  const allowlist = parsedAllowlist.allowlist
  // The consent's read-only companies travel next to the allowlist and fail
  // closed the same way: present but empty, unreadable, or naming a company
  // outside the allowlist refuses the exchange before any key exists, so a
  // broken list can never mint a key that writes where the user chose read.
  const parsedReadOnly = parseReadOnlyCompanies(payload.readOnlyCompanyIds, allowlist)
  if (!parsedReadOnly.ok) {
    return NextResponse.json(
      { error: 'invalid_grant', error_description: 'Authorization code carried an invalid read-only company list' },
      { status: 400 }
    )
  }
  const readOnlyCompanyIds = parsedReadOnly.readOnly

  const codeHash = hashAuthCode(code)
  const supabase = createServiceClientNoCookies()

  const { error: spendError } = await supabase
    .from('oauth_used_codes')
    .insert({ code_hash: codeHash })

  if (spendError?.code === '23505') {
    return NextResponse.json(
      { error: 'invalid_grant', error_description: 'Authorization code already used' },
      { status: 400 }
    )
  }
  // Whether the code was used before could not be told: no key is minted, and
  // the client may send the same exchange again. The code may be spent all the
  // same, when only the answer was lost, so the text names the way on from
  // there too. From here on it is spent, and a later failure answers
  // server_error: repeating cannot help.
  if (spendError) {
    log.error('authorization code not spent', { code: spendError.code, message: spendError.message })
    return unreadRfc6749Response('The authorization code', spendError, 'Try again in a moment, and sign in again if the code is refused then.')
  }

  // Clean up expired codes (non-blocking, best-effort)
  supabase
    .from('oauth_used_codes')
    .delete()
    .lt('created_at', new Date(Date.now() - 10 * 60 * 1000).toISOString())
    .then(() => {})

  // Bind the key to the company the consent page showed (carried in the code
  // payload), so the role cap below is checked against the company the user
  // actually consented for. Codes minted before the field existed, and
  // companyless consents (signed up from the OAuth popup, issue #1814),
  // resolve the active company here instead; null leaves the key unbound and
  // validateApiKey binds it on the first call after a company exists.
  //
  // A restricted key's default company must be one of its allowed
  // companies. /authorize guarantees that; it is re-checked here because the
  // code is a boundary we treat as hostile, and a default outside the
  // allowlist would be a key that reaches more than the user consented to.
  const consentedCompanyId =
    typeof payload.companyId === 'string' && payload.companyId.length > 0
      ? payload.companyId
      : null
  const companyId = allowlist
    ? consentedCompanyId && allowlist.includes(consentedCompanyId)
      ? consentedCompanyId
      : allowlist[0]
    : consentedCompanyId ?? (await getActiveCompanyId(supabase, payload.userId))

  const { key, hash, prefix } = generateApiKey()
  const refresh = generateRefreshToken()

  // Use the scopes the user consented to during /authorize. Re-validate
  // every value against API_KEY_SCOPES even though /authorize already did:
  // the auth code is AEAD-encrypted but we treat the boundary as
  // hostile by default (V9.2.1, defense-in-depth).
  let grantedScopes: ApiKeyScope[]
  if (payload.scopes && Array.isArray(payload.scopes) && payload.scopes.length > 0) {
    const revalidated = validateScopes(payload.scopes)
    if (!revalidated) {
      return NextResponse.json(
        { error: 'invalid_grant', error_description: 'Authorization code carried no valid scopes' },
        { status: 400 }
      )
    }
    grantedScopes = revalidated
  } else {
    // Code minted with no scope (Claude's existing flow). Fall back to the
    // read-only OAuth defaults: destructive scopes must be requested
    // explicitly (GDPR Art. 25(2)).
    grantedScopes = DEFAULT_OAUTH_SCOPES
  }

  // Re-apply the role cap /authorize computed, against the live membership:
  // a viewer's key is read-only even if the code payload says otherwise, and
  // a role demoted between consent and exchange is honoured. A failed lookup
  // is a hard stop rather than a silent downgrade or widening.
  if (companyId) {
    const lookup = await lookupCompanyRole(supabase, payload.userId, companyId)
    if (lookup.error) {
      console.error('[mcp-oauth/token] role lookup failed', { message: lookup.error })
      return NextResponse.json(
        { error: 'server_error', error_description: 'Failed to resolve company role' },
        { status: 500 }
      )
    }
    const capped = capScopesForRole(grantedScopes, lookup.role)
    grantedScopes = capped.length > 0 ? capped : capScopesForRole(DEFAULT_OAUTH_SCOPES, lookup.role)
  }

  // Segregation of duties, mirrored from app/api/settings/api-keys: a key
  // that can both stage and approve is recorded as an acknowledged risk
  // acceptance. The consent page shows the rule above the Allow button while
  // approve is ticked together with a staging scope (and always when its
  // script cannot run, since the sentence is rendered visible and only the
  // script hides it), so the consent click is the self-attestation
  // (ASVS V16.1.1 / SOC 2 CC6.1). Only the scopes
  // actually granted count, after the role cap: approve is never pre-ticked
  // (product decision 2026-10-03, issue #3408), so a default one-click
  // consent records nothing here.
  const conflictingScope = findStageApproveConflict(grantedScopes)
  const sodAcknowledgedAt = conflictingScope ? new Date().toISOString() : null
  let storedClient: string | null = builtInRedirectProvider(payload.redirectUri)
  if (!storedClient && typeof payload.partnerClientId === 'string') {
    // The partner client /authorize issued the code to.
    storedClient = partnerClientValue(payload.partnerClientId)
  }
  if (!storedClient) {
    // The partner row, or the registration, /authorize resolved for this
    // user: several users may each have registered the same URI (crm#1654).
    const resolution = await resolveRedirectUri(payload.redirectUri, supabase, { consentingUserId: payload.userId })
    // Without its client the key would skip that client's authentication
    // below: a client nobody could name counts as public.
    if (!resolution.allowed && resolution.unavailable) {
      return NextResponse.json(
        { error: 'server_error', error_description: 'Failed to identify the client' },
        { status: 500 }
      )
    }
    if (resolution.allowed && resolution.kind === 'registered') storedClient = `registered:${resolution.registrationId}`
    if (resolution.allowed && resolution.kind === 'partner') storedClient = partnerClientValue(resolution.slug)
  }

  // The code is exchanged only for the client it was issued to: a client
  // that holds a secret authenticates as itself (RFC 6749 section 4.1.3);
  // any other client is public, and PKCE above bound its code. Checked here,
  // once the client is known, also for a code from before the binding
  // existed. A failed lookup refuses the exchange: a client with a secret is
  // never treated as public.
  const clientAuthentication = await authenticateGrantClient(supabase, storedClient, presented)
  if (clientAuthentication === 'unavailable') {
    return NextResponse.json(
      { error: 'server_error', error_description: 'Failed to authenticate the client' },
      { status: 500 }
    )
  }
  if (clientAuthentication === 'refused') {
    log.info('code exchange refused: client authentication failed', { client: storedClient, credentials: presented.kind })
    return clientAuthenticationError(presented)
  }

  // A reconnect lands on the same connector identity as the connection it
  // replaces (one per user and client, migration 20261029100000), so a
  // paused agent cannot sign in again around its pause. Refused before a key
  // exists. The key would be refused at every call anyway, so a failed
  // lookup (a database without the table) lets the exchange through.
  if (await connectorIsPaused(supabase, payload.userId, storedClient)) {
    log.info('authorization refused: agent paused', { userId: payload.userId, client: storedClient })
    return NextResponse.json(
      { error: 'invalid_grant', error_description: AGENT_PAUSED_DESCRIPTION },
      { status: 400 }
    )
  }

  // The key row and its company allowlist rows (for a restricted consent)
  // are written by one SECURITY DEFINER RPC in one transaction. A key with
  // no allowlist rows reaches every company its user belongs to, so the two
  // writes must stand or fall together: two PostgREST requests with a
  // compensating revoke in between could leave a live key that reaches more
  // than the user ticked (migration 20260928112722). The RPC also re-checks
  // that every allowed company is a live membership and that the default
  // sits inside the list; a refusal fails the exchange and the client can
  // restart consent.
  const { error: createError } = await supabase.rpc('create_api_key_with_allowlist', {
    p_user_id: payload.userId,
    p_company_id: companyId,
    p_key_hash: hash,
    p_key_prefix: prefix,
    p_name: OAUTH_MCP_KEY_NAME,
    p_scopes: grantedScopes,
    // Column default ('live'); the OAuth path never mints test keys.
    p_mode: null,
    // Which built-in client this is (claude, chatgpt, grok, ...): the
    // onboarding Done step and Hem show a connected state per client.
    // The redirect URI was validated against the allowlist at /authorize
    // and travels in the code payload. Registered clients carry a typed
    // reference for actor labels, never a client-supplied provider name.
    p_client: storedClient,
    p_refresh_token_hash: refresh.hash,
    p_sod_acknowledged_at: sodAcknowledgedAt,
    p_sod_acknowledged_by: sodAcknowledgedAt ? payload.userId : null,
    p_unattended_commit_limit: null,
    p_company_ids: allowlist,
    p_read_only_company_ids: readOnlyCompanyIds,
  })

  if (createError) {
    // This 500 was silent while api_keys.company_id was NOT NULL and every
    // companyless signup died here (2026-08-26): always log the DB error.
    console.error('[mcp-oauth/token] api key create failed', {
      code: createError.code,
      message: createError.message,
      companyless: companyId === null,
      restricted: allowlist !== null,
      keyPrefix: prefix,
    })
    return NextResponse.json(
      { error: 'server_error', error_description: 'Failed to create API key' },
      { status: 500 }
    )
  }

  // A partner client may give the keys of its byrå users a per-minute limit of its own. Set once the key
  // exists; a failed read or write leaves the column default, never a higher limit than the row says.
  const rpm = await partnerByraRateLimit(supabase, storedClient).catch((e: unknown) => {
    log.warn('partner rate limit lookup failed, default kept', { keyPrefix: prefix, message: e instanceof Error ? e.message : String(e) })
    return null
  })
  const byra = rpm
    ? await getByraMembership(supabase, payload.userId).catch((e: unknown) => {
        log.warn('byrå membership read failed, partner limit not applied', { keyPrefix: prefix, message: e instanceof Error ? e.message : String(e) })
        return null
      })
    : null
  if (rpm && byra) {
    const { error: rpmError } = await supabase.from('api_keys').update({ rate_limit_rpm: rpm }).eq('key_hash', hash)
    if (rpmError) log.warn('partner rate limit not set on the new key', { keyPrefix: prefix, code: rpmError.code })
  }

  if (conflictingScope) {
    // High-risk security event, same shape the manual create route logs.
    console.warn('[mcp-oauth/token] api_key.sod_acknowledged', {
      keyPrefix: prefix,
      conflictingScope,
      scopes: grantedScopes,
      acknowledgedBy: payload.userId,
      companyId,
    })
  }

  return NextResponse.json({
    access_token: key,
    token_type: 'Bearer',
    expires_in: ACCESS_TOKEN_TTL_SECONDS,
    refresh_token: refresh.token,
    scope: grantedScopes.join(' '),
  })
}

/**
 * Whether the live connector identity of (user, client) is paused. Mirrors
 * the identity the api_keys trigger attaches a new OAuth key to: kind
 * connector, not revoked, same sponsor and client (a missing client is one
 * connector too). Any lookup error answers false: validation refuses a paused
 * identity's keys regardless, so this check only saves minting a dead key.
 */
async function connectorIsPaused(
  supabase: ReturnType<typeof createServiceClientNoCookies>,
  userId: string,
  client: string | null,
): Promise<boolean> {
  try {
    let query = supabase
      .from('agent_identities')
      .select('id')
      .eq('sponsor_user_id', userId)
      .eq('kind', 'connector')
      .is('revoked_at', null)
      .not('paused_at', 'is', null)
    query = client === null ? query.is('client', null) : query.eq('client', client)
    const { data, error } = await query.limit(1)
    if (error) {
      log.warn('agent identity pause lookup failed', { code: error.code })
      return false
    }
    return Array.isArray(data) && data.length > 0
  } catch (err) {
    log.warn('agent identity pause lookup threw', { message: err instanceof Error ? err.message : String(err) })
    return false
  }
}

/**
 * The company allowlist carried in the auth code.
 *
 * Absent (undefined or null) means the consent was unrestricted: `ok` with
 * null. Anything else is an allowlist the consent DID set, so it must narrow
 * the key: only UUID-shaped strings survive and duplicates collapse, and a
 * value that is not an array, or an array that empties out after that, is
 * `invalid`. Reading it as null would mint an unrestricted key from a
 * consent that ticked a subset, so the caller fails the exchange instead.
 */
function parseCompanyAllowlist(
  raw: unknown,
): { ok: true; allowlist: string[] | null } | { ok: false } {
  if (raw === undefined || raw === null) return { ok: true, allowlist: null }
  if (!Array.isArray(raw)) return { ok: false }
  const ids = Array.from(new Set(raw.filter(isUuid)))
  return ids.length > 0 ? { ok: true, allowlist: ids } : { ok: false }
}

/**
 * The code's read-only companies: absent or null means none. A present
 * value must be a non-empty list of ids that all sit inside a non-null
 * allowlist (/authorize only ever writes that shape; create_api_key_with_
 * allowlist re-checks it as the backstop).
 */
function parseReadOnlyCompanies(
  raw: unknown,
  allowlist: string[] | null,
): { ok: true; readOnly: string[] | null } | { ok: false } {
  if (raw === undefined || raw === null) return { ok: true, readOnly: null }
  if (!Array.isArray(raw) || allowlist === null) return { ok: false }
  const ids = Array.from(new Set(raw.filter(isUuid)))
  if (ids.length === 0 || ids.length !== raw.length) return { ok: false }
  const allowed = new Set(allowlist.map((id) => id.toLowerCase()))
  return ids.every((id) => allowed.has(id.toLowerCase())) ? { ok: true, readOnly: ids } : { ok: false }
}

async function handleRefreshTokenGrant(params: URLSearchParams, presented: PresentedClient) {
  const refreshToken = params.get('refresh_token')
  if (!refreshToken) {
    return NextResponse.json(
      { error: 'invalid_request', error_description: 'refresh_token is required' },
      { status: 400 }
    )
  }

  const supabase = createServiceClientNoCookies()
  const presentedHash = hashRefreshToken(refreshToken)

  // Lookup, rotation and reuse detection happen in ONE SECURITY DEFINER RPC
  // (no TOCTOU between them). The successor pair is derived from the
  // presented token, so presenting the same token again yields the same pair:
  // the RPC answers the immediate predecessor of the current token with that
  // pair again ('replayed'), however late, because its successor has not been
  // used yet. A retry after a lost response, two concurrent refreshes and a
  // client that failed to persist the rotated token all end up holding a
  // working pair. Only a token presented after its successor was used (two or
  // more generations old) is reuse, and revokes the grant (RFC 9700 4.14.2).
  // Before crm#1043 a 120 s clock decided instead, and a late retry revoked a
  // legitimate connection without a trace.
  const successor = deriveRotatedCredentials(refreshToken)

  const rotation = {
    p_presented_hash: presentedHash,
    p_new_refresh_hash: successor.refresh.hash,
    p_new_key_hash: successor.key.hash,
    p_new_key_prefix: successor.key.prefix,
    p_grace_seconds: ACCESS_KEY_GRACE_SECONDS,
  }
  // A grant whose client holds a secret rotates only for a request that
  // authenticates as that client (RFC 6749 section 6), checked by the
  // database in the rotation's own transaction. A request without
  // credentials, as every public client sends, makes the same call as before.
  const { data, error } = presented.kind === 'secret'
    ? await supabase.rpc('rotate_mcp_refresh_token_for_client', {
        ...rotation,
        p_client_id: presented.clientId,
        p_client_secret_hash: presented.secretHash,
      })
    : await supabase.rpc('rotate_mcp_refresh_token', rotation)

  if (error) {
    console.error('[mcp-oauth/token] refresh rotation failed', { code: error.code, message: error.message })
    // The grant stands, and a repeat gets the same pair ('replayed' below).
    return unreadRfc6749Response('The refresh token', error, 'Keep it and try again in a moment.')
  }

  const result = (Array.isArray(data) ? data[0] : data) as
    | { outcome: string; scopes: string[] | null; api_key_id?: string | null }
    | undefined
  const outcome = result?.outcome
  const apiKeyId = result?.api_key_id ?? null

  if (outcome === 'reuse_revoked') {
    // A connection just died: the user has to reconnect. Logged with the key
    // id only, never a token, so support can find the grant and see why.
    log.warn('refresh token reuse: grant revoked', { apiKeyId, outcome })
  } else if (outcome === 'replayed') {
    log.info('refresh token replayed: same successor returned', { apiKeyId, outcome })
  } else if (outcome === 'paused') {
    log.info('refresh refused: agent paused', { apiKeyId, outcome })
  } else if (outcome === 'client_auth_required') {
    // Nothing was written: the grant's client holds a secret and the
    // request did not authenticate as it.
    log.info('refresh refused: client authentication failed', { apiKeyId, outcome, credentials: presented.kind })
    return clientAuthenticationError(presented)
  }

  // 'rotated' and 'replayed' both succeed with the successor pair. Everything
  // else is invalid_grant; for 'reuse_revoked' the RPC already revoked it.
  // 'paused' wrote nothing: the same refresh token rotates once the agent is
  // resumed.
  if (outcome !== 'rotated' && outcome !== 'replayed') {
    return NextResponse.json(
      {
        error: 'invalid_grant',
        error_description:
          outcome === 'paused'
            ? AGENT_PAUSED_DESCRIPTION
            : outcome === 'revoked' || outcome === 'reuse_revoked'
              ? 'Refresh token revoked'
              : 'Invalid or expired refresh token',
      },
      { status: 400 }
    )
  }

  // Carry the granular scopes the key was minted with (read-only OAuth defaults
  // for legacy keys with null scopes) so clients don't re-authorize on refresh.
  const persistedScopes = validateScopes(result?.scopes ?? null) ?? DEFAULT_OAUTH_SCOPES

  return NextResponse.json({
    access_token: successor.key.key,
    token_type: 'Bearer',
    expires_in: ACCESS_TOKEN_TTL_SECONDS,
    refresh_token: successor.refresh.token,
    scope: persistedScopes.join(' '),
  })
}
