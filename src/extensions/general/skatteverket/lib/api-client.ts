import crypto from 'crypto'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createLogger } from '@/lib/logger'
import {
  CONNECTOR_UPSTREAM_AUTH_HEADER,
  CONNECTOR_UPSTREAM_CONTENT_TYPE_HEADER,
} from '@/lib/connect/instance/upstreams'
import { connectorHeaders, parseRetryAfterSeconds } from '@/lib/connect/instance/connector-fetch'
import { requireHttpsUrl } from '@/lib/http/require-https'
import { isTimeoutError } from '@/lib/http/fetch-with-timeout'
import { getErrorEntry, type StructuredErrorRemediation } from '@/lib/errors/structured-errors'
import { baseUrlToService, parseConnectorCode, skatteverketConnectorMode } from './connector-mode'
import { refreshAccessToken } from './oauth'
import { SKV_REFRESH_TOKEN_OBSERVED_LIFETIME_MS } from '@/lib/skatteverket/session-lifetime'
import { getTokens, storeTokens, deleteTokens, type StoredSkatteverketTokens, type StoredTokenVersion } from './token-store'
import { getSystemAccessToken, invalidateSystemToken } from './system-auth/token-provider'
import { getSystemApiGwCredentials } from './system-auth/config'
import { writeSkatteverketAudit, type SkvAuditOutcome } from './audit'
import type { SkatteverketTokens } from '../types'

/**
 * Credential selector for SKV API calls.
 *
 * 'user'   : the personal BankID OAuth token (per-user, 65-minute refresh
 *            chain). The only mode that existed before the hybrid model.
 * 'system' : Accounted's own Client Credentials token (org certificate),
 *            authorized per company via an ombud grant at Skatteverket.
 *            Used by background reads; carries no user session at all.
 *            NEVER brokered through the connector: the org certificate and
 *            ombud grants are a hosted-only feature, so system mode always
 *            takes the direct path and fails with SYSTEM_AUTH_FAILED on a
 *            credential-less self-host (deliberate, PR6b-2).
 */
export type SkvAuth =
  | { mode: 'user'; supabase: SupabaseClient; userId: string; companyId: string }
  | { mode: 'system' }

const log = createLogger('skatteverket-api-client')

/**
 * What the transport records about one outbound call in
 * skatteverket_api_audit_log. Every call names its endpoint label: the
 * migration- and fiscal-year-reset guards read the labels 'declaration/lock',
 * 'declaration/submit' and 'agi/submit' with outcome 'ok', so those strings
 * must never change.
 */
export interface SkvCallAudit {
  endpoint: string
  /** The 12-digit identity the call is about (redovisare / arbetsgivare), when known. */
  agRegistreradId?: string | null
  /** YYYYMM, when the call is about one period. */
  redovisningsperiod?: string | null
  /**
   * Non-2xx statuses that are a normal answer for this endpoint and are
   * recorded as 'ok' (404 "nothing on file" on the inlamnat/beslutat reads,
   * 409 INCORRECT_DATA on skapaGranskningsunderlag). Everything else outside
   * 2xx is 'skv_error'.
   */
  okStatuses?: readonly number[]
  /**
   * Reads Skatteverket's own status (kontrollsvar, tillstand) from the JSON
   * body of an 'ok' answer into skv_status. When set, an 'ok' answer whose
   * body is not JSON is recorded as 'skv_error'.
   */
  skvStatusOf?: (body: unknown) => string | null | undefined
  /** A 2xx answer only counts as 'ok' when its body is JSON. */
  expectJson?: boolean
}

/** An audited call: the label plus the company and user it is recorded against. */
export interface SkvAuditTarget extends SkvCallAudit {
  companyId: string
  /** The user who caused the call; null for a call the system made with no user. */
  userId: string | null
}

/**
 * Accounted's own calls as ombud to the Ombudshantering register that belong
 * to no company (the whole-register grant listing, /roller). The audit table
 * is per company, so these are not written there; the transport logs one
 * line per call instead.
 */
export interface SkvUnauditedRegisterCall {
  unaudited: 'ombud_register'
  operation: string
}

export type SkvAudit = SkvAuditTarget | SkvUnauditedRegisterCall

/** Facts about the outbound call, filled in by sendSkvRequest as it goes. */
interface SkvCallTrace {
  sent: boolean
  status: number | null
  correlationId: string | null
  requestSizeBytes: number | null
  /**
   * Set when Skatteverket itself throttled the call (429), with the wait its
   * Retry-After names in seconds, if any. A limit of the connector in between
   * never sets it: its daily cap is not over in a second.
   */
  throttled?: { retryAfterSeconds: number | null }
  /**
   * The stored personal token the call went out with (user mode). Every
   * verdict about the call names it, so a flag or a delete it leads to acts
   * on that token only, never on one another process stored meanwhile.
   */
  tokenVersion?: StoredTokenVersion
}

const MAX_AUDIT_ERROR_LEN = 500

async function bodyExcerpt(response: Response): Promise<string | null> {
  try {
    const text = await response.clone().text()
    if (!text) return null
    return text.length > MAX_AUDIT_ERROR_LEN ? text.slice(0, MAX_AUDIT_ERROR_LEN) + '…' : text
  } catch {
    // Only the audit excerpt is lost; the status still records the failure.
    return null
  }
}

interface CallRecord {
  outcome: SkvAuditOutcome
  responseStatus: number | null
  skvStatus?: string | null
  errorMessage?: string | null
}

/** The outcome of a call that came back with a response (no thrown error). */
async function outcomeOfResponse(response: Response, audit: SkvAudit): Promise<CallRecord> {
  const okStatuses = 'unaudited' in audit ? undefined : audit.okStatuses
  const normal = response.ok || (okStatuses?.includes(response.status) ?? false)
  if (!normal) {
    return { outcome: 'skv_error', responseStatus: response.status, errorMessage: await bodyExcerpt(response) }
  }
  if ('unaudited' in audit) return { outcome: 'ok', responseStatus: response.status }
  const mustParse = audit.skvStatusOf !== undefined || (audit.expectJson === true && response.ok)
  if (!mustParse) return { outcome: 'ok', responseStatus: response.status }
  let body: unknown
  try {
    body = await response.clone().json()
  } catch {
    // Answered as a Skatteverket error, not as ok.
    return {
      outcome: 'skv_error',
      responseStatus: response.status,
      errorMessage: 'Svaret från Skatteverket var inte JSON.',
    }
  }
  return { outcome: 'ok', responseStatus: response.status, skvStatus: audit.skvStatusOf?.(body) ?? null }
}

/** The outcome of a call whose answer the transport turned into an error. */
function outcomeOfError(err: unknown, trace: SkvCallTrace): CallRecord {
  return {
    outcome: err instanceof SkatteverketAuthError ? 'auth_error' : 'internal_error',
    responseStatus: trace.status,
    errorMessage: err instanceof Error ? err.message : String(err),
  }
}

async function recordCall(
  audit: SkvAudit,
  authMode: SkvAuth['mode'],
  trace: SkvCallTrace,
  record: CallRecord,
): Promise<void> {
  if ('unaudited' in audit) {
    log.info('ombud register call (no company, not in the audit table)', {
      operation: audit.operation,
      outcome: record.outcome,
      responseStatus: record.responseStatus,
      correlationId: trace.correlationId,
    })
    return
  }
  await writeSkatteverketAudit(
    { companyId: audit.companyId, userId: audit.userId },
    {
      endpoint: audit.endpoint,
      authMode,
      agRegistreradId: audit.agRegistreradId ?? null,
      redovisningsperiod: audit.redovisningsperiod ?? null,
      outcome: record.outcome,
      responseStatus: record.responseStatus,
      skvStatus: record.skvStatus ?? null,
      requestSizeBytes: trace.requestSizeBytes,
      correlationId: trace.correlationId,
      errorMessage: record.errorMessage ?? null,
    },
  )
}

// Cap diagnostic-body logging at 200 chars and redact any Bearer token
// patterns. The audit (V16.1 / A.8.15) flagged that raw 401/403 bodies were
// being concatenated into user-facing error messages and written to logs
// without redaction. Diagnostic data still belongs in server-side logs, but
// not in unbounded form and not in anything that reaches the user.
const MAX_LOG_BODY_LEN = 200
const BEARER_PATTERN = /\bBearer\s+[A-Za-z0-9\-._~+/=]+/gi

function safeBodyForLog(body: string): string {
  const redacted = body.replace(BEARER_PATTERN, 'Bearer [REDACTED]')
  return redacted.length > MAX_LOG_BODY_LEN
    ? redacted.slice(0, MAX_LOG_BODY_LEN) + '…'
    : redacted
}

