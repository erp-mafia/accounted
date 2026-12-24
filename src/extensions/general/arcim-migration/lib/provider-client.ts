/**
 * Direct provider client: replaces arcim-client.ts.
 *
 * Instead of making HTTP calls to the Arcim Sync gateway, this module
 * performs consent/OTC operations directly against Supabase and delegates
 * data fetching to the provider clients in lib/providers/.
 */

import { randomBytes } from 'node:crypto'
import { createServiceClient } from '@/lib/supabase/server'
import type { ProviderName } from '@/lib/providers/types'
import { getOAuthConfig } from '@/lib/providers/oauth-config'
import {
  buildFortnoxAuthUrl,
  fortnoxConsentScopes,
} from '@/lib/providers/fortnox/oauth'
import { exchangeFortnoxCode } from '@/lib/providers/fortnox/oauth'
import { buildVismaAuthUrl, exchangeVismaCode } from '@/lib/providers/visma/oauth'
import { refreshBjornLundenToken } from '@/lib/providers/bjornlunden/oauth'
import {
  BjornLundenClient,
  BjornLundenApiError,
  bjornLundenErrorSummary,
  isBjornLundenScopeError,
} from '@/lib/providers/bjornlunden/client'
import { exchangeBrioxCode } from '@/lib/providers/briox/oauth'
import { BrioxApiError } from '@/lib/providers/briox/client'
import {
  BokioClient,
  BokioApiError,
  bokioErrorCode,
  isBokioPricePlanError,
  normalizeBokioAccessToken,
} from '@/lib/providers/bokio/client'
import { WintClient, WintApiError, wintAppCredential } from '@/lib/providers/wint/client'
import { normalizeOrgNumber, orgNumberKey } from '@/lib/invariants/org-number'
import { isUuid } from '@/lib/invariants/uuid'
import { checkSourceOrgNumber } from '@/lib/company/org-number'
import { fetchCompanyInfoDirect } from '@/lib/providers/provider-data-fetcher'
import { resolveConsent as resolveConsentForIdentity } from '@/lib/providers/resolve-consent'
import { saveConsentTokens } from '@/lib/providers/consent-tokens'
import { classifyProviderError, subscriptionRefusal } from '@/lib/providers/with-provider-call'
import { credentialUnread } from '@/lib/auth/credential-unread'
import { dbError } from '@/lib/errors/db-error'
import { isOutage } from '@/lib/errors/outage'
import type { CompanyInformationDto } from '@/lib/providers/dto'
import { createLogger } from '@/lib/logger'
import type { ConsentRecord, OtcResponse } from '../types'
import { decryptHandoffValue, encryptHandoffValue } from './handoff-crypto'
import { resumeBokioSupplierCompletion } from './complete-bokio-supplier-invoices'

const log = createLogger('extensions/arcim-migration/provider-client')

// Singleton (holds the rate limiter): used to validate BL User-Keys at submit
const bjornLundenClient = new BjornLundenClient()

// Singleton (holds the rate limiter): used to verify Bokio company identity
const bokioClient = new BokioClient()

// Singleton (holds the rate limiter): used to verify the WINT app credential at submit
const wintClient = new WintClient()

/**
 * Thrown by submitProviderToken when the provider actively rejects the
 * submitted credentials (as opposed to a transient failure). The route maps
 * this to the PROVIDER_TOKEN_INVALID structured error so the wizard can tell
 * the user to re-check what they pasted.
 */
export class ProviderTokenInvalidError extends Error {
  constructor(
    message: string,
    public readonly kind:
      | 'credentials'
      | 'company-not-found'
      // BL: stopped on BL's side, where our integration holds no scope for
      // the key. Nothing the user sends again can change that.
      | 'connection-refused'
      // BL: no company could be bound to the User-Key at all.
      | 'company-key-not-found'
      // Bokio: the company's price plan has no API access (Basic, or an
      // expired plan). The token can be fine; the fix is the plan.
      | 'plan-no-api'
      // Bokio: what was pasted as the company id holds no GUID, so Bokio
      // can never find a company by it.
      | 'company-id-invalid'
      // WINT: what was pasted as the API key holds no UUID (a typo, or the
      // account's password), so WINT can never accept it.
      | 'api-key-invalid' = 'credentials',
  ) {
    super(message)
    this.name = 'ProviderTokenInvalidError'
  }
}

/**
 * Thrown when a consent does not exist OR does not belong to the caller's
 * company. The two cases are deliberately indistinguishable so a caller
 * cannot probe whether other tenants' consent IDs exist. The route maps this
 * to PROVIDER_CONSENT_NOT_FOUND (404). Never thrown for a read that failed:
 * nobody asks again after this answer.
 */
export class ConsentNotFoundError extends Error {
  constructor() {
    super('Consent not found')
    this.name = 'ConsentNotFoundError'
  }
}

/**
 * Thrown when the credentials are valid but open a company whose org number is
 * not the one being imported into. Reported as PROVIDER_COMPANY_MISMATCH (422).
 *
 * The failure this prevents is silent and expensive: a token that works plus a
 * company id for the wrong company imports a FOREIGN legal entity's customers,
 * suppliers and invoices into this ledger. Nothing errors, so the first signal
 * is the user noticing their books are full of a stranger's data. Both org
 * numbers and the opened company's name are carried on the error so the
 * message can name them (./company-mismatch-message).
 */
export class ProviderCompanyMismatchError extends Error {
  constructor(
    public readonly expectedOrgNumber: string,
    public readonly actualOrgNumber: string,
    public readonly actualCompanyName: string | null,
  ) {
    super(
      `Provider company mismatch: credentials open ${actualOrgNumber}, ` +
      `but the target company is ${expectedOrgNumber}`,
    )
    this.name = 'ProviderCompanyMismatchError'
  }
}

