import crypto from 'crypto'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createServiceRoleClient } from '@/lib/supabase/service-client'
import { createLogger } from '@/lib/logger'
// Not lib/company/context: that module is server-only, and this file is
// reachable from bundles where that is a build error.
import { getActiveCompanyId, liveCompanyIdsOfUser } from '@/lib/company/active-company'
import { isLastingFault } from '@/lib/errors/db-error'
import { getErrorEntry, type StructuredErrorRemediation } from '@/lib/errors/structured-errors'
import { toError } from '@/lib/errors/to-error'
import type { KnownMembership } from '@/lib/company/company-access'
import { parseLimitLevels, type ConnectionLimits, type LimitLevels } from '@/lib/permissions/connection-limits'
import { partnerClientNames, partnerSlugOf } from './oauth-partner-clients'

const KEY_PREFIX = 'gnubok_sk_'
const REFRESH_TOKEN_PREFIX = 'gnubok_rt_'

// ── API Key Scopes ──────────────────────────────────────────
// The catalogue lives in scope-catalog.ts (no server imports, safe for client
// bundles) and is re-exported here so existing imports keep working.
export {
  API_KEY_SCOPES,
  ALL_SCOPES,
  DEFAULT_SCOPES,
  DEFAULT_OAUTH_SCOPES,
  STAGING_SCOPES,
  findStageApproveConflict,
  SCOPE_GROUPS,
  scopeKind,
  TOOL_SCOPE_MAP,
  TOOL_COUNT_BY_SCOPE,
  UNSCOPED_TOOLS,
  argumentScopeFor,
} from './scope-catalog'
export type { ApiKeyScope } from './scope-catalog'
import { API_KEY_SCOPES, DEFAULT_SCOPES, scopeSatisfied, type ApiKeyScope } from './scope-catalog'

export function validateScopes(scopes: unknown): ApiKeyScope[] | null {
  if (scopes === null || scopes === undefined) return null
  if (!Array.isArray(scopes)) return null
  const valid = scopes.filter((s): s is ApiKeyScope => s in API_KEY_SCOPES)
  return valid.length > 0 ? valid : null
}

/**
 * Create a Supabase service client that doesn't require cookies.
 * Used for API key validation (MCP, webhooks) where there's no browser session.
 */
export function createServiceClientNoCookies() {
  return createServiceRoleClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!
  )
}

/**
 * Name of every api_keys row minted by the MCP OAuth token route
 * (app/api/mcp-oauth/token). It is the only marker those rows carry (there
 * is no source column), so the Hem checklist's "Anslut till Claude" step
 * matches on it to know a client completed its first sign-in. Renaming it
 * would untick the step for every existing connection. The manual create
 * route (app/api/settings/api-keys) rejects this name so a hand-minted key
 * cannot fake the connection.
 */
export const OAUTH_MCP_KEY_NAME = 'MCP-klient (OAuth)'

export function generateApiKey(mode: ApiKeyMode = 'live'): { key: string; hash: string; prefix: string } {
  const random = crypto.randomBytes(32).toString('base64url')
  // Test keys carry an explicit `test_` infix so integrators can tell at a
  // glance which environment a key targets (matches the llms.txt contract:
  // `gnubok_sk_test_<random>`). The infix is purely cosmetic: the authoritative
  // mode is the `mode` column on api_keys, read back by hash in validateApiKey,
  // so nothing trusts the key string. Both variants keep the `gnubok_sk_`
  // prefix so the `startsWith(KEY_PREFIX)` check in validateApiKey still holds.
  const key = mode === 'test' ? `${KEY_PREFIX}test_${random}` : `${KEY_PREFIX}${random}`
  const hash = hashApiKey(key)
  // First 18 chars: 'gnubok_sk_test_xyz' for test keys, 'gnubok_sk_xxxxxxxx'
  // for live: the stored prefix is what the settings UI shows, so the test_
  // infix is visible in the key list without exposing the secret.
  const prefix = key.slice(0, KEY_PREFIX.length + 8)
  return { key, hash, prefix }
}

/**
 * SHA-256, deliberately, and NOT a slow KDF like bcrypt/argon2.
 *
 * CodeQL flags this as js/insufficient-password-hash. That rule exists for
 * user-chosen passwords, which are low-entropy and brute-forceable, so the
 * defence is to make each guess expensive. This input is not a password: keys
 * come from generateApiKey as 32 CSPRNG bytes (`gnubok_sk_<base64url>`), and no
 * work factor moves the needle on a 256-bit random secret.
 *
 * A slow KDF would also be actively worse here: this runs on the hot path of
 * every MCP request, where the hash is the primary-key lookup used to find the
 * row, so per-request cost is real latency for zero security gain.
 *
 * Do NOT "fix" this by changing the algorithm. The hash IS the stored
 * credential, so a different function invalidates every live `gnubok_sk_` key,
 * breaking existing MCP connections with no migration path.
 */
export function hashApiKey(key: string): string {
  return crypto.createHash('sha256').update(key).digest('hex')
}

export function generateRefreshToken(): { token: string; hash: string } {
  const random = crypto.randomBytes(32).toString('base64url')
  const token = `${REFRESH_TOKEN_PREFIX}${random}`
  const hash = crypto.createHash('sha256').update(token).digest('hex')
  return { token, hash }
}