/**
 * Receipt URLs contain an employer identifier, so the logger redacts the
 * whole URL. Keep routing evidence separately, without copying its path,
 * query or credentials. For Connect, the host is the broker we actually
 * called; its upstream environment cannot be inferred from the local base.
 */
function requestDiagnostics(url: string, baseUrl: string, viaConnector: boolean) {
  let requestHost = 'unknown'
  let apiService = 'unknown'
  try {
    requestHost = new URL(url).host
  } catch {
    // Diagnostic parsing must not replace the original authentication error.
  }
  try {
    apiService = baseUrlToService(baseUrl)
  } catch {
    // Direct calls can use APIs outside the connector's service allowlist.
  }
  return { requestHost, apiService, gatewayRoute: viaConnector ? 'connector' : 'direct' }
}

/**
 * Skatteverket API client.
 *
 * Handles:
 * - Automatic token refresh (transparent to callers)
 * - Required API gateway headers
 * - Rate limiting (4 req/sec per consumer)
 * - Correlation ID generation
 */

const DEFAULT_API_BASE_URL = 'https://api.test.skatteverket.se/momsdeklaration/v1'

/**
 * How long a call to API Momsdeklaration waits for Skatteverket's answer.
 * Skatteverket gives the service a maximum response time: "Maximal svarstid
 * (timeoutvärden) ... Tid från anrop till svar 30 sekunder ... Maximal tid för
 * svar för att tjänsten ska räknas som tillgänglig" (Tjänstebeskrivning
 * Momsdeklaration v1, dokumentversion 1.6, 3.4). The 30 s are counted at
 * Skatteverket, so the wait here is 30 s and the way back: an answer given at
 * the limit, Skatteverket's own 504 "Timeout" (4.1.1.5) among them, arrives
 * instead of being cut off. Cut off at 15 s, a draft saved or locked between
 * 15 and 30 s was reported as failed, and the next try met "Utkastet är låst"
 * (409). Calls to Skatteverket's other services keep 15 s.
 */
export const MOMSDEKLARATION_TIMEOUT_MS = 35_000
const SKV_TIMEOUT_MS = 15_000

const MAX_REFRESH_COUNT = 10
const TOKEN_REFRESH_MARGIN_MS = 5 * 60 * 1000 // Refresh 5 min before expiry

// In-memory send-slot schedule for the 4 req/sec rate limit: the next moment
// a request may leave this process.
let nextRequestSlotAt = 0
const MIN_REQUEST_INTERVAL_MS = 250 // 1000ms / 4 = 250ms

/** Test hook: forget the reserved slots (a test on a fake clock leaves them ahead of the real one). */
export function resetSendSlotsForTests(): void {
  nextRequestSlotAt = 0
}

function getApiBaseUrl(): string {
  return process.env.SKATTEVERKET_API_BASE_URL || DEFAULT_API_BASE_URL
}

function getApiGwClientId(): string {
  const id = process.env.SKATTEVERKET_APIGW_CLIENT_ID
  if (!id) throw new Error('SKATTEVERKET_APIGW_CLIENT_ID is required')
  return id
}

function getApiGwClientSecret(): string {
  const secret = process.env.SKATTEVERKET_APIGW_CLIENT_SECRET
  if (!secret) throw new Error('SKATTEVERKET_APIGW_CLIENT_SECRET is required')
  return secret
}

/**
 * Gateway keys for one call. System-mode calls carry the system application's
 * own pair when it is configured (see getSystemApiGwCredentials), otherwise
 * the shared pair, exactly as before the split.
 */
function apiGwCredentialsFor(auth: SkvAuth): { clientId: string; clientSecret: string } {
  const system = auth.mode === 'system' ? getSystemApiGwCredentials() : null
  return system ?? { clientId: getApiGwClientId(), clientSecret: getApiGwClientSecret() }
}

/**
 * Kill switch: when SKATTEVERKET_DISABLED=true, all SKV API calls fail with a
 * single, clear Swedish error. Useful during incidents (provider outage, key
 * rotation, suspended access) to surface a graceful failure mode instead of
 * letting requests hang or leak partial state.
 */
function isDisabled(): boolean {
  const v = (process.env.SKATTEVERKET_DISABLED ?? '').toLowerCase()
  return v === 'true' || v === '1' || v === 'yes'
}

/**
 * Detect whether we're pointed at SKV's test or prod environment.
 * Used by the UI to surface an obvious badge so the user knows whether their
 * filings will hit Skatteverket's production system.
 */
export function getSkatteverketEnvironment(): 'test' | 'prod' {
  // Connector mode: the actual upstream environment is resolved from the
  // HOSTED broker's env, not this instance's (whose base URLs are usually
  // unset and default to test). Reporting 'test' here would show a Testmiljö
  // badge on real filings, so report 'prod', the hosted upstream's
  // environment once connector keys are sold. (Reporting hosted's actual env
  // through /api/connector/status is a #2090 follow-up.)
  if (skatteverketConnectorMode()) return 'prod'
  const baseUrl =
    process.env.SKATTEVERKET_API_BASE_URL ||
    process.env.SKATTEVERKET_AGD_INLAMNING_API_BASE_URL ||
    process.env.SKATTEVERKET_SKATTEKONTO_API_BASE_URL ||
    DEFAULT_API_BASE_URL
  return baseUrl.includes('api.test.skatteverket.se') ? 'test' : 'prod'
}

/**
 * Ensure rate limit compliance (4 req/sec).
 *
 * Each caller reserves the first free slot at or after now, 250 ms after the
 * previous reservation, and waits for it. Spacing from the previous CLAIM
 * time instead (the old form) let concurrent callers all wake about 250 ms
 * after the first one: a burst. Sequential callers wait exactly as before.
 */
async function enforceRateLimit(): Promise<void> {
  const now = Date.now()
  const slot = Math.max(now, nextRequestSlotAt)
  nextRequestSlotAt = slot + MIN_REQUEST_INTERVAL_MS
  if (slot > now) {
    await new Promise(resolve => setTimeout(resolve, slot - now))
  }
}

// Coalesce concurrent refresh attempts within this Node.js process. Without
// this, two parallel SKV requests from the same user (e.g. rapid UI clicks)
// would both call SKV's /token endpoint with the same refresh_token; SKV
// rotates that token on first use, so the second call would fail with 401.
// Cross-process races (separate Vercel function instances) are mitigated by
// the re-read inside the critical section: if another process refreshed
// while we waited on the network, we just use that newer token. Two processes
// that both read the old token before either refreshed are settled after the
// fact, in the dead-token path of refreshTokenForUser.
const refreshInFlight = new Map<string, Promise<ValidToken>>()

/** An access token to call with, and the stored token it came from. */
interface ValidToken {
  accessToken: string
  version: StoredTokenVersion
}

function versionOf(tokens: StoredSkatteverketTokens): StoredTokenVersion {
  return { rowId: tokens.row_id, refreshCount: tokens.refresh_count }
}

/**
 * How long the loser of a cross-process refresh race waits before it reads
 * the stored token a second time: the winner's storeTokens is a delete and an
 * insert, in flight for a moment after Skatteverket has rotated the token.
 */
const REFRESH_RACE_RECHECK_MS = 1000

/**
 * The token another process stored while this one was refreshing `used`, or
 * null. Read at once, and once more after REFRESH_RACE_RECHECK_MS unless
 * nothing can be in flight: a row still holding `used` that was stored longer
 * ago than a refresh token has ever been seen working (two hours, not the
 * documented 65 minutes: session-lifetime.ts) cannot have been refreshed by
 * anyone, so the wait is skipped. That is the common case, a session left
 * overnight, and the wait was paid on every such call, interactive and MCP
 * ones included. A row still holding `used` (or no row) is no answer.
 */
async function tokenStoredMeanwhile(
  supabase: SupabaseClient,
  userId: string,
  companyId: string,
  used: StoredSkatteverketTokens,
): Promise<StoredSkatteverketTokens | null> {
  for (const waitMs of [0, REFRESH_RACE_RECHECK_MS]) {
    if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs))
    let stored: StoredSkatteverketTokens | null
    try {
      stored = await getTokens(supabase, userId, companyId)
    } catch (err) {
      // The second look is a courtesy to a race; a read that fails here
      // leaves the verdict on the token this process used, which stands.
      log.warn('stored Skatteverket token could not be read again after a dead refresh', {
        userId,
        companyId,
        reason: err instanceof Error ? err.message : String(err),
      })
      return null
    }
    if (stored && stored.row_id !== used.row_id && stored.expires_at > Date.now() + TOKEN_REFRESH_MARGIN_MS) {
      return stored
    }
    if (stored && stored.row_id === used.row_id && Date.now() - stored.stored_at >= SKV_REFRESH_TOKEN_OBSERVED_LIFETIME_MS) {
      return null
    }
  }
  return null
}