// Re-export data fetching functions from the provider layer
export { resolveConsent } from '@/lib/providers/resolve-consent'
export { fetchCompanyInfoDirect, fetchAccountingAccountsDirect } from '@/lib/providers/provider-data-fetcher'

// ── Consent lifecycle (direct Supabase) ─────────────────────────────

export async function createConsent(
  companyId: string,
  provider: ProviderName,
  name: string,
  orgNumber?: string,
  companyName?: string,
): Promise<ConsentRecord> {
  const supabase = createServiceClient()

  const { data, error } = await supabase
    .from('provider_consents')
    .insert({
      company_id: companyId,
      name,
      provider,
      org_number: orgNumber,
      company_name: companyName,
      status: 0, // Created
    })
    .select('*')
    .single()

  if (error || !data) {
    throw new Error(`Failed to create consent: ${error?.message}`)
  }

  return {
    id: data.id,
    name: data.name,
    provider: data.provider as ProviderName,
    status: data.status,
    orgNumber: data.org_number,
    companyName: data.company_name,
  }
}

export async function listConsents(companyId: string): Promise<ConsentRecord[]> {
  const supabase = createServiceClient()

  const { data, error } = await supabase
    .from('provider_consents')
    .select('*')
    .eq('company_id', companyId)
    .in('status', [0, 1]) // Created or Accepted
    .order('created_at', { ascending: false })

  if (error) {
    throw new Error(`Failed to list consents: ${error.message}`)
  }

  return (data ?? []).map(d => ({
    id: d.id,
    name: d.name,
    provider: d.provider as ProviderName,
    status: d.status,
    orgNumber: d.org_number,
    companyName: d.company_name,
    createdAt: d.created_at,
    updatedAt: d.updated_at,
  }))
}

/**
 * Read a consent, scoped to the company that owns it.
 *
 * `ownerCompanyId` is mandatory: this module runs on the service client, which
 * bypasses RLS, so the predicate below is the only tenant boundary. Without it
 * any authenticated user could pass a foreign consent id and read back its
 * status/provider/company name, i.e. a cross-tenant existence oracle. A consent
 * that exists but belongs to another company throws the same
 * ConsentNotFoundError as one that does not exist. Mirrors the guard in
 * submitProviderToken() and resolveConsent().
 */
export async function getConsent(
  consentId: string,
  ownerCompanyId: string,
): Promise<ConsentRecord> {
  const supabase = createServiceClient()

  const { data, error } = await supabase
    .from('provider_consents')
    .select('*')
    .eq('id', consentId)
    .eq('company_id', ownerCompanyId)
    .maybeSingle()

  // 22P02: an id that is no id names no consent.
  if (error && error.code !== '22P02') throw dbError(error, 'The provider connection could not be read')
  if (!data) {
    throw new ConsentNotFoundError()
  }

  return {
    id: data.id,
    name: data.name,
    provider: data.provider as ProviderName,
    status: data.status,
    orgNumber: data.org_number,
    companyName: data.company_name,
  }
}

export async function deleteConsent(consentId: string): Promise<void> {
  const supabase = createServiceClient()

  // Delete tokens first (cascade should handle this, but be explicit)
  await supabase.from('provider_consent_tokens').delete().eq('consent_id', consentId)
  await supabase.from('provider_otc').delete().eq('consent_id', consentId)

  const { error } = await supabase
    .from('provider_consents')
    .delete()
    .eq('id', consentId)

  if (error) {
    throw new Error(`Failed to delete consent: ${error.message}`)
  }
}

/**
 * Mint a one-time code bound to a consent.
 *
 * The code doubles as the OAuth `state` parameter: it is an opaque random
 * identifier for a server-written row, and the callback resolves the consent
 * from that row rather than from anything the browser carried. 32 random bytes
 * (not the previous 16 hex chars of a UUID) because this value is now the only
 * thing standing between an attacker and binding their provider account to
 * someone else's consent.
 *
 * Default lifetime is 10 minutes: the state only has to survive the redirect
 * to the provider's login page and back. OAuth guidance puts state/OTC
 * lifetimes at 5-10 minutes; every extra minute widens the window in which a
 * leaked or phished state can still be consumed.
 *
 * `initiatedByUserId` is the user who clicked connect. The row remembers it so
 * the callback can insist that the SAME user's browser session completes the
 * flow: the state proves the callback belongs to a flow we started, not that
 * the person finishing it is the person who started it.
 */
export async function generateOtc(
  consentId: string,
  initiatedByUserId: string,
  origin: string | null = null,
  expiresInMinutes: number = 10,
): Promise<OtcResponse> {
  const supabase = createServiceClient()

  const code = randomBytes(32).toString('base64url')
  const expiresAt = new Date(Date.now() + expiresInMinutes * 60 * 1000).toISOString()

  const { error } = await supabase
    .from('provider_otc')
    .insert({
      code,
      consent_id: consentId,
      user_id: initiatedByUserId,
      origin,
      expires_at: expiresAt,
    })

  if (error) {
    throw new Error(`Failed to generate OTC: ${error.message}`)
  }

  return { code, consentId, expiresAt }
}

/** What a live OAuth `state` row resolves to: the flow the callback belongs to. */
type ResolvedOAuthState = {
  consentId: string
  provider: ProviderName
  /** The Accounted company that owns the consent (read server-side, never from the callback). */
  companyId: string
  userId: string | null
  origin: string | null
}

/**
 * The state is spent, or the handoff row deleted, by the time its consent is
 * read. So a read that failed has the same way on as a consent that is gone,
 * start the connect again, and only the log tells them apart.
 */
function warnConsentUnread(consentId: unknown, error: { code?: string; message: string }): void {
  log.warn('the consent behind a provider login could not be read; the login is refused', {
    consentId,
    pgCode: error.code || null,
    reason: error.message,
  })
}