export function hashRefreshToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex')
}

export function isRefreshToken(token: string): boolean {
  return token.startsWith(REFRESH_TOKEN_PREFIX)
}

/**
 * The access key and refresh token a refresh token rotates into (crm#1043).
 *
 * Derived from the presented token instead of drawn at random, so the same
 * refresh token always rotates into the same pair: a client that retries a
 * refresh (a lost response, two concurrent refreshes, a successor it failed
 * to persist) gets back exactly what the first answer handed out, and
 * whichever of the identical answers it keeps works. Whether a replay is
 * answered at all is decided by rotate_mcp_refresh_token; this only makes the
 * answer stable.
 *
 * HMAC-SHA256 under a purpose-scoped derivation of the server-only
 * service-role secret (the oauth-flow-crypto pattern): the successor of a
 * stolen refresh token cannot be computed without that secret, and whoever
 * holds the secret already controls the database. Nothing reversible is
 * stored: the row keeps only the SHA-256 of each token, as before.
 */
export function deriveRotatedCredentials(presentedRefreshToken: string): {
  refresh: { token: string; hash: string }
  key: { key: string; hash: string; prefix: string }
} {
  const secret = process.env.SUPABASE_SERVICE_ROLE_KEY
  if (!secret) throw new Error('SUPABASE_SERVICE_ROLE_KEY is required')
  const hmacKey = crypto
    .createHash('sha256')
    .update('mcp-oauth-refresh-successor:v1:' + secret)
    .digest()
  const derive = (label: string) =>
    crypto.createHmac('sha256', hmacKey).update(`${label}:${presentedRefreshToken}`).digest('base64url')
  const refreshToken = `${REFRESH_TOKEN_PREFIX}${derive('refresh')}`
  const key = `${KEY_PREFIX}${derive('access')}`
  return {
    refresh: { token: refreshToken, hash: hashRefreshToken(refreshToken) },
    // Same prefix length generateApiKey stores for the settings UI.
    key: { key, hash: hashApiKey(key), prefix: key.slice(0, KEY_PREFIX.length + 8) },
  }
}

export function extractBearerToken(request: Request): string | null {
  const authHeader = request.headers.get('authorization')
  if (!authHeader?.startsWith('Bearer ')) return null
  return authHeader.slice(7)
}

/**
 * Revoke one live API key: sets revoked_at, which every door checks on each
 * call (validate_and_increment_api_key) and which fires the api_keys update
 * triggers (the audit row, and the revocation of an agent identity left
 * without a live key). An OAuth key's row also holds its refresh tokens, so
 * its grant ends with it. With `companyId` the write is narrowed to that
 * company. `revoked` is false when no row changed: the key is unknown or
 * already revoked, or the client's row policies refused the write.
 */
export async function revokeApiKey(
  supabase: SupabaseClient,
  id: string,
  companyId?: string,
): Promise<{ revoked: boolean; error: unknown }> {
  let update = supabase
    .from('api_keys')
    .update({ revoked_at: new Date().toISOString() })
    .eq('id', id)
  if (companyId !== undefined) update = update.eq('company_id', companyId)
  const { data, error } = await update.is('revoked_at', null).select('id').maybeSingle()
  return { revoked: !error && data !== null, error }
}

/**
 * Validate an API key and enforce rate limiting.
 * Uses the DB RPC for atomic check + increment.
 * Returns the user_id, company_id, api_key_id, name, and effective scopes on
 * success, or an error with HTTP status.
 * null scopes in DB → DEFAULT_SCOPES (read-only).
 *
 * api_key_id and api_key_name are returned so callers (e.g. the MCP server)
 * can record actor attribution on pending_operations and audit_log.
 * They may be undefined when the deployed DB hasn't yet run the migration
 * that adds them to the RPC return shape.
 */
/**
 * Operating mode of the API key. 'live' keys see real company data; 'test' keys
 * are bound to deterministic sandbox companies. Keys created before the Phase 1
 * migration default to 'live' for backwards compatibility.
 */
export type ApiKeyMode = 'live' | 'test'

/**
 * Seconds a rate-limited caller waits when the database does not say.
 *
 * `validate_and_increment_api_key` enforces a FIXED one-minute tumbling
 * window per key row (`rate_limit_window_start`), and the limited branch
 * deliberately does not slide the window, so the current window can never
 * have more than 60 seconds left to run. 60 is therefore an exact upper
 * bound rather than a guess, which is what `Retry-After` requires.
 *
 * Since migration 20261119081500 the limited row carries the real wait
 * (`retry_after_seconds`, the seconds left in the window, 1..60), which
 * validateApiKey answers in `rateLimit`. This constant is the answer only on
 * a database that has not run that migration.
 */
export const RATE_LIMIT_RETRY_AFTER_SECONDS = 60

/**
 * What a key over its per-minute limit is told, and whose key it is: the
 * seconds until its window resets, its limit, and the ids a door needs to
 * log and count the refusal per key.
 */
export interface ApiKeyRateLimit {
  /** Whole seconds until the key's window resets: 1..60. */
  retryAfterSeconds: number
  /** The key's requests per minute; null on a database without the migration. */
  limitPerMinute: number | null
  apiKeyId: string | null
  userId: string | null
  companyId: string | null
}