/**
 * A terminal verdict about the stored token itself, naming the row it was
 * reached on (see SkatteverketAuthError.tokenRow).
 */
function tokenVerdict(
  message: string,
  code: 'SESSION_EXPIRED' | 'REFRESH_EXHAUSTED',
  userId: string,
  tokens: StoredSkatteverketTokens,
): SkatteverketAuthError {
  const err = new SkatteverketAuthError(message, code)
  err.tokenRow = { userId, version: { rowId: tokens.row_id, refreshCount: tokens.refresh_count } }
  return err
}

/**
 * Get a valid access token, refreshing if needed, with the stored token it
 * came from. Throws if no tokens exist or refresh is exhausted.
 */
async function getValidToken(
  supabase: SupabaseClient,
  userId: string,
  companyId: string
): Promise<ValidToken> {
  const tokens = await getTokens(supabase, userId, companyId)
  if (!tokens) {
    throw new SkatteverketAuthError(
      'Inte ansluten till Skatteverket. Anslut med BankID först.',
      'NOT_CONNECTED'
    )
  }

  // Token still valid (with 5-min margin)
  if (tokens.expires_at > Date.now() + TOKEN_REFRESH_MARGIN_MS) {
    return { accessToken: tokens.access_token, version: versionOf(tokens) }
  }

  // Need refresh: coalesce concurrent attempts per (user, company) row.
  const flightKey = `${userId}:${companyId}`
  const inFlight = refreshInFlight.get(flightKey)
  if (inFlight) return inFlight

  const promise = refreshTokenForUser(supabase, userId, companyId)
    .finally(() => refreshInFlight.delete(flightKey))
  refreshInFlight.set(flightKey, promise)
  return promise
}

async function refreshTokenForUser(
  supabase: SupabaseClient,
  userId: string,
  companyId: string,
): Promise<ValidToken> {
  // Re-read after entering the critical section. Another process may have
  // refreshed while we were waiting; if so, the row now has a new
  // refresh_token and a future expiry: just hand it back.
  const tokens = await getTokens(supabase, userId, companyId)
  if (!tokens) {
    throw new SkatteverketAuthError(
      'Inte ansluten till Skatteverket. Anslut med BankID först.',
      'NOT_CONNECTED'
    )
  }
  if (tokens.expires_at > Date.now() + TOKEN_REFRESH_MARGIN_MS) {
    return { accessToken: tokens.access_token, version: versionOf(tokens) }
  }
  if (!tokens.refresh_token) {
    throw tokenVerdict('Sessionen har gått ut. Logga in med BankID igen.', 'SESSION_EXPIRED', userId, tokens)
  }
  if (tokens.refresh_count >= MAX_REFRESH_COUNT) {
    throw tokenVerdict('Maximalt antal förnyelser uppnått. Logga in med BankID igen.', 'REFRESH_EXHAUSTED', userId, tokens)
  }

  let refreshed
  try {
    refreshed = await refreshAccessToken(tokens.refresh_token, tokens.refresh_count)
  } catch (err) {
    // SKV's `per`-flow refresh tokens live 65 minutes. Any daily cron (or a
    // user returning the next day) therefore always finds a dead token and
    // gets 404 id_not_found back - that's ordinary session expiry, not a
    // runtime error. Classify it so the crons' quiet buckets and the UI's
    // reconnect flow catch it instead of a raw Error escaping to the logs.
    // SKV speaks several dialects for the same terminal state: 404 with
    // id_not_found / "refresh token is not found", 400 access_denied with
    // "Refresh Token status is expired" or "... is inactive" (any status but
    // active means the same: only a new login helps), and OAuth2's standard 400
    // invalid_grant. Config-shaped 400s (invalid_client, invalid_scope)
    // deliberately stay raw errors: telling the user to reconnect cannot
    // fix those, and mislabeling them re-creates the self-perpetuating
    // reconnect banner from the 2026-07 MISSING_SCOPE incident.
    const message = err instanceof Error ? err.message : String(err)
    const deadRefreshToken =
      (/\b404\b/.test(message) && /id_not_found|refresh token is not found/i.test(message)) ||
      (/\b400\b/.test(message) &&
        (/refresh token status is (?!active\b)\w/i.test(message) ||
          /"error"\s*:\s*"invalid_grant"/i.test(message))) ||
      // Broker dialects (connector mode): CONNECTOR_SKV_REFRESH_DEAD is the
      // broker's classification of SKV's own dead-token dialects (the
      // dominant refresh outcome: per-flow refresh tokens live 65 minutes),
      // and 404 CONNECTOR_NOT_OWNED means the hosted ledger no longer
      // vouches for this refresh token (rotated away or revoked). Both are
      // terminal: only a fresh BankID consent recovers. The broker's generic
      // 502 (CONNECTOR_SKV_TOKEN_FAILED) deliberately stays a raw error: a
      // transient SKV outage must not flag the row for reconnect (#1155).
      /CONNECTOR_SKV_REFRESH_DEAD/.test(message) ||
      (/\b404\b/.test(message) && /CONNECTOR_NOT_OWNED/.test(message))
    if (deadRefreshToken) {
      // A dead refresh token is also what the loser of a race sees. The
      // skattekonto sync and the AGI and VAT kvittens crons run in separate
      // processes and can pick up the same token in the same minute (the
      // collisions logged in production on 2026-11-05/06, see the skattekonto
      // cron's NOT_CONNECTED branch); Skatteverket rotates the refresh token
      // on first use, so the second process is told its copy is dead while the
      // connection is alive under the token the first one stored. Use that
      // token. Only when nobody stored a newer one is the session over.
      const stored = await tokenStoredMeanwhile(supabase, userId, companyId, tokens)
      if (stored) return { accessToken: stored.access_token, version: versionOf(stored) }
      throw tokenVerdict('Sessionen har gått ut. Logga in med BankID igen.', 'SESSION_EXPIRED', userId, tokens)
    }
    throw err
  }
  const updatedTokens: SkatteverketTokens = {
    ...refreshed,
    scope: tokens.scope,
  }
  const rowId = await storeTokens(supabase, userId, updatedTokens, companyId)
  return { accessToken: updatedTokens.access_token, version: { rowId, refreshCount: updatedTokens.refresh_count } }
}

/**
 * MuleSoft APIGW scope enforcement, observed verbatim in production:
 *
 *   { "error": "The required scopes are not authorized" }
 *
 * TWO different misconfigurations produce this one body, and they are fixed
 * with different knobs:
 *
 *   1. Our APIGW client (SKATTEVERKET_APIGW_CLIENT_ID) has no subscription for
 *      the API being called (#973). Fixed in Utvecklarportalen.
 *   2. The token is missing the scope that API requires, because the SKV
 *      application was never registered for it, or because we never asked for
 *      it. AGI needs `agd` for inlamning AND `agdredovisningperiod` for
 *      hanteraredovisningsperiod; a token holding only the first files and
 *      signs perfectly, then dies on the kvittens read. `ska` behaved the same
 *      way for skattekonto (#431). Fixed by registering/requesting the scope
 *      and reconnecting.
 *
 * The gateway will not tell us which, so neither can we: the message names
 * both, and callers still classify it as ACCESS_DENIED. That verdict is about
 * blast radius, not about cause. ACCESS_DENIED is deliberately NOT in
 * RECONSENT_ERROR_CODES: guessing "reconnect" is what made a successful
 * reconnect (runPostConnectRefresh -> syncSkattekonto -> 403) instantly
 * re-flag the token row, so the banner perpetuated itself (#1155). Case 2 does
 * need a reconnect, but only AFTER the scope exists, so an automatic reconsent
 * loop would still be wrong.
 *
 * It also has to be ruled out before isTokenScopeRejection, which matches the
 * substring "required scope".
 *
 * To tell the two apart, call the API with a deliberately invalid bearer and
 * the same Client_Id/Client_Secret. Case 1 fails at the gateway with this same
 * body; case 2 reaches the bearer check and answers 401 invalid/revoked token.
 * Compare against an API the client is known to be subscribed to.
 */
function isApigwScopeContractError(body: string): boolean {
  return /required scopes?\s+are\s+not\s+authorized/i.test(body)
}

/**
 * The API segment of a SKV URL ("arbetsgivardeklaration/inlamning/v1"), for
 * error messages that have to say WHICH service refused. Without it the user
 * cannot tell which subscription or scope to go check, which is exactly the
 * dead end the 403 message used to leave them in.
 */
function apiHintFromUrl(url: string): string {
  try {
    const parts = new URL(url).pathname.split('/').filter(Boolean)
    return parts.length >= 1 ? parts.slice(0, 3).join('/') : url
  } catch {
    // Only names the service in a message: the whole URL names it too.
    return url
  }
}