/**
 * Resolve a matched provider_otc state row to the flow it was minted for. The
 * one definition behind consumeOAuthState and peekOAuthState: the provider and
 * the owning company are read from the consent row (written server-side at
 * connect time), never from the callback query string.
 */
async function resolveOAuthStateRow(
  supabase: ReturnType<typeof createServiceClient>,
  row: { consent_id: string; user_id: unknown; origin: unknown },
): Promise<ResolvedOAuthState | null> {
  const { data: consent, error } = await supabase
    .from('provider_consents')
    .select('provider, company_id')
    .eq('id', row.consent_id)
    .maybeSingle()

  if (error) warnConsentUnread(row.consent_id, error)
  if (!consent?.provider || !consent.company_id) {
    return null
  }

  return {
    consentId: row.consent_id,
    provider: consent.provider as ProviderName,
    companyId: consent.company_id as string,
    userId: typeof row.user_id === 'string' ? row.user_id : null,
    origin: typeof row.origin === 'string' ? row.origin : null,
  }
}

/**
 * Atomically consume an OAuth `state` token and resolve what it was minted for.
 *
 * Called for a callback that carries a code. A provider error without a code
 * (the user pressed cancel) exchanges nothing and reads the row with
 * peekOAuthState instead, so a cancel leaves the state unspent.
 *
 * The single UPDATE is the entire check: `used_at IS NULL` and
 * `expires_at > now` sit in the WHERE clause, so a replayed callback loses the
 * row-lock race (under READ COMMITTED the second statement re-evaluates the
 * predicate after the first commits, matches nothing, and updates 0 rows).
 * There is no read-then-write window to exploit.
 *
 * The provider is read from the consent row (written server-side at connect
 * time), never from the callback query string.
 *
 * Returns null for every failure mode: unknown/forged state, expired state,
 * already-consumed state, deleted consent. Callers must not distinguish them,
 * that distinction is exactly the oracle this function exists to remove.
 *
 * `userId` is the initiator recorded at generateOtc time (null only for rows
 * minted before provider_otc.user_id existed). The callback compares it to the
 * completing browser's session before exchanging the code.
 */
export async function consumeOAuthState(
  state: string,
): Promise<ResolvedOAuthState | null> {
  const supabase = createServiceClient()
  const now = new Date().toISOString()

  const { data: consumed, error } = await supabase
    .from('provider_otc')
    .update({ used_at: now })
    .eq('code', state)
    .is('used_at', null)
    .is('provider_code', null)
    .is('provider_error', null)
    .gt('expires_at', now)
    .select('consent_id, user_id, origin')
    .maybeSingle()

  if (error || !consumed?.consent_id) {
    return null
  }

  return resolveOAuthStateRow(supabase, consumed)
}

/**
 * Resolve an OAuth `state` token WITHOUT spending it: the same row under the
 * same predicates as consumeOAuthState (unused, not a handoff row, unexpired),
 * read with a SELECT instead of the UPDATE.
 *
 * For a callback that carries a provider error and no code. Nothing is
 * exchanged on that path, so there is no replay to lose a race against, and
 * spending the state there cost real connections: a second delivery of the
 * same cancelled callback was answered with the session error instead of the
 * cancel sentence, and a user who cancelled, went Back at the provider and
 * approved came home with a code for a state the cancel had already used.
 *
 * A callback with a code must keep using consumeOAuthState: the state stays
 * one-time for the token exchange.
 *
 * Returns null for every failure mode, exactly like consumeOAuthState, and
 * callers must not distinguish them either.
 */
export async function peekOAuthState(
  state: string,
): Promise<ResolvedOAuthState | null> {
  const supabase = createServiceClient()

  const { data: row, error } = await supabase
    .from('provider_otc')
    .select('consent_id, user_id, origin')
    .eq('code', state)
    .is('used_at', null)
    .is('provider_code', null)
    .is('provider_error', null)
    .gt('expires_at', new Date().toISOString())
    .maybeSingle()

  if (error || !row?.consent_id) {
    return null
  }

  return resolveOAuthStateRow(supabase, row)
}

/**
 * Move the logins still open on `fromConsentIds` (states a callback can still
 * use, under the same predicates as consumeOAuthState and peekOAuthState:
 * unused, not a handoff row, unexpired) onto `toConsentId`. POST /connect
 * calls it before deleting the earlier attempts of the same company and
 * provider, so a login window left open from an earlier click finishes on the
 * new attempt instead of coming back to a deleted state. Each state keeps its
 * initiator and origin; only the consent it resolves to changes, within one
 * company.
 *
 * A failed move logs and answers 0: /connect then cleans up as it did before,
 * which costs the open window, never the new connect.
 */
export async function moveOpenLogins(fromConsentIds: string[], toConsentId: string): Promise<number> {
  if (fromConsentIds.length === 0) return 0
  const { data, error } = await createServiceClient()
    .from('provider_otc')
    .update({ consent_id: toConsentId })
    .in('consent_id', fromConsentIds)
    .is('used_at', null)
    .is('provider_code', null)
    .is('provider_error', null)
    .gt('expires_at', new Date().toISOString())
    .select('code')
  if (error) {
    log.warn('open provider logins could not be moved to the new connect', { toConsentId, reason: error.message })
    return 0
  }
  return data?.length ?? 0
}

/**
 * Whether the consent already holds provider tokens: the login renews a
 * connection the company has, rather than making its first one. The OAuth
 * callback words a licence refusal by it. A failed read answers false.
 */
export async function consentHoldsTokens(consentId: string): Promise<boolean> {
  const { data, error } = await createServiceClient()
    .from('provider_consent_tokens')
    .select('consent_id')
    .eq('consent_id', consentId)
    .limit(1)
  return !error && (data?.length ?? 0) > 0
}