/**
 * The service account a key belongs to (migration 20261016120000), as the
 * validation read it: its id and its name, which is the actor label of every
 * write the key makes. The key's userId is the account's sponsor.
 */
export interface ApiKeyServiceAccount {
  id: string
  name: string
}

/**
 * A live key that is refused all the same, answered 403 by every door: the
 * key's agent identity is paused by its sponsor (AGENT_PAUSED, migration
 * 20261029100000), or a service account whose sponsor is no longer an owner
 * or admin of its company, or whose company is archived
 * (SERVICE_ACCOUNT_SUSPENDED).
 */
type LiveKeyRefusalCode = 'AGENT_PAUSED' | 'SERVICE_ACCOUNT_SUSPENDED'

/**
 * The refusals with a code of their own: the two above, and those of a key
 * nothing is known of because a read behind it failed (keyUnread):
 * TRANSIENT_ERROR (503), or INTERNAL_ERROR (500) for a fault that stays.
 * Every other refusal is the bare 401 or 429.
 */
export type ApiKeyRefusalCode = LiveKeyRefusalCode | 'TRANSIENT_ERROR' | 'INTERNAL_ERROR'

/**
 * The sentences a door answers a coded refusal with when the registry entry's
 * own do not fit the key's case: a suspended service account whose company is
 * archived (the entry speaks of the sponsor's role), or a key that could not
 * be checked. Spread as is into errorResponseFromCode or
 * v1ErrorResponseFromCode; the code and its status stay.
 */
export interface ApiKeyRefusalAnswer {
  messageSv: string
  messageEn: string
  remediation: StructuredErrorRemediation
}

/** What a connector is called in the records, by the provider that minted its key (api_keys.client). */
const CONNECTOR_LABELS: Readonly<Record<string, string>> = {
  claude: 'Claude (Anthropic)',
  chatgpt: 'ChatGPT (OpenAI)',
  grok: 'Grok (xAI)',
  copilot: 'Copilot Studio (Microsoft)',
  cursor: 'Cursor',
  squidler: 'Squidler',
  celemine: 'Celemine',
  flytt_extension: 'Flytta till Accounted',
  native_app: 'App',
}

/** The facts of a validated key that decide who it is. */
export interface CredentialFacts {
  userId?: string
  apiKeyName?: string
  serviceAccount: ApiKeyServiceAccount | null
  client?: string | null
  clientName?: string | null
  unattendedCommitLimit?: number | null
  connectionLimits?: ConnectionLimits | null
}

/**
 * WHO a validated key acts as, the same way in every record it writes,
 * whichever door it came through: a service account's key as
 * `service_account` with the account's name (its rows carry the sponsor as
 * user_id, the person it acts for), a key minted by the OAuth sign-in as
 * `mcp_oauth` with its client's name, any other key as `api_key` with its own
 * name. An OAuth key is told by its client or, older than that column, by the
 * reserved name, which it then keeps as its label ("AI-anslutning" in
 * lib/attribution).
 *
 * The key's unattended ceiling rides along when it has one: the engine and the
 * attest service read it off the actor of the request's scope
 * (lib/bookkeeping/unattended-ceiling.ts). So does the key's user, the person
 * it acts for: the audit log names them for the request's writes
 * (lib/supabase/actor-header.ts).
 */
export function credentialActor(key: CredentialFacts): {
  type: 'service_account' | 'mcp_oauth' | 'api_key'
  label: string
  userId?: string
  unattendedCommitLimit?: number
  connectionLimits?: ConnectionLimits
} {
  // What bounds the credential rides with it: its ceiling, and what the byrå
  // lets it do at each client (read where a staged operation is committed).
  const ceiling = {
    ...(typeof key.unattendedCommitLimit === 'number' ? { unattendedCommitLimit: key.unattendedCommitLimit } : {}),
    ...(key.connectionLimits ? { connectionLimits: key.connectionLimits } : {}),
  }
  const person = key.userId ? { userId: key.userId } : {}
  if (key.serviceAccount) return { type: 'service_account', label: key.serviceAccount.name, ...person, ...ceiling }
  if (key.client || key.apiKeyName === OAUTH_MCP_KEY_NAME) {
    const label = key.clientName ?? (key.client ? CONNECTOR_LABELS[key.client] : undefined) ?? OAUTH_MCP_KEY_NAME
    return { type: 'mcp_oauth', label, ...person, ...ceiling }
  }
  return { type: 'api_key', label: key.apiKeyName ?? 'Unnamed API key', ...person, ...ceiling }
}

/**
 * Whether a credential is an agent connection: a key the OAuth sign-in minted
 * (credentialActor's mcp_oauth), held by an AI agent the person connected,
 * a partner's agent or any other OAuth client; the sign-in cannot tell which.
 * The doors that refuse an agent what a key a person created may do ask this:
 * it never confirms a payee account or approves a payment to an account no
 * person confirmed (payment-orders.approve), and never creates a service
 * account or mints a key (lib/service-accounts). A missing actor (a session
 * route) is no agent connection.
 */
export function isAgentConnection(actor: { type: string } | null | undefined): boolean {
  return actor?.type === 'mcp_oauth'
}