/**
 * User-facing message for the ambiguous gateway/scope refusal. Single-sourced
 * so the 401 and 403 paths cannot drift apart.
 */
function apigwOrScopeMessage(url: string): string {
  return (
    `Skatteverket nekade anropet till tjänsten "${apiHintFromUrl(url)}". ` +
    'Två saker ger samma svar: APIGW-klienten (SKATTEVERKET_APIGW_CLIENT_ID) ' +
    'saknar prenumeration på tjänsten, eller så saknar anslutningen det scope ' +
    'tjänsten kräver. Kontrollera båda i Utvecklarportalen: prenumerationen på ' +
    'API:et, och att applikationens scope-lista täcker det. Om ett scope har ' +
    'lagts till behöver du koppla från och ansluta igen via Inställningar → ' +
    'Källor → Skatteverket för att få en ny token.'
  )
}

/**
 * Connector-mode variant of the gateway-refusal guidance: the APIGW client
 * and its subscriptions belong to the connector's OPERATOR (the broker the
 * instance routes through), so telling a self-host operator to check
 * SKATTEVERKET_APIGW_CLIENT_ID or visit Utvecklarportalen points at knobs
 * their instance does not have. The token they hold was also minted by the
 * broker, so the only local actions are checking the connector status and
 * contacting the operator. The message names the operator by the connector
 * host rather than saying "support": hosted is itself a Connect
 * installation for the canary companies (#2209), so "support" no longer
 * says whose (#2226).
 */
function connectorGatewayMessage(url: string, connectBaseUrl: string): string {
  return (
    `Skatteverkets API-gateway nekade anropet till tjänsten "${apiHintFromUrl(url)}" via connectorn. ` +
    `Felet ligger hos connectorns operatör (${connectorHost(connectBaseUrl)}), i gateway-prenumerationen ` +
    'eller scope-listan, inte på din instans: kontakta operatören. Anslutningsläget syns på /api/connector/status.'
  )
}

/** The connector operator's host, for messages that have to say WHOM to contact. */
function connectorHost(connectBaseUrl: string): string {
  try {
    return new URL(connectBaseUrl).host
  } catch {
    // Only names the operator in a message: the configured value names it too.
    return connectBaseUrl
  }
}

/**
 * MuleSoft's Client ID Enforcement policy refusing the APIGW client itself,
 * observed verbatim on production for the AGI hantera API (#973, #2226):
 *
 *   401, WWW-Authenticate: Client-ID-Enforcement
 *   { "error": "Invalid client id or secret" }
 *
 * The policy runs BEFORE the bearer is looked at, so the answer is the same
 * for every company, every user and every token (a probe with no bearer at all
 * gets it too). That makes it an installation-level state, not a property of
 * the connection that happened to make the call: no reconnect, refresh or
 * credential switch changes it, only the API subscription in Utvecklarportalen
 * does. Callers therefore need to tell it apart from the other ACCESS_DENIED
 * causes: it must never be retried per declaration, never re-raised as a fresh
 * error per tick, and never shown to an end customer as a to-do.
 */
function isApigwClientRefusalResponse(body: string, wwwAuthenticate: string): boolean {
  return (
    /client-id-enforcement/i.test(wwwAuthenticate) ||
    /invalid client id or secret/i.test(body)
  )
}

/**
 * Skatteverket's gateway answering its own internal failure with a 401,
 * observed verbatim on production (2026-12), for every BankID call for hours,
 * a token issued seconds before in the OAuth callback included:
 *
 *   401, WWW-Authenticate: Bearer realm="OAuth2 Client Realm"
 *   { "error": "Internal server error" }
 *
 * Nothing in it is about the token, so it is not SESSION_EXPIRED: read as one
 * (a reconsent code), it flagged each fresh login needs_reconsent and asked
 * for a reconnect that the next call flagged again, the #1155 class. Matches
 * the whole `error` value, or the whole plain-text body, and nothing that only
 * mentions it.
 */
function isSkvInternalErrorBody(body: string): boolean {
  let said: unknown = body
  try {
    said = (JSON.parse(body) as { error?: unknown } | null)?.error
  } catch {
    // Not JSON: the plain-text body is the answer.
  }
  return typeof said === 'string' && /^\s*internal server error\s*$/i.test(said)
}

/**
 * Operator-facing message for a gateway refusal that points at the APIGW
 * client alone. Single-sourced so the explicit Client-ID-Enforcement branch
 * and the keyword branch below cannot drift apart.
 */
function apigwClientMessage(url: string, connectBaseUrl: string | null): string {
  return connectBaseUrl
    ? connectorGatewayMessage(url, connectBaseUrl)
    : `Skatteverkets API-gateway nekade anropet till "${apiHintFromUrl(url)}". ` +
        'Kontrollera att din APIGW-klient (SKATTEVERKET_APIGW_CLIENT_ID) har ' +
        'prenumeration på den här tjänsten i Utvecklarportalen.'
}

/**
 * A genuine token-scope rejection: the stored access token predates a scope
 * the service now requires, and only a fresh consent can widen it.
 *
 * Matches the two documented shapes and nothing else: the OAuth `invalid_scope`
 * error code (RFC 6749), and the sentence from SKV's AGI service description
 * (Tjänstebeskrivning v1.7 §4.1.2.2), "The required scope agd has been
 * requested for that access token."
 */
function isTokenScopeRejection(body: string): boolean {
  return (
    /invalid_scope/i.test(body) ||
    /required scope\s+\S+\s+has been requested/i.test(body)
  )
}

/**
 * Make an authenticated request to the Skatteverket API with the user's
 * personal BankID token. The call is audited against that same user and
 * company; new auth-aware code calls skvRequestWithAuth directly.
 */
export async function skvRequest(
  supabase: SupabaseClient,
  userId: string,
  companyId: string,
  method: string,
  path: string,
  audit: SkvCallAudit,
  body?: unknown,
  options?: { baseUrl?: string; contentType?: string }
): Promise<Response> {
  return skvRequestWithAuth(
    { mode: 'user', supabase, userId, companyId },
    method,
    path,
    { ...audit, companyId, userId },
    body,
    options
  )
}

/** How one call goes out, beyond its method, path, audit and body. */
export interface SkvRequestOptions {
  baseUrl?: string
  contentType?: string
  accept?: string
  /**
   * How long to wait for the answer, in ms. Unset: MOMSDEKLARATION_TIMEOUT_MS
   * for Momsdeklaration, SKV_TIMEOUT_MS for every other service. For a
   * service with its own documented answer time (the Inkomstdeklaration 2-4
   * API answers within 30 s in production and 45 s in test,
   * Tjänstebeskrivning v1.04 avsnitt 3.3).
   */
  timeoutMs?: number
  /**
   * Sent as the external_client_software header, "Samma information som
   * skickas i en User-Agent: Namn eller ID på programvara och version"
   * (Tjänstebeskrivning Inkomstdeklaration 2-4 v1.04 avsnitt 5.6). Opt-in:
   * only a service that lists the header gets it, since Skatteverket warns
   * that headers outside a service's list can block the call.
   */
  clientSoftware?: string
}

/** The longest a throttled read waits before it is sent again. */
const THROTTLE_RETRY_MAX_WAIT_MS = 2_000

/**
 * How long a read Skatteverket throttled waits before it is sent once more:
 * the wait Retry-After names, or a second to a second and a half when it names
 * none (spread, so reads throttled together do not come back together). Null
 * when Skatteverket asks for longer than THROTTLE_RETRY_MAX_WAIT_MS: an
 * earlier try would be refused too, so the caller is told at once.
 */
function throttleRetryWaitMs(retryAfterSeconds: number | null): number | null {
  if (retryAfterSeconds === null || retryAfterSeconds <= 0) return 1_000 + Math.floor(Math.random() * 500)
  const askedMs = retryAfterSeconds * 1_000
  return askedMs <= THROTTLE_RETRY_MAX_WAIT_MS ? askedMs : null
}

/**
 * Make an authenticated request to the Skatteverket API and write exactly one
 * row to skatteverket_api_audit_log for it (product decision D4: every
 * outbound call, reads included). The audit is a required argument so no
 * call site can skip it, and no route writes its own row on top.
 *
 * A GET that Skatteverket throttles (429) is sent once more after a short
 * wait (throttleRetryWaitMs), through the rate limiter like any call: two
 * outbound calls, two rows. Skatteverket counts every caller behind one
 * client id, and this process's limiter knows only its own, so a burst gets
 * through now and then and is over within a second. A write (POST, PUT,
 * DELETE) is never sent twice.
 *
 * Outcome, recorded once the call has left:
 *   - a response in 2xx (or in audit.okStatuses)   -> 'ok' (see skvStatusOf / expectJson)
 *   - any other response                           -> 'skv_error'
 *   - a 401/403/429 or broker refusal mapped to SkatteverketAuthError -> 'auth_error'
 *   - a network failure or timeout                 -> 'internal_error'
 * A call that never left (kill switch, no token, system token unavailable)
 * writes no row: there was no outbound call to record.
 */