export type OAuthStateRejectionReason = 'unknown' | 'used' | 'expired' | 'handoff'

/**
 * Why a token the callback has just rejected was dead, for the SERVER LOG
 * only. The caller's answer stays the one generic sentence for every reason:
 * the route is unauthenticated, and telling them apart there is the oracle
 * consumeOAuthState exists to remove.
 *
 * Read after the rejection, so it decides nothing. It only lets a rejected
 * callback be sorted afterwards, which the row itself cannot do once purged:
 *   - used: a callback with a code already spent this state (a replay, or a
 *     second delivery of the same approval).
 *   - expired: the row outlived its lifetime before the callback arrived.
 *   - handoff: a live white-label handoff row, presented as a state or
 *     claimed from another origin than the one it was minted for.
 *   - unknown: no such row (forged, a handoff already claimed, or purged), or
 *     the lookup failed. The cleanup cron deletes expired rows within
 *     minutes, used ones included, so a callback that arrives later than
 *     that reads unknown. So does an approval for a connect the user started
 *     over: /connect deletes the pending consent and its state rows with it.
 *
 * Never throws: the log line must not change what the callback answers.
 */
export async function oauthStateRejectionReason(
  code: string,
): Promise<OAuthStateRejectionReason> {
  try {
    const { data: row, error } = await createServiceClient()
      .from('provider_otc')
      .select('used_at, expires_at, provider_code, provider_error')
      .eq('code', code)
      .maybeSingle()

    if (error || !row) return 'unknown'
    if (row.used_at) return 'used'
    if (new Date(row.expires_at).getTime() <= Date.now()) return 'expired'
    if (row.provider_code || row.provider_error) return 'handoff'
    return 'unknown'
  } catch {
    // Safe to drop: the callback has already rejected the state, this only
    // labels that rejection in the log, and 'unknown' is the trace it leaves.
    return 'unknown'
  }
}

/** Encrypt provider credentials and error text during the two-minute handoff. */
export async function mintHandoff(
  consentId: string,
  userId: string,
  origin: string,
  result: { providerCode: string; providerError?: never } | { providerCode?: never; providerError: string },
): Promise<OtcResponse> {
  const code = randomBytes(32).toString('base64url')
  const expiresAt = new Date(Date.now() + 2 * 60 * 1000).toISOString()
  const { error } = await createServiceClient()
    .from('provider_otc')
    .insert({
      code,
      consent_id: consentId,
      user_id: userId,
      origin,
      provider_code: result.providerCode === undefined ? null : encryptHandoffValue(
        result.providerCode, JSON.stringify([code, consentId, userId, origin, 'provider_code']),
      ),
      provider_error: result.providerError === undefined ? null : encryptHandoffValue(
        result.providerError, JSON.stringify([code, consentId, userId, origin, 'provider_error']),
      ),
      expires_at: expiresAt,
    })
  if (error) throw new Error(`Failed to mint OAuth handoff: ${error.message}`)
  return { code, consentId, expiresAt }
}

/** Atomic DELETE RETURNING: only this origin can claim an unexpired handoff. */
export async function consumeHandoff(code: string, origin: string): Promise<{
  consentId: string
  provider: ProviderName
  /** The Accounted company that owns the consent (read server-side, never from the callback). */
  companyId: string
  userId: string | null
  origin: string
  providerCode: string | null
  providerError: string | null
} | null> {
  const supabase = createServiceClient()
  const { data: consumed, error } = await supabase
    .from('provider_otc')
    .delete()
    .eq('code', code)
    .eq('origin', origin)
    .is('used_at', null)
    .gt('expires_at', new Date().toISOString())
    .or('provider_code.not.is.null,provider_error.not.is.null')
    .select('consent_id, user_id, origin, provider_code, provider_error')
    .maybeSingle()
  if (error || !consumed?.consent_id) return null

  const { data: consent, error: consentError } = await supabase
    .from('provider_consents')
    .select('provider, company_id')
    .eq('id', consumed.consent_id)
    .maybeSingle()
  if (consentError) warnConsentUnread(consumed.consent_id, consentError)
  if (!consent?.provider || !consent.company_id) return null

  try {
    const decrypt = (column: 'provider_code' | 'provider_error') => consumed[column] === null
      ? null
      : decryptHandoffValue(consumed[column], JSON.stringify([
        code, consumed.consent_id, consumed.user_id, consumed.origin, column,
      ]))
    return {
      consentId: consumed.consent_id as string,
      provider: consent.provider as ProviderName,
      companyId: consent.company_id as string,
      userId: typeof consumed.user_id === 'string' ? consumed.user_id : null,
      origin: consumed.origin as string,
      providerCode: decrypt('provider_code'),
      providerError: decrypt('provider_error'),
    }
  } catch {
    // The row has already been deleted. Tampered or unreadable credentials
    // have the same rejection as an unknown/expired handoff, without leaks.
    return null
  }
}

// ── OAuth helpers (direct provider calls) ───────────────────────────

export async function getAuthUrl(
  provider: ProviderName,
  state?: string,
  redirectUri?: string,
): Promise<{ url: string }> {
  const config = getOAuthConfig(provider)

  // Override redirect URI if provided (extension callback URL)
  const effectiveConfig = redirectUri
    ? { ...config, redirectUri }
    : config

  if (provider === 'fortnox') {
    const url = buildFortnoxAuthUrl(effectiveConfig, {
      state,
      scopes: fortnoxConsentScopes(),
    })
    return { url }
  }

  if (provider === 'visma') {
    const url = buildVismaAuthUrl(effectiveConfig, { state })
    return { url }
  }

  throw new Error(`OAuth is not supported for provider: ${provider}`)
}