/**
 * Whether a key's company allowlist lets the key into a company, as
 * `allowedCompanyIds` below is read: no list (a key without api_key_companies
 * rows) reaches every company its user is a live member of, a list only the
 * companies on it. Membership is the caller's own check: the allowlist can
 * only narrow reach. Ids compare without case, since a caller may spell a
 * UUID in upper case. A list that is present and empty reaches nothing, as
 * validateApiKey refuses such a key.
 */
export function allowlistReachesCompany(allowedCompanyIds: readonly string[] | null | undefined, companyId: string): boolean {
  if (allowedCompanyIds === null || allowedCompanyIds === undefined) return true
  const wanted = companyId.toLowerCase()
  return allowedCompanyIds.some((id) => id.toLowerCase() === wanted)
}

/**
 * Whether a validation counts against the key's per-minute limit
 * (api_keys.rate_limit_rpm). Every call counts unless the caller says
 * `count: false`, which the MCP server does for the protocol handshake and
 * the catalog only (isUncountedMcpMethod): the key is authenticated exactly
 * the same, and the call is neither counted nor refused by the limit.
 */
export interface ValidateApiKeyOptions {
  count?: boolean
  /**
   * Read the person's live membership in the same round trip as the key: in
   * the company with this id (a UUID), or with 'default' in the key's own.
   * The door that then checks the company passes `membership` on to
   * readLiveMembership instead of waiting for a read of its own.
   */
  membershipIn?: string
}

interface ApiKeyRefusal {
  error: string
  status: number
  code?: ApiKeyRefusalCode
  answer?: ApiKeyRefusalAnswer
  rateLimit?: ApiKeyRateLimit
}

export async function validateApiKey(
  key: string,
  options: ValidateApiKeyOptions = {},
): Promise<
  | {
      userId: string
      /**
       * The key's default company. null only while the key's user has no
       * company at all (minted from the OAuth popup before onboarding, issue
       * #1814): the first validation after a company exists binds the key.
       */
      companyId: string | null
      apiKeyId?: string
      apiKeyName?: string
      scopes: ApiKeyScope[]
      mode: ApiKeyMode
      /**
       * SEK ceiling on what this key may commit WITHOUT human approval, or
       * null for no limit. Null is the only representation of "no limit": a
       * stored 0 is forbidden by CHECK, because reading absence as 0 would
       * block every commit for the key.
       */
      unattendedCommitLimit: number | null
      /**
       * Per-key company allowlist (api_key_companies, migration
       * 20260928112721): null when the key has no rows, meaning every
       * non-archived company the user belongs to is reachable (and future
       * memberships follow); else the listed company ids, which every door
       * intersects with live membership on each call. The allowlist can only
       * narrow reach, never widen it. null also when the deployed DB has not
       * run the migration yet.
       */
      allowedCompanyIds: string[] | null
      /**
       * Companies in the allowlist where the key may only read
       * (api_key_companies.access = 'read', migration 20260928112724): every
       * scope that is not `:read` is refused there, whatever the key's
       * scopes say. null when there are none, which is always the case for
       * an unrestricted key and when the deployed DB has not run the
       * migration (no read-only rows can exist then). Always a subset of
       * `allowedCompanyIds`.
       */
      readOnlyCompanyIds: string[] | null
      /**
       * What the byrå lets the connection do at its clients
       * (connection_limits, migration 20261220194217), per company: a
       * permission it may never use there, or only propose with. Only
       * narrows. null when there are none. The write gates of MCP and v1 and
       * the commit of a staged operation read it.
       */
      connectionLimits?: ConnectionLimits | null
      /**
       * Companies where the byrå paused the connection. Already out of
       * `allowedCompanyIds`, so every door refuses them; kept apart only so a
       * door can say why. null when there are none.
       */
      pausedCompanyIds?: string[] | null
      /**
       * The service account the key belongs to, or null for a person's key
       * (and for every key while the deployed DB has not run 20261016120000).
       * A service-account key reaches exactly the account's company: the
       * database answers allowedCompanyIds with that one company.
       */
      serviceAccount: ApiKeyServiceAccount | null
      /**
       * The agent identity the key belongs to (agent_identities, migration
       * 20261029100000): one per OAuth connector and sponsor, one per manual
       * key, one per service account. Always set by validateApiKey; null on
       * a DB without the migration. Optional so a validated key built by
       * hand (tests, fixtures) need not invent one.
       */
      agentIdentityId?: string | null
      /**
       * The OAuth client that minted the key (api_keys.client): a built-in
       * provider such as 'claude', or 'registered:<id>'. null for manual and
       * service-account keys, OAuth keys older than the column, and a DB
       * without the migration. Optional for the same reason.
       */
      client?: string | null
      /**
       * The name a 'registered:<id>' client gave itself, with the suffix the
       * records carry. Null for every other key.
       */
      clientName?: string | null
      /**
       * The person's live membership in the company `membershipIn` named, for
       * readLiveMembership to read. Absent when it was not asked for, and on a
       * DB without api_key_caller: it then reads the membership itself.
       */
      membership?: KnownMembership
    }
  | ApiKeyRefusal