export async function skvRequestWithAuth(
  auth: SkvAuth,
  method: string,
  path: string,
  audit: SkvAudit,
  body?: unknown,
  options?: SkvRequestOptions
): Promise<Response> {
  for (let retried = false; ; retried = true) {
    const trace: SkvCallTrace = { sent: false, status: null, correlationId: null, requestSizeBytes: null }
    let response: Response
    try {
      response = await sendSkvRequest(auth, method, path, body, options, trace)
    } catch (err) {
      // A user-mode verdict names the stored token it is about: whose it is (a
      // company can hold one row per connected member), and which version, so
      // a caller that flags the connection flags that row only while it is
      // still that token. A refresh verdict names the token it refreshed; a
      // verdict on the call (a 401 SESSION_EXPIRED, MISSING_SCOPE, the
      // connector's NOT_OWNED for a token rotated away) the one it called with.
      if (auth.mode === 'user' && err instanceof SkatteverketAuthError) {
        err.tokenRow = { userId: auth.userId, version: err.tokenRow?.version ?? trace.tokenVersion }
      }
      const thrown = withFetchFaultNamed(err, audit)
      if (trace.sent) await recordCall(audit, auth.mode, trace, outcomeOfError(thrown, trace))
      const waitMs =
        method === 'GET' && !retried && trace.throttled
          ? throttleRetryWaitMs(trace.throttled.retryAfterSeconds)
          : null
      if (waitMs === null) throw asSkvUnavailable(thrown)
      await new Promise((resolve) => setTimeout(resolve, waitMs))
      continue
    }
    const record = await outcomeOfResponse(response, audit)
    // The status Skatteverket sent: the transport hands its internal-error
    // 401 on as a 503 (isSkvInternalErrorBody), and the row says what came.
    await recordCall(audit, auth.mode, trace, { ...record, responseStatus: trace.status ?? record.responseStatus })
    return response
  }
}

/**
 * The outbound call itself.
 *
 * Automatically handles:
 * - Credential resolution per auth mode (user token refresh, or the cached
 *   system CCG token)
 * - Required headers (Client_Id, Client_Secret, correlation ID)
 * - Rate limiting
 *
 * Error semantics differ by mode: user-mode 401/403s map to the reconnect
 * codes (SESSION_EXPIRED, TOKEN_REVOKED, ...), except Skatteverket's own
 * internal error on a 401, handed on as a 503 in both modes
 * (isSkvInternalErrorBody); system-mode failures never
 * touch skatteverket_tokens and map to SYSTEM_AUTH_FAILED (run-level
 * credential problem) or OMBUD_GRANT_MISSING (this company has not granted,
 * or has revoked, the behorighet).
 */