export async function exchangeAuthToken(
  consentId: string,
  provider: ProviderName,
  code: string,
  redirectUri?: string,
): Promise<{ success: boolean; consentId: string }> {
  const config = getOAuthConfig(provider)
  const effectiveConfig = redirectUri ? { ...config, redirectUri } : config
  const supabase = createServiceClient()

  let tokenResponse: { access_token: string; refresh_token: string; expires_in: number }

  if (provider === 'fortnox') {
    tokenResponse = await exchangeFortnoxCode(effectiveConfig, code)
  } else if (provider === 'visma') {
    tokenResponse = await exchangeVismaCode(effectiveConfig, code)
  } else {
    throw new Error(`OAuth exchange not supported for provider: ${provider}`)
  }

  const expiresAt = new Date(Date.now() + tokenResponse.expires_in * 1000).toISOString()

  // The code is spent and the tokens are valid, but nothing so far ties the
  // provider account they open to the Accounted company this consent belongs
  // to: the user (or someone who lured them) may have signed in to a different
  // Fortnox/Visma company. Same guard as Bokio/WINT in submitProviderToken:
  // refuse BEFORE anything is stored, so a foreign ledger never gets imported.
  const providerOrgNumber = await assertProviderCompanyMatchesConsent(
    supabase, consentId, provider, tokenResponse.access_token,
  )

  // Store tokens
  const { error: tokenError } = await saveConsentTokens(supabase, {
    consent_id: consentId,
    provider,
    access_token: tokenResponse.access_token,
    refresh_token: tokenResponse.refresh_token,
    token_expires_at: expiresAt,
  })
  if (tokenError) throw new Error('Provider credentials could not be saved')

  // Mark consent as accepted and record which provider company it opens. The
  // org number is the durable source identity the migration job pipeline
  // keys its idempotency on (create_provider_migration_job refuses a consent
  // without one). `undefined` is dropped by the JSON serialisation, so a
  // provider that reported no org number leaves the column untouched.
  const { error: consentError } = await supabase
    .from('provider_consents')
    .update({ status: 1, org_number: providerOrgNumber ?? undefined })
    .eq('id', consentId)
  if (consentError) throw new Error('Provider connection could not be accepted')

  return { success: true, consentId }
}

/**
 * Compare the org number of the company the freshly issued token opens with
 * the org number of the Accounted company that owns the consent, and return
 * the provider's (normalised) org number so the caller can persist it as the
 * consent's source identity.
 *
 * Only a confident mismatch blocks (throws ProviderCompanyMismatchError). A
 * missing org number on either side is not evidence of anything: Accounted
 * allows companies without one, a provider response can omit it, and the
 * company-information call itself can fail for reasons unrelated to identity
 * (scope not granted on this app registration, provider hiccup). Those cases
 * fall through and the connect completes exactly as before; the return value
 * is then null and no identity is recorded. A read of our own that failed is
 * not one of them: these tokens may open another company, so it throws and
 * nothing is stored.
 */
async function assertProviderCompanyMatchesConsent(
  supabase: ReturnType<typeof createServiceClient>,
  consentId: string,
  provider: ProviderName,
  accessToken: string,
): Promise<string | null> {
  let info: CompanyInformationDto | null
  try {
    info = await fetchCompanyInfoDirect(provider, accessToken)
  } catch (error) {
    log.warn('provider company information unavailable after OAuth exchange; org-number check skipped', {
      provider,
      consentId,
      reason: error instanceof Error ? error.message : 'unknown',
    })
    return null
  }

  if (!orgNumberKey(info?.organizationNumber)) return null

  const { data: consent, error: consentError } = await supabase
    .from('provider_consents')
    .select('company_id')
    .eq('id', consentId)
    .maybeSingle()
  if (consentError) throw credentialUnread('The provider connection', consentError)
  if (!consent?.company_id) return null

  return providerOrgNumberMatchingCompany(supabase, consent.company_id as string, info)
}

/**
 * The provider's org number, normalised, after checking it against the
 * Accounted company's own. Throws ProviderCompanyMismatchError on a confident
 * mismatch; null when the provider reported no valid org number.
 */
async function providerOrgNumberMatchingCompany(
  supabase: ReturnType<typeof createServiceClient>,
  companyId: string,
  info: CompanyInformationDto | null,
): Promise<string | null> {
  await refuseProviderOfOtherCompany(supabase, companyId, info?.organizationNumber, info?.companyName?.trim() || null)
  return normalizeOrgNumber(info?.organizationNumber)
}

/**
 * Only a confident mismatch blocks: the comparison every wrong-company check
 * uses (lib/company/org-number.ts), so a number held only in settings counts
 * and a number whose check digit fails is still compared. A missing number on
 * either side is not evidence of anything (Accounted allows companies without
 * one, and a provider response could omit it).
 */
async function refuseProviderOfOtherCompany(
  supabase: ReturnType<typeof createServiceClient>,
  companyId: string,
  providerNumber: string | null | undefined,
  providerCompanyName: string | null,
): Promise<void> {
  const providerKey = orgNumberKey(providerNumber)
  if (!providerKey) return
  const check = await checkSourceOrgNumber(supabase, companyId, providerNumber)
  const companyKey = orgNumberKey(check.companyOrgNumber)
  if (check.mismatch && companyKey) throw new ProviderCompanyMismatchError(companyKey, providerKey, providerCompanyName)
}

/** Mirrors the RPC's account key: separators do not make an identity. */
function hasIdentity(value: unknown): boolean {
  return typeof value === 'string' && value.replace(/[^\p{L}\p{N}]/gu, '') !== ''
}

export type SourceIdentityOutcome = 'present' | 'filled' | 'unavailable'