> {
  if (isRefreshToken(key)) {
    return {
      error: 'Refresh token cannot be used as access token; exchange it at /api/mcp-oauth/token',
      status: 401,
    }
  }

  if (!key.startsWith(KEY_PREFIX)) {
    return { error: 'Invalid API key format', status: 401 }
  }

  const hash = hashApiKey(key)
  const supabase = createServiceClientNoCookies()

  // A key nobody holds answers no row, never an error: an error is the
  // database's own and says nothing of the key. It is answered before anything
  // below speaks of the key, so in the same words for a key that is missing,
  // paused, over its limit or in use.
  const caller = await readCaller(supabase, hash, options)
  if ('failure' in caller) return keyUnread(caller.failure)
  const { row, limits } = caller
  if (!row) {
    return (await codedRefusal(supabase, hash)) ?? { error: 'Invalid API key', status: 401 }
  }

  if (row.rate_limited) {
    return {
      error: 'Rate limit exceeded',
      status: 429,
      rateLimit: {
        retryAfterSeconds: parseRetryAfterSeconds(row.retry_after_seconds),
        limitPerMinute: positiveInteger(row.rate_limit_per_minute),
        apiKeyId: nonEmptyString(row.api_key_id),
        userId: nonEmptyString(row.user_id),
        companyId: nonEmptyString(row.company_id),
      },
    }
  }

  // Fail closed on an allowlist the row carries but that parses to nothing:
  // checked before the late binding below so a refused key writes nothing.
  const allowedCompanyIds = parseAllowedCompanyIds(row.allowed_company_ids)
  if (allowedCompanyIds === 'invalid') {
    createLogger('auth/api-keys').error('refusing key with an unreadable company allowlist', {
      apiKeyId: row.api_key_id,
    })
    return { error: 'Invalid API key', status: 401 }
  }

  // Same fail-closed rule for the read-only subset: a value that is present
  // but unreadable, or that names a company outside the allowlist, refuses
  // the key rather than letting it write where the user chose read.
  const readOnlyCompanyIds = parseReadOnlyCompanyIds(row.read_only_company_ids, allowedCompanyIds)
  if (readOnlyCompanyIds === 'invalid') {
    createLogger('auth/api-keys').error('refusing key with an unreadable read-only company list', {
      apiKeyId: row.api_key_id,
    })
    return { error: 'Invalid API key', status: 401 }
  }

  // Same fail-closed rule for what the byrå limits: limits that are not
  // understood refuse the key rather than let it act without them.
  if (limits === 'invalid') {
    createLogger('auth/api-keys').error('refusing key whose connection limits are not understood', {
      apiKeyId: row.api_key_id,
    })
    return { error: 'Invalid API key', status: 401 }
  }

  const client = nonEmptyString(row.client)
  let companyId: string | null
  let reach: string[] | null
  try {
    companyId = row.company_id ?? (await bindUnboundKey(supabase, row.user_id, row.api_key_id))
    // A paused client leaves the key's reach here, the one place every door
    // takes it from. The default company stays as it is even when it is paused:
    // a call that names no company is then refused, never answered for another.
    reach =
      limits.paused.length > 0
        ? await reachWithout(supabase, row.user_id, allowedCompanyIds, limits.paused)
        : allowedCompanyIds
  } catch (err) {
    return keyUnread(err)
  }

  return {
    userId: row.user_id,
    companyId,
    apiKeyId: row.api_key_id,
    apiKeyName: row.api_key_name,
    scopes: validateScopes(row.scopes) ?? DEFAULT_SCOPES,
    // `mode` may be undefined when the deployed DB hasn't yet run the Phase 1
    // migration that adds it to the RPC return. Default to 'live' so existing
    // keys behave unchanged.
    mode: (row.mode === 'test' ? 'test' : 'live') as ApiKeyMode,
    // PostgREST returns numeric as a STRING, so parse explicitly rather than
    // relying on `>` coercion at the comparison site. Anything unparseable,
    // absent (a DB that has not run the migration), or non-positive becomes
    // null, i.e. no limit: this control must fail OPEN. Blocking a company's
    // month-end because a defence-in-depth read blipped would be far worse
    // than not enforcing.
    unattendedCommitLimit: parseUnattendedCommitLimit(row.unattended_commit_limit),
    allowedCompanyIds: reach,
    // Stays a subset of the reach above.
    readOnlyCompanyIds: limits.paused.length > 0 ? (readOnlyCompanyIds?.filter((id) => !limits.paused.includes(id.toLowerCase())) ?? null) : readOnlyCompanyIds,
    connectionLimits: limits.byCompany.size > 0 ? limits.byCompany : null,
    pausedCompanyIds: limits.paused.length > 0 ? limits.paused : null,
    serviceAccount: parseServiceAccount(row.service_account_id, row.service_account_name),
    agentIdentityId: nonEmptyString(row.agent_identity_id),
    client,
    clientName: await registeredClientName(supabase, client, caller.registeredName),
    membership: caller.membership,
  }
}

/**
 * What a key is answered when a read behind it failed: the database was down,
 * restarting or too slow, or a gateway answered in its place. Nobody gets in,
 * and nothing is said about the key. Until 2026-12 the answer was the 401 of
 * a key that does not exist, and a client that believed it threw away a key
 * that works.
 */