async function sendSkvRequest(
  auth: SkvAuth,
  method: string,
  path: string,
  body: unknown,
  options: SkvRequestOptions | undefined,
  trace: SkvCallTrace
): Promise<Response> {
  if (isDisabled()) {
    throw new SkatteverketAuthError(
      'Kopplingen till Skatteverket är tillfälligt avstängd. Kontakta supporten.',
      'ACCESS_DENIED'
    )
  }

  let accessToken: string
  if (auth.mode === 'user') {
    const valid = await getValidToken(auth.supabase, auth.userId, auth.companyId)
    accessToken = valid.accessToken
    trace.tokenVersion = valid.version
  } else {
    try {
      accessToken = await getSystemAccessToken()
    } catch (err) {
      throw new SkatteverketAuthError(
        err instanceof Error ? err.message : 'Systemtoken kunde inte hämtas.',
        'SYSTEM_AUTH_FAILED'
      )
    }
  }

  await enforceRateLimit()

  // Connector mode (self-host with GNUBOK_CONNECTOR_KEY and no own SKV
  // credentials): route through the hosted data proxy. The base URL only
  // selects the SERVICE segment (the proxy resolves the real upstream from
  // hosted's env); the user's SKV Bearer moves to the upstream-auth header,
  // the connector key becomes the proxy auth, and the gateway
  // Client_Id/Client_Secret are omitted entirely (the proxy adds Arcim's;
  // this instance has none, which is precisely why it is in connector mode).
  // System (CCG) auth is deliberately NOT brokered: background ombud reads
  // are a hosted-only feature and stay on the direct path, where a
  // credential-less self-host fails with SYSTEM_AUTH_FAILED.
  // The company id lets CONNECT_SKV_CANARY_COMPANIES route a few companies
  // through the connector while this installation still has own credentials
  // (hosted moving to Connect upstream by upstream); token refresh stays on
  // whichever path the installation as a whole is on.
  const connector = auth.mode === 'user' ? skatteverketConnectorMode(auth.companyId) : null
  const effectiveBase = options?.baseUrl || getApiBaseUrl()
  let url: string
  const headers: Record<string, string> = {}
  if (connector) {
    url = `${connector.baseUrl}/api/${baseUrlToService(effectiveBase)}${path}`
    // Bearer key and contract version; the user's token rides in its own header.
    Object.assign(headers, connectorHeaders({ key: connector.key }))
    headers[CONNECTOR_UPSTREAM_AUTH_HEADER] = `Bearer ${accessToken}`
  } else {
    // Fail closed on a plaintext base URL (accounted#21): the Bearer token,
    // the gateway Client_Secret and the filing itself ride in this request.
    // Covers every per-service base (moms, skattekonto, AGI, ombud), since
    // they all arrive here as effectiveBase.
    url = `${requireHttpsUrl(effectiveBase, 'Skatteverket API base URL (SKATTEVERKET_*_API_BASE_URL)')}${path}`
    headers['Authorization'] = `Bearer ${accessToken}`
    const gateway = apiGwCredentialsFor(auth)
    headers['Client_Id'] = gateway.clientId
    headers['Client_Secret'] = gateway.clientSecret
    trace.correlationId = crypto.randomUUID()
    headers['skv_client_correlation_id'] = trace.correlationId
  }
  // Ombudshantering lists Accept as a required header (406 otherwise); the
  // moms/skattekonto/AGI services never needed it, so it stays opt-in.
  if (options?.accept) headers['Accept'] = options.accept
  if (options?.clientSoftware) headers['external_client_software'] = options.clientSoftware

  // A body goes with Content-Type application/json unless the caller names
  // another type (AGI's POST /underlag passes its XML as a string body with
  // application/xml). A named contentType is sent even without a body:
  // Ombudshantering answers a GET, and AGI's lasUpp a POST, without it with
  // 400 "Required header 'Content-Type' not specified", while moms,
  // skattekonto and the rest of AGI never asked for it, and Skatteverket
  // warns that headers outside a service's list can block a call. So it
  // stays opt-in, like Accept.
  const contentType = options?.contentType ?? (body !== undefined ? 'application/json' : undefined)
  if (contentType) {
    headers['Content-Type'] = contentType
    if (connector) headers[CONNECTOR_UPSTREAM_CONTENT_TYPE_HEADER] = contentType
  }
  const serializedBody = body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body)

  trace.requestSizeBytes = serializedBody === undefined ? null : Buffer.byteLength(serializedBody, 'utf8')
  trace.sent = true
  // A caller that names its own limit gets it. Otherwise the Momsdeklaration
  // base is the one a call without a base of its own goes to (getApiBaseUrl);
  // every other service names its base.
  const timeoutMs =
    options?.timeoutMs ?? (effectiveBase === getApiBaseUrl() ? MOMSDEKLARATION_TIMEOUT_MS : SKV_TIMEOUT_MS)
  let response = await fetch(url, {
    method,
    headers,
    body: serializedBody,
    signal: AbortSignal.timeout(timeoutMs),
    // A 307/308 would resend the bearer and the gateway Client_Secret (or the
    // connector key) to the redirect target.
    redirect: 'error',
  })
  trace.status = response.status

  // Connector-layer refusals FIRST: a 4xx here can come from the broker
  // itself, not Skatteverket, and the SKV-shaped sniffing below would then
  // misdiagnose it (an empty connector 401 would tell the operator to check
  // SKATTEVERKET_APIGW_CLIENT_ID, which does not exist on their instance).
  // Bodies without a CONNECTOR_* code are upstream SKV responses passed
  // through the proxy: re-wrap and fall through to the normal mapping.
  if (connector && [400, 401, 403, 404, 429].includes(response.status)) {
    const text = await response.text().catch(() => '')
    const connectorCode = parseConnectorCode(text)
    if (connectorCode) {
      log.warn('connector broker rejected SKV call', {
        url,
        statusCode: response.status,
        code: connectorCode,
      })
      if (connectorCode === 'CONNECTOR_RATE_LIMITED') {
        throw new SkatteverketAuthError(
          'Skatteverket-connectorn är upptagen. Försök igen om en stund.',
          'RATE_LIMITED'
        )
      }
      if (connectorCode === 'CONNECTOR_NOT_OWNED') {
        // The hosted ledger no longer vouches for this token (rotated away
        // or revoked); only a fresh BankID consent recovers.
        throw new SkatteverketAuthError(
          'Sessionen har gått ut. Logga in med BankID igen.',
          'SESSION_EXPIRED'
        )
      }
      if (connectorCode === 'CONNECTOR_COMPANY_MISMATCH') {
        // The login was opened for another company than this call names (the
        // company's organisationsnummer changed after the login): a fresh
        // BankID login from this company binds it to the right one.
        throw new SkatteverketAuthError(
          'Inloggningen hos Skatteverket gäller ett annat organisationsnummer än bolagets. Logga in med BankID igen.',
          'SESSION_EXPIRED'
        )
      }
      if (connectorCode === 'CONNECTOR_COMPANY_DAILY_LIMIT') {
        throw new SkatteverketAuthError(
          getErrorEntry('CONNECTOR_COMPANY_DAILY_LIMIT')?.message_sv ?? 'Bolaget har använt dagens anrop. Försök igen i morgon.',
          'RATE_LIMITED'
        )
      }
      if (connectorCode === 'CONNECTOR_COMPANY_NOT_LISTED' || connectorCode === 'CONNECTOR_PERIOD_ENDED') {
        // The key does not cover the company, or its paid period is over:
        // said as it is, not as a wiring fault to look for in the instance.
        throw new SkatteverketAuthError(
          getErrorEntry(connectorCode)?.message_sv ?? `Connectorn nekade anropet (${connectorCode}).`,
          'ACCESS_DENIED'
        )
      }
      throw new SkatteverketAuthError(
        `Connectorn nekade anropet (${connectorCode}). Kontrollera instansens ` +
        'connector-nyckel (GNUBOK_CONNECTOR_KEY) och att abonnemanget omfattar ' +
        'Skatteverket. Se /api/connector/status för anslutningsläget.',
        'ACCESS_DENIED'
      )
    }
    response = new Response(text, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    })
  }

  // Handle Skatteverket-specific auth/throttle errors uniformly so callers
  // can catch a single error type rather than parsing status codes inline.
  if (response.status === 401) {
    // SKV returns 401 for two distinct reasons that need different remedies:
    //   1. Genuine token expiry / invalid bearer (user must re-auth)
    //   2. APIGW client lacks subscription for this API (developer portal fix):
    //      the bearer is valid but the gateway rejects the call.
    // Read the body and gateway-side headers so we can distinguish and
    // surface a useful message.
    const text = await response.text().catch(() => '')

    // WWW-Authenticate carries OAuth's machine-readable failure reason
    // (insufficient_scope / invalid_token). The x-skv-* / x-amzn-* / x-api-*
    // families are gateway-side hints SKV's APIGW emits when it rejects the
    // call before reaching the application: the body is often empty in
    // that case so the headers are the only signal.
    const wwwAuth = response.headers.get('WWW-Authenticate') ?? ''
    const skvHeaders: Record<string, string> = {}
    response.headers.forEach((v, k) => {
      const lk = k.toLowerCase()
      if (
        lk === 'www-authenticate' ||
        lk.startsWith('x-skv-') ||
        lk.startsWith('x-amzn-') ||
        lk.startsWith('x-api-')
      ) {
        skvHeaders[k] = v
      }
    })
    // Diagnostic detail (headers, body) belongs in server-side logs only,
    // not in user-facing error messages. The structured logger redacts
    // sensitive keys and we further cap body length and strip Bearer tokens
    // so the diagnostic is bounded. warn, not error: auth rejections are
    // expected states (expired sessions, stale scopes) and the thrown
    // SkatteverketAuthError below carries the signal to the caller.
    log.warn('401 from Skatteverket API', {
      url,
      ...requestDiagnostics(url, effectiveBase, connector !== null),
      statusCode: 401,
      authMode: auth.mode,
      body: safeBodyForLog(text),
      headers: skvHeaders,
    })

    // Skatteverket failing inside, not a verdict on the credential: handed on
    // as its service down (503), in both auth modes, so every caller words it
    // as Skatteverket's own fault (isSkvInternalErrorBody). A 503, not a 500:
    // the filing doors keep an approved operation pending on a 502/503/504
    // and consume it on a 500, and this answer came to every call for hours,
    // so it is cured by waiting. A challenge that names an OAuth error
    // (insufficient_scope, invalid_token) is about the token whatever the
    // body says, and keeps its verdict below, as does the explicit
    // Client-ID-Enforcement challenge (isApigwClientRefusalResponse). The
    // audit row keeps the 401 Skatteverket sent (trace.status).
    if (
      isSkvInternalErrorBody(text) &&
      !/\berror\s*=/i.test(wwwAuth) &&
      !/client-id-enforcement/i.test(wwwAuth)
    ) {
      return new Response(text, { status: 503, statusText: 'Service Unavailable', headers: response.headers })
    }

    // The gateway refusing the APIGW client is decided before any bearer is
    // evaluated, so it is the same verdict in both auth modes.
    const clientRefused = isApigwClientRefusalResponse(text, wwwAuth)

    if (auth.mode === 'system') {
      // A rejected system token is a run-level credential problem (cert,
      // token endpoint, APIGW subscription): drop the cache so the next
      // call mints fresh, and never touch the user token table from here.
      invalidateSystemToken()
      throw new SkatteverketAuthError(
        'Skatteverket avvisade systemautentiseringen. Kontrollera certifikatet ' +
        'och APIGW-prenumerationerna för systemklienten (SKATTEVERKET_SYSTEM_APIGW_CLIENT_ID).',
        'SYSTEM_AUTH_FAILED',
        clientRefused ? 'APIGW_CLIENT_REFUSED' : undefined
      )
    }

    if (clientRefused) {
      throw new SkatteverketAuthError(
        apigwClientMessage(url, connector ? connector.baseUrl : null),
        'ACCESS_DENIED',
        'APIGW_CLIENT_REFUSED'
      )
    }

    const lower = text.toLowerCase()

    // Gateway signature first, mirroring the 403 path. MuleSoft can pair its
    // contract-enforcement body with an OAuth-shaped challenge header, and the
    // scope branch below would then claim a token problem that reconnecting
    // cannot fix: SESSION_EXPIRED and MISSING_SCOPE are both reconsent codes,
    // so either verdict re-arms the banner the user just tried to clear.
    if (isApigwScopeContractError(text)) {
      throw new SkatteverketAuthError(
        connector ? connectorGatewayMessage(url, connector.baseUrl) : apigwOrScopeMessage(url),
        'ACCESS_DENIED'
      )
    }

    // OAuth's standard insufficient_scope marker. SKV sometimes emits this
    // as 401 (rather than 403) when the AGI APIGW evaluates scope before
    // the application sees the token. The remedy is the same as MISSING_SCOPE:
    // disconnect + reconnect to mint a token covering the AGI scope.
    const wwwLower = wwwAuth.toLowerCase()
    if (
      wwwLower.includes('insufficient_scope') ||
      wwwLower.includes('invalid_scope')
    ) {
      throw new SkatteverketAuthError(
        'Anslutningen till Skatteverket saknar nödvändig behörighet för denna ' +
        'tjänst. Koppla från och anslut igen via Inställningar → Källor → Skatteverket ' +
        'för att förnya tokenen med rätt scope.',
        'MISSING_SCOPE'
      )
    }

    // SKV explicitly declares the token revoked. Body shape observed in
    // production: { "error": "Token has been revoked." } with a generic
    // `Bearer realm="OAuth2 Client Realm"` challenge header. This is a
    // terminal state: the bearer will never come back to life, regardless
    // of refresh attempts (refresh_token from the same family is also dead).
    // Auto-clear the local row so /status stops claiming we're connected
    // and the next interaction forces a clean reconnect. We swallow any
    // delete error: even if cleanup fails we still want to surface the
    // primary auth error to the user.
    if (lower.includes('revoked') || lower.includes('token has been revoked')) {
      try {
        // Only the stored token this call went out with: one another process
        // stored meanwhile (a refresh) is not the token Skatteverket refused.
        await deleteTokens(auth.supabase, auth.userId, auth.companyId, trace.tokenVersion?.rowId)
      } catch (cleanupErr) {
        log.error('failed to clear revoked token row', cleanupErr as Error, { userId: auth.userId })
      }
      throw new SkatteverketAuthError(
        'Skatteverket har återkallat anslutningen. Detta händer t.ex. om ' +
        'BankID-sessionen avslutats eller om en ny anslutning gjorts från ' +
        'en annan enhet. Anslut igen med BankID för att fortsätta.',
        'TOKEN_REVOKED'
      )
    }

    // APIGW subscription / client-credential problems: the gateway responds
    // before the bearer is ever evaluated. The user reconnecting won't help
    // here: it's an Utvecklarportalen / APIGW configuration issue.
    // (the APIGW scope-contract body is already handled above)
    const looksLikeApigwIssue =
      lower.includes('client_id') ||
      lower.includes('client id') ||
      lower.includes('subscription') ||
      lower.includes('not subscribed') ||
      lower.includes('apigw') ||
      lower.includes('api key') ||
      lower.includes('consumer')
    if (looksLikeApigwIssue) {
      // Named the subscription outright: unlike the scope-contract body above,
      // these shapes (client_id, consumer, subscription) point at the gateway
      // client alone, so the message must not muddy it with the scope story.
      // Connector mode: the gateway client is the broker's, not the instance's.
      throw new SkatteverketAuthError(
        apigwClientMessage(url, connector ? connector.baseUrl : null),
        'ACCESS_DENIED'
      )
    }

    // (B) Empty 401 with no diagnostic header → almost always a gateway/
    // subscription issue rather than a real session expiry. We refreshed
    // the local bearer immediately above, so an empty body with no
    // WWW-Authenticate means SKV's APIGW rejected the call before it
    // reached the application: typically because the APIGW client isn't
    // subscribed to the API at the URL we just hit. Telling the user to
    // "log in again" sends them down a dead end; be explicit about the
    // likely fix instead.
    if (!text) {
      if (connector) {
        throw new SkatteverketAuthError(connectorGatewayMessage(url, connector.baseUrl), 'ACCESS_DENIED')
      }
      const apiHint = apiHintFromUrl(url)
      throw new SkatteverketAuthError(
        'Skatteverkets API-gateway nekade anropet utan motivering. ' +
        'Trolig orsak: APIGW-klienten (SKATTEVERKET_APIGW_CLIENT_ID) har ' +
        `inte prenumeration på tjänsten "${apiHint}" i Utvecklarportalen, ` +
        'eller den lagrade tokenen saknar rätt scope. Kontrollera ' +
        'prenumerationen, koppla annars bort och anslut igen via ' +
        'Inställningar → Källor → Skatteverket.',
        'ACCESS_DENIED'
      )
    }

    throw new SkatteverketAuthError(
      'Sessionen har gått ut. Logga in med BankID igen.',
      'SESSION_EXPIRED'
    )
  }

  if (response.status === 403) {
    const text = await response.text().catch(() => '')
    // Same diagnostic-vs-user-message split as the 401 path: log the body
    // server-side, surface only the actionable Swedish guidance.
    log.warn('403 from Skatteverket API', {
      url,
      ...requestDiagnostics(url, effectiveBase, connector !== null),
      statusCode: 403,
      authMode: auth.mode,
      body: safeBodyForLog(text),
    })

    if (auth.mode === 'system') {
      // Both cases are run-level configuration problems (SYSTEM_AUTH_FAILED),
      // but they are fixed with different knobs, so the message must not
      // point at the scope list when the gateway is what refused.
      if (isApigwScopeContractError(text)) {
        throw new SkatteverketAuthError(
          'Skatteverket nekade systemanropet till tjänsten ' +
          `"${apiHintFromUrl(url)}": antingen saknar APIGW-klienten ` +
          '(SKATTEVERKET_APIGW_CLIENT_ID) prenumeration på tjänsten, eller så ' +
          'täcker inte SKATTEVERKET_SYSTEM_SCOPES det scope tjänsten kräver.',
          'SYSTEM_AUTH_FAILED'
        )
      }
      if (isTokenScopeRejection(text)) {
        throw new SkatteverketAuthError(
          'Systemtokenens scope räcker inte för den här tjänsten. Kontrollera ' +
          'SKATTEVERKET_SYSTEM_SCOPES mot tjänstens krav.',
          'SYSTEM_AUTH_FAILED'
        )
      }
      // With valid system credentials, a 403 means this company has not
      // granted (or has revoked) the behorighet for Accounted's org number.
      // Company-level: the caller downgrades the connection row, other
      // companies in the same run are unaffected.
      throw new SkatteverketAuthError(
        'Företaget har inte gett Accounted behörighet hos Skatteverket, ' +
        'eller så har behörigheten återkallats i Ombud och behörigheter.',
        'OMBUD_GRANT_MISSING'
      )
    }
    // Gateway scope enforcement, checked first: the body wears token-scope
    // wording but names neither cause, so it must not reach
    // isTokenScopeRejection below. ACCESS_DENIED is deliberately not in
    // RECONSENT_ERROR_CODES (#1155): a reconnect is only the fix once the
    // scope actually exists, so it can never be automatic.
    if (isApigwScopeContractError(text)) {
      throw new SkatteverketAuthError(
        connector ? connectorGatewayMessage(url, connector.baseUrl) : apigwOrScopeMessage(url),
        'ACCESS_DENIED'
      )
    }
    // Missing scope on the access token: fires when an existing connection
    // pre-dates an extension that needed a new scope (the AGI/`agd` rollout
    // is the canonical example). The user has to disconnect + reconnect to
    // re-issue a token with the broader scope set; we want to say so
    // explicitly instead of letting it surface as a generic 403.
    // Body shape per SKV's AGI service description (Tjänstebeskrivning v1.7
    // §4.1.2.2): { "error": "invalid_scope", "description": "The required
    // scope agd has been requested for that access token." }
    if (isTokenScopeRejection(text)) {
      throw new SkatteverketAuthError(
        'Anslutningen till Skatteverket saknar nödvändig behörighet för denna ' +
        'tjänst. Koppla från och anslut igen via Inställningar → Källor → Skatteverket ' +
        'för att förnya tokenen med rätt scope.',
        'MISSING_SCOPE'
      )
    }
    // Behörighet saknas: user is authenticated but not authorized for this
    // company. The skattekonto API says it as felkod 6 "Auktorisation saknas"
    // (prod, B07): the consenting person lacks Skatteverket's authorization
    // for this company, which only that person or the company can change.
    if (text.includes('Behörighet') || text.includes('behörighet') || /auktorisation saknas/i.test(text)) {
      throw new SkatteverketAuthError(
        'Du har inte behörighet att agera för det här företaget hos Skatteverket. ' +
        'Kontrollera att du är registrerad som firmatecknare eller deklarationsombud.',
        'BEHORIGHET_SAKNAS'
      )
    }
    // A 403 whose body names no cause the branches above know: the
    // Inkomstdeklaration 2-4 API answers every refusal { "message":
    // "Forbidden" } (Tjänstebeskrivning v1.04 avsnitt 5.7). The detail lets
    // a service that knows what its own 403 means say it.
    throw new SkatteverketAuthError(
      'Åtkomst nekad av Skatteverket (403). Kontakta supporten om felet kvarstår.',
      'ACCESS_DENIED',
      'FORBIDDEN_UNEXPLAINED'
    )
  }

  if (response.status === 429) {
    // The 4 req/sec local rate limiter should normally prevent this; a 429
    // here implies the per-consumer gateway quota was exceeded. The wait
    // Skatteverket names goes to skvRequestWithAuth, which sends a read once
    // more; a caller gets the generic Swedish message.
    const retryAfterSeconds = parseRetryAfterSeconds(response.headers.get('Retry-After'))
    trace.throttled = { retryAfterSeconds }
    log.warn('429 from Skatteverket API', {
      ...requestDiagnostics(url, effectiveBase, connector !== null),
      method,
      statusCode: 429,
      authMode: auth.mode,
      retryAfterSeconds,
    })
    throw new SkatteverketAuthError(
      'Skatteverket är överbelastat eller har strypt anropen. Försök igen om en stund.',
      'RATE_LIMITED'
    )
  }

  return response
}

