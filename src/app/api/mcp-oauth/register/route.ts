import { NextResponse } from 'next/server'
import crypto from 'crypto'
import { registrableRedirectUris, resolveRedirectUri, type RedirectUriResolution } from '@/lib/auth/oauth-allowlist'
import { createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { temporarilyUnavailable } from '@/lib/auth/credential-unread'
import { checkRateLimit } from '@/lib/auth/rate-limit-http'
import { truncateIp } from '@/lib/api/v1/with-api-v1'
import { createLogger } from '@/lib/logger'

/**
 * RFC 7591: Dynamic Client Registration.
 *
 * Claude Desktop and self-hosted MCP clients register themselves before
 * starting the auth flow. The redirect URIs they declare are validated
 * against built-in patterns (Claude/localhost), the partner rows in
 * oauth_partner_clients, and the user-managed oauth_client_registrations
 * table (self-hosted custom apps).
 *
 * Security model:
 *  - Anonymous by design (RFC 7591 §3 allows it); the endpoint does NOT
 *    write to oauth_client_registrations: members with a writer role
 *    insert via /api/settings/oauth-clients. This endpoint just echoes
 *    a client_id back to callers whose redirect_uris are already on the
 *    allowlist.
 *  - With no user session there is nobody to bind a DB registration to, so
 *    any active registration passes here. That is harmless: a code is only
 *    ever minted at /authorize, which accepts a registered URI solely for
 *    the registering user and their colleagues (lib/auth/oauth-allowlist.ts).
 *  - Per-/24 sliding-window rate-limit prevents the endpoint being used
 *    as a high-rate oracle for enumerating registered URIs.
 *  - Error responses are uniform across "built-in", "DB-registered", and
 *    "disallowed" so an attacker cannot distinguish between them. An
 *    allowlist that could not be read answers 503 instead: it says nothing
 *    about the URI, and a client told 400 would give the connection up.
 */

const log = createLogger('mcp-oauth/register')

const REGISTER_RATE_LIMIT = {
  // 10 attempts per minute per /24: enough headroom for a developer
  // iterating on a custom MCP client, low enough to make enumeration
  // attacks impractical.
  maxRequests: 10,
  windowMs: 60 * 1000,
}

/** Redirect URIs one registration may declare. */
const MAX_REDIRECT_URIS = 20

export async function POST(request: Request) {
  // ── IP-based rate limit ─────────────────────────────────────
  const fwd = request.headers.get('x-forwarded-for')
  const rawIp = fwd ? fwd.split(',')[0]?.trim() : request.headers.get('x-real-ip') ?? undefined
  const ipIdentifier = truncateIp(rawIp || undefined) ?? 'unknown'
  const rl = await checkRateLimit({
    prefix: 'mcp-oauth:register',
    identifier: ipIdentifier,
    ...REGISTER_RATE_LIMIT,
  })
  if (!rl.ok) return rl.response!

  let body: Record<string, unknown>
  try {
    body = await request.json()
  } catch {
    // A body that cannot be read as JSON is the caller's error: answered as a 400.
    return NextResponse.json({ error: 'invalid_request' }, { status: 400 })
  }

  // Service-role client used for the allowlist lookup. Building it once
  // keeps the per-URI loop from re-instantiating the client and surfaces
  // the trust boundary at the callsite (SOC 2 CC6.1).
  let allowlistClient: ReturnType<typeof createServiceClientNoCookies> | undefined
  try {
    allowlistClient = createServiceClientNoCookies()
  } catch {
    // Env vars missing: built-in patterns still resolve, DB-backed
    // registrations will all return false (fail closed).
    allowlistClient = undefined
  }

  const requestedUris: unknown[] = Array.isArray(body.redirect_uris) ? body.redirect_uris : []
  // Each URI that is not built in costs a database read below, and a
  // partner's callbacks are public (a prefix row matches endless distinct
  // URIs), so one anonymous request may not hold more than a client needs:
  // Cursor, the most so far, registers three.
  if (requestedUris.length > MAX_REDIRECT_URIS) {
    return NextResponse.json(
      { error: 'invalid_redirect_uri', error_description: `At most ${MAX_REDIRECT_URIS} redirect URIs` },
      { status: 400 }
    )
  }
  const redirectUris = registrableRedirectUris(requestedUris)
  for (const uri of redirectUris) {
    const resolution: RedirectUriResolution =
      typeof uri === 'string' ? await resolveRedirectUri(uri, allowlistClient) : { allowed: false }
    if (!resolution.allowed) {
      if (resolution.unavailable) {
        return temporarilyUnavailable('The redirect URIs could not be checked just now. Try again in a moment.')
      }
      // The origin only: a path can carry a per-user id. Without this line a
      // client whose callbacks changed fails here with nothing in the log.
      log.warn('redirect_uri refused', {
        origin: refusedOrigin(uri),
        requested: requestedUris.length,
      })
      // Single error shape regardless of whether the URI is malformed,
      // unknown, or revoked: prevents the endpoint being used as an
      // enumeration oracle for the user-managed allowlist (CC6.6).
      return NextResponse.json(
        { error: 'invalid_redirect_uri', error_description: 'Redirect URI not allowed' },
        { status: 400 }
      )
    }
  }

  const clientId = crypto.randomUUID()

  return NextResponse.json({
    client_id: clientId,
    client_name: (body.client_name as string) || 'MCP Client',
    redirect_uris: redirectUris,
    // The grants the token endpoint honours for this client, as the
    // discovery document advertises them (grant_types_supported). The code
    // exchange always returns a refresh token; a client that reads its
    // registered metadata (RFC 7591 section 3.2.1) and saw only
    // authorization_code would never use it, and would drop the connection
    // once expires_in runs out.
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
  }, { status: 201 })
}

function refusedOrigin(uri: unknown): string {
  if (typeof uri !== 'string') return typeof uri
  try {
    return new URL(uri).origin
  } catch {
    // Not a URL: the log line only needs to say so, the request is refused anyway.
    return 'unparseable'
  }
}