export const KEY_UNREAD_ANSWER: ApiKeyRefusalAnswer = {
  messageSv:
    'API-nyckeln kunde inte kontrolleras just nu, så inget kördes. Det säger inget om nyckeln: behåll den och försök igen om en stund.',
  messageEn:
    'The API key could not be checked just now, so nothing was run. This says nothing about the key: keep it, and try again in a moment.',
  // Read when it is answered: the proxy loads this module, and the first look
  // into the error registry unpacks it.
  get remediation() {
    return {
      description: `Wait ${getErrorEntry('TRANSIENT_ERROR')?.retryAfterSeconds} seconds, then send the same request again. Do not replace the key or sign in again: the key was not refused.`,
    }
  },
}

/** The refusal of a key that could not be read. The cause is for the log only. */
function keyUnread(cause: unknown): ApiKeyRefusal {
  createLogger('auth/api-keys').error('key not checked: a read behind it failed', toError(cause))
  const error = 'The key could not be read'
  if (isLastingFault(cause)) return { error, status: 500, code: 'INTERNAL_ERROR' }
  return { error, status: 503, code: 'TRANSIENT_ERROR', answer: KEY_UNREAD_ANSWER }
}

/**
 * A database older than the function asked for: PostgREST answers PGRST202,
 * Postgres 42883 when its schema cache is ahead of the database.
 */
function noSuchFunction(error: { code?: string } | null): boolean {
  return error?.code === 'PGRST202' || error?.code === '42883'
}

interface KeyLimits {
  byCompany: Map<string, LimitLevels>
  /** Company ids, lower case. */
  paused: string[]
}

/** A row of validate_and_increment_api_key. A column the database does not have yet is undefined. */
interface KeyRow {
  user_id: string
  company_id: string | null
  api_key_id: string
  api_key_name: string
  rate_limited: boolean
  [column: string]: unknown
}

/** What the database says of a key, before validateApiKey judges any of it. */
interface KeyCaller {
  /** Null for a key with no live row. */
  row: KeyRow | null
  limits: KeyLimits | 'invalid'
  /** The name of a 'registered:<id>' client. Undefined: not read. */
  registeredName?: unknown
  membership?: KnownMembership
}

/**
 * The key and everything a call asks of it, in one round trip
 * (api_key_caller, migration 20270102100837). Not asked again when it fails:
 * the call could be counted twice.
 */
async function readCaller(
  supabase: SupabaseClient,
  hash: string,
  { count, membershipIn }: ValidateApiKeyOptions,
): Promise<KeyCaller | { failure: unknown }> {
  const { data, error } = await supabase.rpc('api_key_caller', {
    p_key_hash: hash,
    p_count: count !== false,
    p_membership: membershipIn !== undefined,
    p_company_id: membershipIn === 'default' ? null : (membershipIn ?? null),
  })
  if (noSuchFunction(error)) return readCallerInParts(supabase, hash, count !== false)
  if (error) return { failure: error }
  return {
    row: data?.key ?? null,
    limits: parseKeyLimits(data?.limits),
    registeredName: data?.client_name ?? null,
    membership: data?.membership,
  }
}

/** readCaller on a database older than api_key_caller: the key and its limits asked side by side, the rest by who needs it. */
async function readCallerInParts(supabase: SupabaseClient, hash: string, count: boolean): Promise<KeyCaller | { failure: unknown }> {
  // Beside the validation, not after it: the limits add no round trip to a call.
  const limitsRead = readConnectionLimits(supabase, hash)
  let { data, error } = await supabase.rpc(
    'validate_and_increment_api_key',
    count ? { p_key_hash: hash } : { p_key_hash: hash, p_count: false },
  )
  // A database that has not run 20261201214500 has no p_count, and PostgREST
  // answers PGRST202 (42883 when its schema cache is ahead of the database).
  // Asked again without it, the call is counted, as every call was before.
  if (!count && noSuchFunction(error)) {
    ;({ data, error } = await supabase.rpc('validate_and_increment_api_key', { p_key_hash: hash }))
  }
  if (error) return { failure: error }
  const limits = await limitsRead
  return limits instanceof Error ? { failure: limits } : { row: data?.[0] ?? null, limits }
}

/** The rows of connection_limits_for_key. Anything that cannot be understood makes them 'invalid': the key is refused. */
function parseKeyLimits(rows: unknown): KeyLimits | 'invalid' {
  if (!Array.isArray(rows)) return 'invalid'
  const limits: KeyLimits = { byCompany: new Map(), paused: [] }
  for (const row of rows as Array<{ company_id?: unknown; paused?: unknown; levels?: unknown }>) {
    const company = nonEmptyString(row.company_id)?.toLowerCase()
    const levels = parseLimitLevels(row.levels)
    if (!company || levels === null || typeof row.paused !== 'boolean') return 'invalid'
    if (row.paused) limits.paused.push(company)
    else if (Object.keys(levels).length > 0) limits.byCompany.set(company, levels)
  }
  return limits
}

/**
 * What the byrå limits for this key (connection_limits_for_key). A failed read
 * is asked once more; a second failure is the error itself. A database that
 * has not run 20261220194217 holds no limits. Never rejects: it runs beside
 * the validation.
 */