/**
 * Structured error for Skatteverket auth/access/throttle issues.
 * The `code` field helps the frontend show appropriate UI.
 *
 * Codes:
 *   NOT_CONNECTED      : no tokens stored; user needs to run BankID flow
 *   SESSION_EXPIRED    : 401 from SKV; refresh exhausted or token rejected
 *   REFRESH_EXHAUSTED  : refresh count hit cap (10) before user re-auth
 *   TOKEN_REVOKED      : 401 with "Token has been revoked." body; SKV killed
 *                        the bearer (BankID session ended, parallel connect
 *                        from another device, or auth-code reuse). Local row
 *                        is auto-cleared; user must reconnect with BankID.
 *   BEHORIGHET_SAKNAS  : 403 with "Behörighet" body; user not authorized
 *                        for this company at SKV (firmatecknare / ombud)
 *   MISSING_SCOPE      : 403 with "invalid_scope" body; the stored token
 *                        was issued before the required scope existed.
 *                        User must disconnect + reconnect. NOT emitted for
 *                        the APIGW's "The required scopes are not authorized"
 *                        contract error: that is our subscription gap, and
 *                        treating it as a token problem made every reconnect
 *                        re-flag the row (#1155).
 *   ACCESS_DENIED      : generic 403, and the APIGW contract error above
 *   RATE_LIMITED       : 429 from SKV API gateway
 *   TOKEN_CORRUPTED    : stored tokens cannot be decrypted (key rotated
 *                        or row tampered with); user must reconnect
 *   SYSTEM_AUTH_FAILED : system (CCG) credential problem: token could not
 *                        be minted, was rejected, or lacks scope. Run-level:
 *                        affects every company, fix is configuration-side.
 *   OMBUD_GRANT_MISSING: 403 on a system-mode call: this company has not
 *                        granted (or has revoked) Accounted's behorighet at
 *                        Skatteverket. Company-level.
 */