/**
 * Make sure a consent carries the provider company's durable identity before
 * a migration job is created for it.
 *
 * create_provider_migration_job keys every imported source record on
 * (provider, account key), where the account key is the consent's org number
 * or, failing that, the provider's tenant id. It survives OAuth reconnects, so
 * a renewed consent resumes the same job and never re-imports what an earlier
 * consent already brought in. Fortnox and Visma consents connected before the
 * OAuth exchange recorded the org number have neither, and the RPC refuses
 * them. This fills the org number in from the provider itself: the same
 * company-information call the exchange makes, with the same mismatch guard,
 * so the identity is always what the credentials actually open and never an
 * assumption copied from the Accounted company.
 *
 * Idempotent: a consent that already has an identity is not touched, and the
 * write only lands on a still-empty column. Provider failures are not fatal
 * here ('unavailable'); the RPC then reports the missing identity itself, as
 * the provider's to put right. A read of our own that failed is thrown.
 */
export async function ensureConsentSourceIdentity(
  companyId: string,
  consentId: string,
): Promise<SourceIdentityOutcome> {
  const supabase = createServiceClient()

  const { data: consent, error: consentError } = await supabase
    .from('provider_consents')
    .select('provider, org_number')
    .eq('id', consentId)
    .eq('company_id', companyId)
    .in('status', [0, 1])
    .maybeSingle()
  if (consentError) throw dbError(consentError, 'The provider connection could not be read')
  if (!consent?.provider) return 'unavailable'
  if (hasIdentity(consent.org_number)) return 'present'

  const { data: tokens, error: tokensError } = await supabase
    .from('provider_consent_tokens')
    .select('provider_company_id')
    .eq('consent_id', consentId)
    .maybeSingle()
  if (tokensError) throw dbError(tokensError, 'The tokens of the provider connection could not be read')
  if (!tokens) return 'unavailable'
  if (hasIdentity(tokens.provider_company_id)) return 'present'

  const provider = consent.provider as ProviderName
  let info: CompanyInformationDto | null
  try {
    const resolved = await resolveConsentForIdentity(companyId, consentId)
    info = await fetchCompanyInfoDirect(provider, resolved.accessToken, resolved.providerCompanyId)
  } catch (error) {
    // The customer's subscription at the provider refuses (no API module, no
    // licence): every register call would too, so the register fetch stops
    // with that sentence instead of the RPC's bare "identity missing".
    if (subscriptionRefusal(error)) throw error
    // resolveConsent reads the connection again. An outage that is not the
    // provider's is our own database's.
    if (isOutage(error) && !classifyProviderError(error)) throw error
    // Anything else leaves the identity unfilled and the RPC refuses. The
    // status and the provider's own body say why (a Visma 403 on the company
    // settings read the same as an inactive module in the log until now).
    const failed = error as { statusCode?: unknown; status?: unknown; body?: unknown } | null
    const status = failed?.statusCode ?? failed?.status
    log.warn('provider company information unavailable; source identity not filled', {
      provider,
      consentId,
      reason: error instanceof Error ? error.message : 'unknown',
      ...(typeof status === 'number' ? { status } : {}),
      ...(typeof failed?.body === 'string' && failed.body ? { body: failed.body.slice(0, 300) } : {}),
    })
    return 'unavailable'
  }

  const orgNumber = await providerOrgNumberMatchingCompany(supabase, companyId, info)
  if (!orgNumber) {
    log.warn('provider reported no valid org number; source identity not filled', { provider, consentId })
    return 'unavailable'
  }

  const { error } = await supabase
    .from('provider_consents')
    .update({ org_number: orgNumber })
    .eq('id', consentId)
    .eq('company_id', companyId)
    .or('org_number.is.null,org_number.eq.')
  if (error) {
    log.warn('source identity could not be saved', { provider, consentId, reason: error.message })
    return 'unavailable'
  }
  return 'filled'
}

const GUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi

/**
 * The Bokio company id in what the user pasted: the GUID itself, or the
 * address of a Bokio page that holds exactly one (the connect help points at
 * the address bar). Null when there is none, or more than one to choose from.
 */
export function bokioCompanyIdFrom(pasted: string): string | null {
  const found = [...new Map((pasted.match(GUID) ?? []).map(id => [id.toLowerCase(), id])).values()]
  return found.length === 1 ? found[0] : null
}