async function readConnectionLimits(supabase: SupabaseClient, hash: string): Promise<KeyLimits | 'invalid' | Error> {
  let failure: unknown
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const { data, error } = await supabase.rpc('connection_limits_for_key', { p_key_hash: hash })
      if (noSuchFunction(error)) return parseKeyLimits([])
      if (!error) return parseKeyLimits(data ?? [])
      failure = error
    } catch (err) {
      failure = err
    }
  }
  return toError(failure)
}

/**
 * The key's reach without the paused companies. A key without a list reaches
 * every company its person is a live member of, so the list is written out.
 * What is left may be empty: the key then reaches nothing.
 */
async function reachWithout(supabase: SupabaseClient, userId: string, allowed: string[] | null, paused: readonly string[]): Promise<string[]> {
  const out = new Set(paused)
  const reach = allowed ?? (await liveCompanyIdsOfUser(supabase, userId))
  return reach.filter((id) => !out.has(id.toLowerCase()))
}

/**
 * The client's name in the records: a 'partner:<slug>' client by its
 * partner's name (verified, so no suffix), a 'registered:<id>' client by the
 * name it gave itself (`registered`, when it was read with the key). A failed
 * read keeps the reserved name.
 */
async function registeredClientName(supabase: SupabaseClient, client: string | null, registered?: unknown): Promise<string | null> {
  const slug = partnerSlugOf(client)
  if (slug) return (await partnerClientNames(supabase, [slug])).get(slug) ?? null
  const id = client?.match(/^registered:([0-9a-f-]{36})$/i)?.[1]
  if (!id) return null
  if (registered === undefined) {
    const { data } = await supabase.from('oauth_client_registrations').select('client_name').eq('id', id).maybeSingle()
    registered = (data as { client_name?: unknown } | null)?.client_name
  }
  const name = nonEmptyString(registered)
  return name ? `${name} (registered client)` : null
}

const CODED_REFUSALS: Record<LiveKeyRefusalCode, string> = {
  AGENT_PAUSED: 'Agent paused: the person responsible for it can resume it under Settings in Accounted',
  SERVICE_ACCOUNT_SUSPENDED: 'Service account suspended: its sponsor is no longer an owner or admin of the company',
}

/** SERVICE_ACCOUNT_SUSPENDED's reason when the key's company is archived (keyCompanyArchived). */
const COMPANY_ARCHIVED_REFUSAL = 'Service account suspended: its company is archived'

/**
 * SERVICE_ACCOUNT_SUSPENDED for a key whose company is archived. The registry
 * entry's own sentences give the other reason, a sponsor who is no longer an
 * owner or admin, which an owner can undo; restoring a role does nothing while
 * the company is archived. Same code and 403, these sentences.
 */
export const COMPANY_ARCHIVED_ANSWER: ApiKeyRefusalAnswer = {
  messageSv:
    'Tjänstekontot är vilande: företaget är arkiverat i Accounted. Kontots nycklar fungerar inte så länge företaget är arkiverat.',
  messageEn:
    "The service account is suspended: its company is archived in Accounted. The account's keys do not work while the company is archived.",
  remediation: {
    description:
      "Stop calling with this key. Restoring the sponsor's role does not help: every key of the account is refused while the company is archived.",
  },
}

/**
 * Why the validation answered no row, when the reason has a code of its own:
 * the key's agent is paused, or its service account is suspended. The key is
 * otherwise live, so the caller gets a structured 403 instead of the 401 an
 * unknown key gets (a person can fix it, the integrator cannot). One extra
 * read, on the refusal path only, and one more for a suspended account, to
 * say which reason holds. Null, the generic 401, when there is no such reason
 * and on a DB without api_key_refusal; a failed read leaves the key unread,
 * since it may be the paused key of an agent that is resumed tomorrow.
 */
async function codedRefusal(supabase: SupabaseClient, hash: string): Promise<ApiKeyRefusal | null> {
  try {
    const { data, error } = await supabase.rpc('api_key_refusal', { p_key_hash: hash })
    if (error && !noSuchFunction(error)) return keyUnread(error)
    if (data !== 'AGENT_PAUSED' && data !== 'SERVICE_ACCOUNT_SUSPENDED') return null
    const code: LiveKeyRefusalCode = data
    if (code === 'SERVICE_ACCOUNT_SUSPENDED' && (await keyCompanyArchived(supabase, hash))) {
      return { error: COMPANY_ARCHIVED_REFUSAL, status: 403, code, answer: COMPANY_ARCHIVED_ANSWER }
    }
    return { error: CODED_REFUSALS[code], status: 403, code }
  } catch (err) {
    return keyUnread(err)
  }
}

/**
 * Whether the company of the live service-account key with this hash is
 * archived. service_account_is_active (migration 20261016120000) suspends an
 * account's keys for one of two reasons: its company is archived, or its
 * sponsor is no longer an owner or admin there (revoking an account revokes
 * its keys, so a live key is never refused for that). This names which, for
 * the refusal's sentence only: the database already decided the refusal. The
 * key's company is its account's for life (api_keys_guard_service_account).
 * False on any failure, logged, which keeps the sponsor's sentence.
 */