export class SkatteverketAuthError extends Error {
  constructor(
    message: string,
    public readonly code:
      | 'NOT_CONNECTED'
      | 'SESSION_EXPIRED'
      | 'REFRESH_EXHAUSTED'
      | 'TOKEN_REVOKED'
      | 'BEHORIGHET_SAKNAS'
      | 'MISSING_SCOPE'
      | 'ACCESS_DENIED'
      | 'RATE_LIMITED'
      | 'TOKEN_CORRUPTED'
      | 'SYSTEM_AUTH_FAILED'
      | 'OMBUD_GRANT_MISSING',
    /**
     * Narrows a code whose blast radius callers must know. APIGW_CLIENT_REFUSED:
     * the gateway refused the APIGW client itself (see
     * isApigwClientRefusalResponse), an installation-level state no connection
     * can change. FORBIDDEN_UNEXPLAINED: a user-mode 403 whose body named no
     * cause the transport knows, which a service client may word as what its
     * own 403 means. SCOPE_NOT_GRANTED: the stored token lacks the scope of the
     * one API asked, and still works for the others (income-tax-client.ts), so
     * connecting again may help and no cron asks for it. Kept off `code` on
     * purpose: every existing consumer of ACCESS_DENIED / SYSTEM_AUTH_FAILED
     * (error map, MCP, v1 API) stays correct.
     */
    public readonly detail?: 'APIGW_CLIENT_REFUSED' | 'FORBIDDEN_UNEXPLAINED' | 'SCOPE_NOT_GRANTED'
  ) {
    super(message)
    this.name = 'SkatteverketAuthError'
  }

  /**
   * The stored personal token a verdict is about, set on every error of a
   * user-mode call: whose it is, and which stored version (the token a
   * refresh was refused for, or the one the call went out with). A caller
   * flags that user's row with markNeedsReconsent only while the row is
   * still that token, so a verdict about a token another process replaced
   * meanwhile, or that a new BankID consent replaced, cannot flag the live
   * one. No version only when the call failed before a token was read (no
   * row at all).
   */
  tokenRow?: { userId: string; version?: StoredTokenVersion }
}

/** True when `err` is Skatteverket's gateway refusing the APIGW client itself. */
export function isApigwClientRefusal(err: unknown): err is SkatteverketAuthError {
  return err instanceof SkatteverketAuthError && err.detail === 'APIGW_CLIENT_REFUSED'
}

/**
 * Causes of a failed fetch that waiting does not cure: a fault on our side or
 * in configuration (a mistyped base URL, a gateway that redirects, a
 * certificate the runtime refuses), not an outage. Read from the cause the
 * runtime attaches to its TypeError('fetch failed'): `cause.code` where it
 * has one, otherwise the cause's message (a refused redirect has no code).
 */
const FETCH_FAULT_CODES = new Set([
  'ENOTFOUND',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'ERR_TLS_CERT_ALTNAME_INVALID',
])
const FETCH_FAULT_MESSAGES = new Set(['unexpected redirect'])

/**
 * The cause of a failed fetch when it is one that waiting does not cure
 * (FETCH_FAULT_CODES, any CERT_* code), as the runtime states it; null for
 * anything else, including a failed fetch whose cause is unknown or missing.
 */
function skvFetchFault(err: unknown): string | null {
  if (!(err instanceof TypeError && err.message === 'fetch failed')) return null
  const cause = err.cause as { code?: unknown; message?: unknown } | null | undefined
  const code = typeof cause?.code === 'string' ? cause.code : null
  if (code !== null && (FETCH_FAULT_CODES.has(code) || code.startsWith('CERT_'))) return code
  const message = typeof cause?.message === 'string' ? cause.message : null
  if (message !== null && FETCH_FAULT_MESSAGES.has(message)) return message
  return null
}

/**
 * The error the transport throws for a failed fetch skvFetchFault names: the
 * cause in the message (logs, the audit row, the agent's error), the
 * platform's error as `cause`, and one error-level log line. The platform's
 * "fetch failed" would otherwise read as a transient failure to every reader
 * that matches the words. Anything else is returned as it was raised.
 */
function withFetchFaultNamed(err: unknown, audit: SkvAudit): unknown {
  const fault = skvFetchFault(err)
  if (fault === null) return err
  const endpoint = 'unaudited' in audit ? audit.operation : audit.endpoint
  log.error('Skatteverket call failed without an answer, for a cause waiting does not cure', { endpoint, cause: fault })
  return new Error(
    `Skatteverket call failed without an answer (${fault}): check the Skatteverket base URL and the network path to it.`,
    { cause: err },
  )
}

/**
 * The one answer every door gives when Skatteverket did not answer: the
 * registry entry SKATTEVERKET_UNAVAILABLE (status, retryable, the Swedish
 * sentence, the English one and the next step). The MCP tools, the v1 read,
 * the approval of a momsdeklaration or an AGI and the extension's dashboard
 * routes all read it here.
 */
export interface SkvUnavailableAnswer {
  code: 'SKATTEVERKET_UNAVAILABLE'
  httpStatus: number
  retryable: boolean
  messageSv: string
  messageEn: string
  remediation?: StructuredErrorRemediation
}

const SKV_UNAVAILABLE_CODE = 'SKATTEVERKET_UNAVAILABLE'

export function skvUnavailableAnswer(): SkvUnavailableAnswer {
  const entry = getErrorEntry(SKV_UNAVAILABLE_CODE)
  if (!entry) throw new Error(`${SKV_UNAVAILABLE_CODE} is missing from the structured-errors registry`)
  return {
    code: SKV_UNAVAILABLE_CODE,
    httpStatus: entry.httpStatus,
    retryable: entry.retryable === true,
    messageSv: entry.message_sv,
    messageEn: entry.message_en,
    ...(entry.remediation ? { remediation: entry.remediation } : {}),
  }
}

/**
 * What the transport throws when Skatteverket gave no answer: the call's
 * timeout ran out, or no connection. The platform's error is its `cause`;
 * `code` is the registry code, so a door with no branch of its own for it
 * (getStructuredError) still answers SKATTEVERKET_UNAVAILABLE.
 */
export class SkatteverketUnavailableError extends Error {
  readonly code = SKV_UNAVAILABLE_CODE

  constructor(cause: unknown) {
    super(skvUnavailableAnswer().messageEn, { cause })
    this.name = 'SkatteverketUnavailableError'
  }
}

/**
 * The platform's own errors for no answer at all: the timeout's
 * DOMException, or undici's "fetch failed" for a cause that waiting can cure
 * (a connection refused or reset, a lookup that did not answer) or one the
 * runtime does not state. A failed fetch skvFetchFault names is a fault, not
 * this.
 */
function platformGaveNoAnswer(err: unknown): boolean {
  if (isTimeoutError(err)) return true
  return err instanceof TypeError && err.message === 'fetch failed' && skvFetchFault(err) === null
}

/**
 * The transport's conversion of a failed call: a platform no-answer becomes
 * SkatteverketUnavailableError; anything else is returned as it was raised.
 */
export function asSkvUnavailable(err: unknown): unknown {
  return platformGaveNoAnswer(err) ? new SkatteverketUnavailableError(err) : err
}

/**
 * Whether a failed Skatteverket call got no answer at all, the one test every
 * door that words a failure asks.
 */
export function skvUnreachable(err: unknown): err is SkatteverketUnavailableError {
  return err instanceof SkatteverketUnavailableError
}