export async function submitProviderToken(
  consentId: string,
  provider: ProviderName,
  apiToken: string,
  providerCompanyId: string | undefined,
  ownerCompanyId: string,
): Promise<{ success: boolean; consentId: string }> {
  const supabase = createServiceClient()

  // Ownership guard (IDOR): the consent must belong to the caller's company
  // before ANY write: this module runs on the service client, which bypasses
  // RLS, so this check is the only tenant boundary. Mirrors resolveConsent()
  // in lib/providers/resolve-consent.ts. A consent that exists but belongs to
  // another company throws the same not-found error as a nonexistent one.
  const { data: ownedRows, error: ownedError } = await supabase
    .from('provider_consents')
    .select('id')
    .eq('id', consentId)
    .eq('company_id', ownerCompanyId)
    .limit(1)

  // 22P02: an id that is no id names no consent.
  if (ownedError && ownedError.code !== '22P02') throw credentialUnread('The provider connection', ownedError)
  if (!ownedRows || ownedRows.length === 0) {
    throw new ConsentNotFoundError()
  }

  let accessToken = apiToken
  let refreshToken: string | null = null
  let tokenExpiresAt: string | null = null
  // What lands in provider_consent_tokens.provider_company_id. Usually the
  // caller-supplied value (BL User-Key, Bokio GUID, Briox account id); WINT
  // overrides it below because its caller-supplied value is the app username,
  // which belongs inside the sealed credential.
  let storedProviderCompanyId: string | undefined = providerCompanyId

  // BL uses app-level client credentials: get a real token, then prove the
  // pasted User-Key actually opens a company before storing anything.
  if (provider === 'bjornlunden') {
    if (!providerCompanyId) {
      throw new ProviderTokenInvalidError('Björn Lundén requires a company key (User-Key)')
    }
    const tokenResponse = await refreshBjornLundenToken()
    accessToken = tokenResponse.access_token
    tokenExpiresAt = new Date(Date.now() + tokenResponse.expires_in * 1000).toISOString()

    // Sandbox-verified: an unknown User-Key makes /details answer 500 (BL
    // fails to bind the company database), not 401/403. Without this probe a
    // typo'd GUID is stored silently and only surfaces as a confusing failure
    // at preview. retry:false makes a bad key fail fast instead of burning
    // the client's full retry budget on the "retryable" 500.
    try {
      const details = await bjornLundenClient.get<Record<string, unknown>>(
        accessToken,
        providerCompanyId,
        '/details',
        { retry: false },
      )
      // Bonus from the probe: label the consent with the company name so the
      // wizard's connection list shows which BL company was linked.
      const blCompanyName = typeof details?.['name'] === 'string' ? (details['name'] as string).trim() : ''
      if (blCompanyName) {
        await supabase
          .from('provider_consents')
          .update({ company_name: blCompanyName })
          .eq('id', consentId)
      }
    } catch (error) {
      if (error instanceof BjornLundenApiError) {
        // BL's status and its own status word and message, so a refused key
        // can be told apart afterwards: a 403 "out of allowed scope" or a 500
        // "scope is null" is BL's grant, another 500 or a 404 a key BL binds
        // to no company (a 401, 429 or 5xx above 500 is our token or BL
        // itself, see below). The routes log only the verdict. Never the key,
        // a token or a header: the summary masks and cuts BL's text.
        log.warn('Björn Lundén answered the company key probe with an error', {
          consentId,
          status: error.statusCode,
          ...bjornLundenErrorSummary(error.body, [providerCompanyId, accessToken]),
        })
        // BL holds no scope for our integration on this key: its side said
        // no, also right after an accepted activation, so this must not read
        // as "check what you pasted".
        if (isBjornLundenScopeError(error)) {
          throw new ProviderTokenInvalidError(
            `Björn Lundén holds no scope for our integration on this key (HTTP ${error.statusCode})`,
            'connection-refused',
          )
        }
        // 401 is OUR client_credentials token being refused, never the
        // customer's key. 429 and gateway-style 5xx (502/503/504) are
        // transient. All three rethrow so the route reports a generic submit
        // failure instead of blaming the pasted key.
        if (error.statusCode === 401 || error.statusCode === 429 || error.statusCode >= 501) {
          throw error
        }
        // Per the sandbox finding above, any other 500 IS the unknown-key
        // signal at BL (404 is the same verdict from the gateway). Tradeoff: a
        // genuine BL 500 outage also reads as an unknown key.
        if (error.statusCode === 500 || error.statusCode === 404) {
          throw new ProviderTokenInvalidError(
            `Björn Lundén found no company for the key (HTTP ${error.statusCode})`,
            'company-key-not-found',
          )
        }
        throw new ProviderTokenInvalidError(
          `Björn Lundén rejected the company key (HTTP ${error.statusCode})`,
        )
      }
      throw error
    }
  }

  // Briox: the user pastes an application token + account ID, which we
  // exchange ONCE for an access/refresh token pair. Storing the raw
  // application token would fail on every data call.
  if (provider === 'briox') {
    if (!providerCompanyId) {
      throw new ProviderTokenInvalidError('Briox requires an account ID (clientid)')
    }
    try {
      const tokenResponse = await exchangeBrioxCode(providerCompanyId, apiToken)
      accessToken = tokenResponse.access_token
      refreshToken = tokenResponse.refresh_token
      tokenExpiresAt = new Date(Date.now() + tokenResponse.expires_in * 1000).toISOString()
    } catch (error) {
      // /token answers 400/401/404 for a wrong account ID or application
      // token: surface as invalid credentials, not a server error.
      if (error instanceof BrioxApiError && error.statusCode < 500 && error.statusCode !== 429) {
        throw new ProviderTokenInvalidError(
          `Briox rejected the credentials (HTTP ${error.statusCode})`,
        )
      }
      throw error
    }
  }

  // Bokio: the pasted integration token is scoped to ONE Bokio company, and the
  // company GUID is typed in by hand. Nothing upstream ties either to the
  // Accounted company being imported into, so a token/GUID for the user's other
  // company imports that company's customers, suppliers and invoices here with
  // no error at all. Probe the documented company-information endpoint before
  // storing anything: it proves the credentials work and returns the
  // organizationNumber to compare.
  if (provider === 'bokio') {
    const pastedCompanyId = providerCompanyId?.trim() ?? ''
    accessToken = normalizeBokioAccessToken(apiToken)

    if (!accessToken) {
      throw new ProviderTokenInvalidError('Bokio requires an integration token')
    }
    if (!pastedCompanyId) {
      throw new ProviderTokenInvalidError(
        'Bokio requires a company id',
        'company-not-found',
      )
    }
    // Decided here, not by Bokio: a value without a GUID (an org number, the
    // token pasted into the wrong field) drew a Bokio 400 that the route
    // answered with "try again", five times in a row for one user on
    // 2026-10-27. Every Bokio company id stored since the probe is a GUID.
    const bokioCompanyId = bokioCompanyIdFrom(pastedCompanyId)
    if (!bokioCompanyId) {
      throw new ProviderTokenInvalidError('Bokio company id holds no GUID', 'company-id-invalid')
    }
    storedProviderCompanyId = bokioCompanyId

    let bokioCompany: Record<string, unknown> | null
    try {
      bokioCompany = await bokioClient.getCompany<Record<string, unknown>>(
        accessToken,
        bokioCompanyId,
      )
    } catch (error) {
      if (error instanceof BokioApiError) {
        // Only 401/403 are authentication verdicts. A 404 from the documented
        // company-information endpoint means the company id is unknown or is
        // not available to this company-scoped token. Other statuses can be a
        // provider/API failure and must not be blamed on the pasted token.
        if (error.statusCode === 401 || error.statusCode === 403) {
          // Status and Bokio's error code only, so refusals can be counted by
          // cause: never the token, and never the body, which is free text.
          log.warn('Bokio refused the integration token probe', {
            consentId,
            status: error.statusCode,
            bokioErrorCode: bokioErrorCode(error.body),
          })
          // A plan without API access (Basic, or an expired plan) answers 403
          // on every company endpoint. The token may be fine, so say what
          // actually unblocks it instead of "check the credentials".
          if (isBokioPricePlanError(error)) {
            throw new ProviderTokenInvalidError(
              'Bokio plan has no API access (HTTP 403)',
              'plan-no-api',
            )
          }
          throw new ProviderTokenInvalidError(
            `Bokio rejected the integration token (HTTP ${error.statusCode})`,
          )
        }
      }
      throw error
    }

    // getCompany() maps 404 to null: an unknown GUID is a bad company id, not
    // an outage.
    if (!bokioCompany) {
      throw new ProviderTokenInvalidError(
        'Bokio does not know that company id',
        'company-not-found',
      )
    }

    const bokioName = typeof bokioCompany['name'] === 'string'
      ? (bokioCompany['name'] as string).trim()
      : ''
    const bokioOrgNumber = normalizeOrgNumber(
      bokioCompany['organizationNumber'] as string | undefined,
    )

    // A missing org number on either side falls through to the labelling
    // below: the wizard still shows WHICH Bokio company was linked, which is
    // what lets the user catch it themselves.
    await refuseProviderOfOtherCompany(
      supabase,
      ownerCompanyId,
      bokioCompany['organizationNumber'] as string | undefined,
      bokioName || null,
    )

    // Label the consent with what the credentials actually opened. Written as
    // an object literal (not a conditional spread) so the phantom-column guard
    // can see which columns this touches. `undefined` is dropped by the JSON
    // serialisation, so a field Bokio did not return is left alone rather than
    // overwriting a value the user typed at connect time with null.
    if (bokioName || bokioOrgNumber) {
      await supabase
        .from('provider_consents')
        .update({
          company_name: bokioName || undefined,
          org_number: bokioOrgNumber || undefined,
        })
        .eq('id', consentId)
    }
  }

  // WINT: the customer creates an app inside WINT (Inställningar >
  // Integrationer, "Egen app") and pastes its username (providerCompanyId) and
  // API key (apiToken). The app does not go through the account's login,
  // which WINT refuses with e-mail and password when the account requires
  // BankID (prod, 2026-11-19), and it carries no expiry. WINT issues the key
  // as a UUID (CustomApp.APIKey in its own spec), so anything else is refused
  // HERE: a password typed into the field is never sent on or stored. The
  // credential is then probed against GET /api/Auth to learn WHICH company it
  // opens, mirroring the Bokio org-number guard.
  if (provider === 'wint') {
    const username = providerCompanyId?.trim()
    const apiKey = apiToken.trim()
    if (!username) {
      throw new ProviderTokenInvalidError('WINT requires the app username')
    }
    if (!isUuid(apiKey)) {
      throw new ProviderTokenInvalidError('WINT API key holds no UUID', 'api-key-invalid')
    }
    accessToken = wintAppCredential(username, apiKey)

    let wintCompany: Record<string, unknown>
    try {
      wintCompany = await wintClient.get<Record<string, unknown>>(accessToken, '/api/Auth')
    } catch (error) {
      // 401/403 on the first call made with the credential is WINT's verdict
      // on what was pasted (a typo, an app that is switched off). 429/5xx are
      // transient: rethrow as a generic submit failure.
      if (error instanceof WintApiError && (error.statusCode === 401 || error.statusCode === 403)) {
        throw new ProviderTokenInvalidError(`WINT rejected the app credentials (HTTP ${error.statusCode})`)
      }
      throw error
    }

    const wintCompanyName = typeof wintCompany['Name'] === 'string' ? (wintCompany['Name'] as string).trim() : ''
    const wintOrgNumber = normalizeOrgNumber(wintCompany['Org'] as string | undefined)

    // Same confident-mismatch-only rule as Bokio: a missing org number on
    // either side falls through to labelling, a definite mismatch blocks.
    await refuseProviderOfOtherCompany(supabase, ownerCompanyId, wintCompany['Org'] as string | undefined, wintCompanyName || null)

    // The WINT-internal company id is what later calls may need (CompanyAuth
    // company switching); the app username lives only inside the sealed
    // credential.
    storedProviderCompanyId = wintCompany['Id'] != null ? String(wintCompany['Id']) : undefined

    if (wintCompanyName || wintOrgNumber) {
      await supabase
        .from('provider_consents')
        .update({
          company_name: wintCompanyName || undefined,
          org_number: wintOrgNumber || undefined,
        })
        .eq('id', consentId)
    }
  }

  // Store tokens: consent stays at status 0 until migration/SIE import completes
  await saveConsentTokens(supabase, {
    consent_id: consentId,
    provider,
    access_token: accessToken,
    refresh_token: refreshToken,
    token_expires_at: tokenExpiresAt,
    provider_company_id: storedProviderCompanyId,
  })
  if (provider === 'bokio') await resumeBokioSupplierCompletion(supabase, consentId)

  return { success: true, consentId }
}

/** Mark a consent as accepted (status 1): call after migration or SIE import succeeds */
export async function acceptConsent(consentId: string): Promise<void> {
  const supabase = createServiceClient()
  await supabase
    .from('provider_consents')
    .update({ status: 1 })
    .eq('id', consentId)
}