async function keyCompanyArchived(supabase: SupabaseClient, hash: string): Promise<boolean> {
  try {
    const { data: key, error } = await supabase
      .from('api_keys')
      .select('company_id')
      .or(`key_hash.eq.${hash},previous_key_hash.eq.${hash}`)
      .is('revoked_at', null)
      .not('service_account_id', 'is', null)
      .limit(1)
      .maybeSingle()
    if (error) throw error
    const companyId = (key as { company_id?: unknown } | null)?.company_id
    if (typeof companyId !== 'string') return false
    const { data: company, error: companyError } = await supabase
      .from('companies')
      .select('archived_at')
      .eq('id', companyId)
      .maybeSingle()
    if (companyError) throw companyError
    return Boolean((company as { archived_at?: unknown } | null)?.archived_at)
  } catch (err) {
    // The 403 stands either way; only its reason falls back to the sponsor's.
    createLogger('auth/api-keys').warn('suspended key: whether its company is archived was not read', toError(err))
    return false
  }
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

function positiveInteger(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : null
}

/** The limited row's wait, held to 1..60; the upper bound when the row has none (a DB without 20261119081500). */
function parseRetryAfterSeconds(value: unknown): number {
  const seconds = positiveInteger(value)
  return seconds === null ? RATE_LIMIT_RETRY_AFTER_SECONDS : Math.min(seconds, RATE_LIMIT_RETRY_AFTER_SECONDS)
}

/** The key's service account, or null for a person's key (or a DB without the columns). */
function parseServiceAccount(id: unknown, name: unknown): ApiKeyServiceAccount | null {
  if (typeof id !== 'string' || id.length === 0) return null
  return { id, name: typeof name === 'string' && name.length > 0 ? name : 'Service account' }
}

/**
 * The key's company allowlist, null for an unrestricted key, or 'invalid'.
 *
 * The RPC returns NULL for a key without allowlist rows and never an empty
 * array (array_agg over zero rows is NULL), so only an absent value (a DB
 * that has not run the migration) or null reads as "no allowlist": the
 * allowlist narrows a key that is already bounded by live membership, so its
 * absence is today's behaviour. A value that IS present but yields no
 * company id (not an array, an empty array, no non-empty strings) is
 * 'invalid' and the key is refused: reading it as null would turn a
 * restricted key into one that reaches every company.
 */
function parseAllowedCompanyIds(value: unknown): string[] | null | 'invalid' {
  if (value === undefined || value === null) return null
  if (!Array.isArray(value)) return 'invalid'
  const ids = value.filter((id): id is string => typeof id === 'string' && id.length > 0)
  return ids.length > 0 ? ids : 'invalid'
}

/**
 * The key's read-only companies, null when there are none, or 'invalid'.
 *
 * Like the allowlist, the RPC returns NULL rather than an empty array, and
 * an absent value means a DB without the column, where no read-only row can
 * exist. A present value must be a non-empty list of company ids that all
 * sit inside the allowlist (the database guarantees both); anything else is
 * 'invalid' and refuses the key, because reading a broken list as "none"
 * would let the key write where the user chose read.
 */
function parseReadOnlyCompanyIds(
  value: unknown,
  allowedCompanyIds: string[] | null,
): string[] | null | 'invalid' {
  if (value === undefined || value === null) return null
  if (!Array.isArray(value) || allowedCompanyIds === null) return 'invalid'
  const ids = value.filter((id): id is string => typeof id === 'string' && id.length > 0)
  if (ids.length === 0) return 'invalid'
  const allowed = new Set(allowedCompanyIds.map((id) => id.toLowerCase()))
  return ids.every((id) => allowed.has(id.toLowerCase())) ? ids : 'invalid'
}

/**
 * Null unless the value is a finite number strictly greater than zero.
 *
 * Written NULL-first on purpose. Never `?? 0`, never `|| 0`, never
 * `Number(undefined)` (which yields NaN, and NaN comparisons are false, so it
 * would silently disable the control rather than loudly fail).
 */
function parseUnattendedCommitLimit(value: unknown): number | null {
  if (value === null || value === undefined) return null
  const parsed = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(parsed) || parsed <= 0) return null
  return parsed
}

/**
 * Late binding for keys minted before the user's first company existed.
 *
 * The OAuth token endpoint stores company_id NULL for such keys. Company
 * creation happens in the web app (a Server Action) which knows nothing about
 * the user's keys, so the binding is healed here, on the first validation after
 * a company exists: one place, regardless of how the company was created.
 * Returns null while the user still has no company, and throws when that could
 * not be read: a caller told that its user has no company would go on to
 * create one. The UPDATE is best-effort: a failed write only means the next
 * call resolves again.
 */
async function bindUnboundKey(
  supabase: SupabaseClient,
  userId: string,
  apiKeyId: string | undefined
): Promise<string | null> {
  const companyId = await getActiveCompanyId(supabase, userId)
  if (!companyId) return null
  if (apiKeyId) {
    await supabase
      .from('api_keys')
      .update({ company_id: companyId })
      .eq('id', apiKeyId)
      .is('company_id', null)
  }
  return companyId
}

/**
 * Check if a given scope is allowed by the key's scopes: held directly, or
 * included in a broader scope the key holds (SCOPE_INCLUDED_IN).
 */
export function hasScope(keyScopes: ApiKeyScope[], required: ApiKeyScope): boolean {
  return scopeSatisfied(keyScopes, required)
}
