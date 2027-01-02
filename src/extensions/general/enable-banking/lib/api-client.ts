/**
 * Enable Banking API integration for PSD2 bank connections
 *
 * Documentation: https://enablebanking.com/docs/api/reference/
 *
 * Flow:
 * 1. POST /auth → { url, authorization_id }
 * 2. User redirects to URL, authenticates with bank
 * 3. Callback receives ?code=<code>&state=<state>
 * 4. POST /sessions { code } → { session_id, accounts }
 * 5. GET /accounts/{uid}/balances
 * 6. GET /accounts/{uid}/transactions
 */

import { getAuthorizationHeader, hasSigningCredentials } from './jwt'
import { requireHttpsUrl } from '@/lib/http/require-https'
import { deriveTransactionLabel } from './transaction-label'
import { FALLBACK_DESCRIPTION } from '@/lib/transactions/external-id'
import { bankConnectorMode, CONNECTOR_COMPANY_HEADER } from '@/lib/connect/instance/upstreams'
import { CONTRACT_VERSION_HEADER } from '@/lib/connect/instance/connector-fetch'
import { CONTRACT_VERSION } from '@accounted/connect-contract'
import { normalizeBankTransactionCode } from '@accounted/connect-contract'
import { dateFromDaysBefore, historyWindowDays } from './history-window'
import { isPsuHeaderRefusal, type PsuHeaders } from './psu-headers'
import { usableCurrency } from './account-currency'
import { bankBookingDay, todayIsoStockholm } from '@/lib/dates/iso'

// Prefer _PRODUCTION variant; sandbox uses api.tilisy.com, production uses api.enablebanking.com
const ENABLE_BANKING_API_URL =
  process.env.ENABLE_BANKING_API_URL_PRODUCTION ||
  process.env.ENABLE_BANKING_API_URL ||
  'https://api.enablebanking.com'

// PSD2 consent validity.
//
// Commission Delegated Regulation (EU) 2022/2361 (amending the RTS on strong
// customer authentication, (EU) 2018/389), applicable from 25 July 2023, lets
// an account-information consent run for up to 180 days before the user must
// repeat SCA (it replaced the former 90-day re-authentication). Individual
// ASPSPs may allow less; Enable Banking reports each bank's limit in seconds
// as `maximum_consent_validity` on the ASPSP object (GET /aspsps).
export const MAX_PSD2_CONSENT_VALIDITY_DAYS = 180

// Used when the bank's limit is unknown: the conservative pre-2023 value.
export const DEFAULT_CONSENT_VALIDITY_DAYS = 90

const SECONDS_PER_DAY = 24 * 60 * 60

// Enable Banking rejects an access.valid_until later than its own "now" +
// maximum_consent_validity. Our clock may run ahead of theirs, so a value
// derived from the bank's limit is shortened by this margin; one hour is
// invisible to the user and covers any realistic clock skew.
export const CONSENT_VALIDITY_SAFETY_MARGIN_SECONDS = 60 * 60

/**
 * Consent validity in seconds to request: the smaller of the regulatory cap
 * and the ASPSP's own `maximum_consent_validity`, minus a one-hour safety
 * margin. A missing or invalid limit falls back to the 90-day default.
 */
export function resolveConsentValiditySeconds(maxConsentValiditySeconds?: number | null): number {
  const cap = MAX_PSD2_CONSENT_VALIDITY_DAYS * SECONDS_PER_DAY
  if (
    typeof maxConsentValiditySeconds !== 'number' ||
    !Number.isFinite(maxConsentValiditySeconds) ||
    maxConsentValiditySeconds <= 0
  ) {
    return DEFAULT_CONSENT_VALIDITY_DAYS * SECONDS_PER_DAY
  }
  const bounded = Math.min(cap, Math.floor(maxConsentValiditySeconds))
  // A limit shorter than twice the margin is kept as is rather than shrunk to
  // almost nothing (no real ASPSP reports one).
  return bounded > 2 * CONSENT_VALIDITY_SAFETY_MARGIN_SECONDS
    ? bounded - CONSENT_VALIDITY_SAFETY_MARGIN_SECONDS
    : bounded
}

/** The `access.valid_until` to request, now + resolveConsentValiditySeconds. */
export function resolveConsentValidUntil(
  maxConsentValiditySeconds?: number | null,
  now: Date = new Date()
): Date {
  return new Date(now.getTime() + resolveConsentValiditySeconds(maxConsentValiditySeconds) * 1000)
}

// Types

export interface ASPSP {
  name: string
  country: string
  logo?: string
  bic?: string
  beta?: boolean
  // Seconds. Enable Banking's field name is maximum_consent_validity.
  maximum_consent_validity?: number
  // Enable Banking returns this field as `auth_methods` on the ASPSP object.
  auth_methods?: AuthMethod[]
}

/**
 * A credential Enable Banking's hosted page asks the PSU for before the bank
 * flow starts (Handelsbanken business: `userId` = 12-digit personnummer,
 * `companyId` = 10-digit organisationsnummer). `template` is the regex the
 * page validates against; the page itself shows no format hint.
 */
export interface AuthMethodCredential {
  name: string
  title?: string
  required?: boolean
  description?: string
  template?: string
}

export interface AuthMethod {
  name: string
  title?: string
  // How the SCA is performed. Mobile BankID at several Swedish banks is a
  // DECOUPLED method; the visible default is often a REDIRECT method.
  approach?: 'REDIRECT' | 'DECOUPLED' | 'EMBEDDED'
  // When true, Enable Banking only uses this method if it is requested
  // explicitly via auth_method (it is not the implicit default).
  hidden_method?: boolean
  psu_types?: ('personal' | 'business')[]
  credentials?: AuthMethodCredential[]
}

export interface AuthResponse {
  url: string
  authorization_id: string
}

export interface SessionResponse {
  session_id: string
  access: {
    valid_until: string
  }
  accounts: AccountInfo[]
  aspsp: {
    name: string
    country: string
  }
  psu_type: string
  /**
   * Lifecycle state of the PSD2 session as Enable Banking sees it. Present on
   * GET /sessions/{id}; used by probeSessionHealth to detect a consent that
   * died bank-side without us attempting a transaction fetch.
   */
  status?: string
}

/**
 * Enable Banking GenericIdentification (OpenAPI 1.0.0). `scheme_name` is the
 * SchemeName enum: BBAN, IBAN, BGNR (Swedish Bankgiro), PGNR (Swedish
 * Plusgiro), CPAN, MIBN, ... For Swedish ASPSPs a BBAN is the bank clearing
 * number followed by the account number, no separator.
 */
export interface GenericIdentification {
  identification: string
  scheme_name: string
  issuer?: string
}

/**
 * Enable Banking AccountIdentification. There is NO top-level `bban` key in
 * the API: a BBAN arrives as `other.identification` with
 * `other.scheme_name = 'BBAN'`. Earlier versions of this client typed
 * `bban?: string` here and therefore never captured the Swedish clearing +
 * account number for any connected account.
 */
export interface AccountIdentification {
  iban?: string
  other?: GenericIdentification
}

export interface AccountInfo {
  uid: string
  account_id?: AccountIdentification
  /** Every identifier the ASPSP provided, including the primary one. */
  all_account_ids?: GenericIdentification[]
  name?: string
  product?: string
  currency: string
  identification_hash?: string
}

const BBAN_SCHEMES = new Set(['BBAN'])
const DOMESTIC_ACCOUNT_SCHEMES = new Set(['BBAN', 'BGNR', 'PGNR'])

/**
 * The account's BBAN (Swedish clearing + account number) if the ASPSP sent
 * one, from the primary identifier or the full identifier list.
 */
export function extractBban(
  account: Pick<AccountInfo, 'account_id' | 'all_account_ids'>,
): string | undefined {
  const primary = account.account_id?.other
  if (primary && BBAN_SCHEMES.has(primary.scheme_name?.toUpperCase()) && primary.identification) {
    return primary.identification.replace(/\s+/g, '')
  }
  const listed = account.all_account_ids?.find(
    (id) => BBAN_SCHEMES.has(id.scheme_name?.toUpperCase()) && Boolean(id.identification),
  )
  return listed ? listed.identification.replace(/\s+/g, '') : undefined
}

/**
 * Best single identifier for a counterparty account: IBAN first, then a
 * domestic scheme (BBAN, Bankgiro, Plusgiro) from the primary identifier or
 * the additional list, then whatever else the bank sent.
 */
export function pickAccountIdentifier(
  account: AccountIdentification | undefined,
  additional?: GenericIdentification[],
): string | undefined {
  if (account?.iban) return account.iban
  const candidates: GenericIdentification[] = []
  if (account?.other) candidates.push(account.other)
  if (additional) candidates.push(...additional)
  const iban = candidates.find(
    (id) => id.scheme_name?.toUpperCase() === 'IBAN' && Boolean(id.identification),
  )
  if (iban) return iban.identification
  const domestic = candidates.find(
    (id) => DOMESTIC_ACCOUNT_SCHEMES.has(id.scheme_name?.toUpperCase()) && Boolean(id.identification),
  )
  // Anything else (card PANs, customer numbers, ...) is not an account and
  // must not land in transactions.counterparty_account.
  return domestic?.identification
}

export interface Balance {
  balance_amount: {
    amount: string
    currency: string
  }
  balance_type: string
  reference_date?: string
  last_change_date_time?: string
}

export interface BalanceResponse {
  balances: Balance[]
}

export interface Transaction {
  entry_reference?: string
  transaction_id?: string
  /** BOOK, PDNG, HOLD, SCHD, CNCL, RJCT or OTHR. Some banks date pending entries too, so this, not the date, tells pending. */
  status?: string
  booking_date?: string
  value_date?: string
  /** When the transaction took place. PayPal sends only this date, on entries it marks BOOK (crm#1767). */
  transaction_date?: string
  transaction_amount: {
    amount: string
    currency: string
  }
  credit_debit_indicator?: 'CRDT' | 'DBIT'  // CRDT = credit (income), DBIT = debit (expense)
  creditor_name?: string
  creditor_account?: AccountIdentification
  /** All other creditor account identifiers provided by the ASPSP. */
  creditor_account_additional_identification?: GenericIdentification[]
  creditor?: {
    name?: string
  }
  debtor_name?: string
  debtor_account?: AccountIdentification
  /** All other debtor account identifiers provided by the ASPSP. */
  debtor_account_additional_identification?: GenericIdentification[]
  debtor?: {
    name?: string
  }
  remittance_information?: string[]
  /**
   * Structured creditor reference: a Bankgiro OCR when reference_number_schema
   * is 'SEBG', otherwise e.g. an RF reference ('INTL') or a Norwegian KID.
   */
  reference_number?: string
  reference_number_schema?: string
  merchant_category_code?: string
  /**
   * Enable Banking sends this as an object ({ description, code, sub_code });
   * older sandbox fixtures and some ASPSPs send a bare string. Never read it
   * raw: convertTransaction flattens it with the shared contract rule.
   */
  bank_transaction_code?: string | EnableBankingTransactionCode
  proprietary_bank_transaction_code?: string | EnableBankingTransactionCode
}

/** The structured transaction code as Enable Banking actually serializes it. */
export interface EnableBankingTransactionCode {
  description?: string | null
  code?: string | null
  sub_code?: string | null
}

export interface TransactionsResponse {
  transactions: Transaction[]
  continuation_key?: string
}

/**
 * Strategy for how Enable Banking fetches transactions from the upstream ASPSP.
 * - 'default': fast path, may return only the most recent window even if date_from is older
 * - 'longest': fetch the longest available history (up to PSD2 90-day max), slower
 *
 * When omitted, Enable Banking applies its default strategy.
 */
export type TransactionsFetchStrategy = 'default' | 'longest'

export interface BankTransaction {
  id: string
  date: string
  booking_date: string
  amount: number
  currency: string
  description: string
  counterparty_name?: string
  counterparty_account?: string
  reference?: string
  value_date?: string
  /** The bank's own id for the row (entry_reference, else transaction_id). Never a dedupe key. */
  provider_transaction_id?: string
  merchant_category_code?: string
  // ISO 20022 / proprietary transaction codes: carried through so the
  // description fallback can derive a meaningful Swedish label when remittance
  // text and a counterparty name are both absent. See deriveTransactionLabel.
  bank_transaction_code?: string
  proprietary_bank_transaction_code?: string
}

// Constants
const FETCH_TIMEOUT_MS = 15_000
const MAX_RETRIES = 2
const RETRY_DELAY_MS = 1000
// Longest bank-supplied Retry-After worth sitting out inside a request. With
// MAX_RETRIES this bounds the added wait to 10s, inside every caller's budget.
const INLINE_RETRY_AFTER_MAX_MS = 5000
const MAX_PAGINATION_PAGES = 100
const DEFAULT_PAGE_SIZE = 500

/**
 * Normalized signatures (uppercase, non-alphanumerics stripped) of the
 * responses Enable Banking (or the upstream ASPSP via Enable Banking's
 * envelope) returns when the PSD2 session can no longer be used: the consent
 * was closed, expired, or invalidated bank-side. Spelling and casing vary by
 * bank (CLOSED_SESSION, EXPIRED_SESSION, SESSION_EXPIRED / session_expired,
 * INVALID_SESSION, SESSION_NOT_FOUND, WRONG_SESSION_STATUS, and the plain
 * "Session is closed" message), so we match the whole family. A dead session
 * is unrecoverable by retrying: the user must re-authorize.
 */
const SESSION_DEAD_NEEDLES = [
  'CLOSEDSESSION', // CLOSED_SESSION
  'SESSIONCLOSED', // "session closed"
  'SESSIONISCLOSED', // "Session is closed"
  'SESSIONEXPIRED', // SESSION_EXPIRED / session_expired
  'EXPIREDSESSION', // EXPIRED_SESSION
  'INVALIDSESSION', // INVALID_SESSION
  'SESSIONNOTFOUND', // SESSION_NOT_FOUND
  'WRONGSESSIONSTATUS', // WRONG_SESSION_STATUS
] as const

/**
 * Whether a failed transactions response signals a dead PSD2 session (vs. a
 * transient error or a config-level auth failure). Only 401/403 with a
 * session-expiry signal in the body counts: a bare 401 "Unauthorized" is an
 * app-credential problem, not a closed consent, and must NOT be misread as
 * "reconnect the bank". The match is deterministic: normalize the body and
 * test for any known session-dead needle.
 */
export function isSessionExpiredResponse(status: number, body: string): boolean {
  if (status !== 401 && status !== 403) return false
  const normalized = body.toUpperCase().replace(/[^A-Z0-9]/g, '')
  return SESSION_DEAD_NEEDLES.some(needle => normalized.includes(needle))
}

/**
 * Whether a failed response is a credential-level refusal: 401/403 WITHOUT a
 * session-dead signal in the body. Enable Banking answers that way when the
 * application itself is no longer let in (the contract ended, a revoked app
 * key), never for one consent: it says nothing about any PSD2 session, so no
 * row may be flipped or told to renew on it, and once two connections in a
 * run have seen it the rest of the run would see it too (provider-circuit.ts).
 */
export function isCredentialRejection(status: number, body: string): boolean {
  return (status === 401 || status === 403) && !isSessionExpiredResponse(status, body)
}

/**
 * User-facing (Swedish) messages persisted to bank_connections.error_message
 * and returned to the settings UI. error_message is a literal string in the
 * DB, not an i18n key, matching the extension's other user-facing strings.
 * Raw Enable Banking error bodies are English JSON envelopes and must never
 * land here: they belong in server logs only.
 */
export const REAUTH_REQUIRED_MESSAGE =
  'Bankanslutningen har löpt ut. Förnya anslutningen för att fortsätta hämta transaktioner.'
export const SYNC_FAILED_MESSAGE =
  'Hämtningen från banken misslyckades. Försök igen, eller förnya anslutningen om felet kvarstår.'
/**
 * The bank is refusing right now and narrowing the window cannot help. Says
 * explicitly that the connection does NOT need renewing: a transient
 * ASPSP_ERROR used to surface as SYNC_FAILED_MESSAGE, whose "förnya
 * anslutningen" advice costs a BankID round trip and fixes nothing (#2202).
 */
export const BANK_UNAVAILABLE_MESSAGE =
  'Banken svarade inte just nu (tillfälligt fel hos banken). Försök igen om en stund. Anslutningen behöver inte förnyas.'

/**
 * Thrown when a transactions fetch fails because the PSD2 session is dead
 * (closed/expired/invalid). Distinct from a plain fetch error so the sync
 * handler can flip the connection to 'expired' and prompt re-authorization
 * instead of surfacing a raw error the user can't act on. Carries the status
 * and raw body for logging. See isSessionExpiredResponse for the codes covered.
 */
export class SessionExpiredError extends Error {
  constructor(
    readonly status: number,
    readonly body: string
  ) {
    super(`Bank session expired (${status}): ${body}`)
    this.name = 'SessionExpiredError'
  }
}

/**
 * User-facing message when Enable Banking refused the application's
 * credentials (ProviderCredentialError): about us, not the consent, so it
 * says explicitly that the connection does NOT need renewing.
 */
export const PROVIDER_CREDENTIALS_REFUSED_MESSAGE =
  'Bankleverantören släppte inte in oss just nu. Försök igen om en stund. Anslutningen behöver inte förnyas.'

/**
 * Thrown when Enable Banking (or the connector in front of it) refused OUR
 * credentials: a 401/403 that names no session (isCredentialRejection). Not
 * a dead consent and not a bank problem: the row is left exactly as it is
 * (no status flip, no error_message, no renewal advice), the caller answers
 * "try again later", and the cron's circuit breaker stops the run once two
 * connections have seen it (provider-circuit.ts). Carries the raw body for
 * the server log only.
 */
export class ProviderCredentialError extends Error {
  constructor(
    readonly status: number,
    readonly body: string
  ) {
    super(`Enable Banking refused the application credentials (${status})`)
    this.name = 'ProviderCredentialError'
  }
}

/**
 * Thrown when the ASPSP rejected the transactions request and narrowing the
 * history window is not the answer (issue #2202):
 *
 *  - 'window-already-accepted': the rejected window is no wider than one this
 *    account has fetched successfully before (StoredAccount.accepted_history_days),
 *    so width is not the problem; the bank is refusing for its own reasons.
 *  - 'ladder-exhausted': every narrower window was refused too.
 *  - 'rate-limited': the bank answered 429. A quota, not a broken connection:
 *    an untyped 429 used to park the row in 'error', which the cron never
 *    selects again. `dailyQuota` and `retryAfterSeconds` size the cooldown
 *    (lib/sync-lease.ts).
 *
 * Either way the sync should say "try again later" and must not flip the
 * connection to expired/error or prompt a consent renewal. The message keeps
 * the `Failed to get transactions (status)` prefix so existing log matching
 * still works; carries the raw body for the server log only.
 */
export class AspspUnavailableError extends Error {
  constructor(
    readonly status: number,
    readonly body: string,
    readonly reason: 'window-already-accepted' | 'ladder-exhausted' | 'rate-limited',
    readonly dateFrom: string | undefined,
    readonly rateLimit?: { dailyQuota: boolean; retryAfterSeconds?: number }
  ) {
    super(`Failed to get transactions (${status}), bank unavailable [${reason}]: ${body}`)
    this.name = 'AspspUnavailableError'
  }
}

/**
 * Thrown when the connector hop itself failed: the Accounted Connect service
 * answered with an error envelope other than a dead session, timed out, could
 * not be reached, or answered 200 with a body that fails the wire contract.
 * None of these say anything about the PSD2 session, so callers treat it like
 * AspspUnavailableError: retryable, no status flip, no renewal advice. On
 * 2026-09-04 a contract mismatch parked four canary companies in 'error' with
 * "förnya anslutningen" and cost them BankID round trips that fixed nothing.
 * `issues` carries the failing field paths so the service side can be fixed
 * from the server log instead of guessed at. `body` (head of the response) is
 * kept for a debugger with the object in hand and is deliberately absent from
 * the message and from every log line: a connector response can carry
 * transaction and personal data.
 */
export class ConnectorSyncError extends Error {
  constructor(
    readonly status: number | null,
    readonly code: string,
    readonly body: string,
    readonly issues?: string[]
  ) {
    super(
      code === 'CONNECTOR_BAD_SHAPE'
        ? `Connector bank sync answered with an unexpected shape: ${(issues ?? []).join('; ') || 'no issues reported'}`
        : `Connector bank sync failed (${status ?? 'no response'} ${code})`
    )
    this.name = 'ConnectorSyncError'
  }
}

/**
 * User-facing message for a ConnectorSyncError. Says explicitly that the
 * connection does NOT need renewing: the bank session is not the problem.
 */
export const CONNECTOR_UNAVAILABLE_MESSAGE =
  'Synkningen via Accounted Connect misslyckades tillfälligt. Försök igen om en stund. Anslutningen behöver inte förnyas.'

/**
 * Thrown when the instance has no route to Enable Banking: no connector key
 * and no complete own signing credentials. Swedish and written for the user:
 * the routes forward a thrown message to the client as `error`, and
 * getErrorMessage shows such a string only when it reads as Swedish written
 * for the user.
 */
export const BANK_NOT_CONFIGURED_MESSAGE =
  'Bankkoppling är inte inställd i den här installationen. Importera kontoutdraget som fil så länge.'

// API Helper

async function authenticatedFetch(
  endpoint: string,
  options: RequestInit = {}
): Promise<Response> {
  // Connector mode: a self-host with a connector key and no own Enable Banking
  // credentials routes every upstream call through the hosted bank proxy. The
  // proxy holds the real EB credentials and mints the JWT on its side, so the
  // instance sends the connector key as a Bearer token and NEVER calls
  // getAuthorizationHeader() (there is no private key to sign with here). When
  // this instance has its own EB credentials, or on hosted, bankConnectorMode()
  // returns null and the direct path below is byte-identical to before.
  const connector = bankConnectorMode()
  // No connector and no complete own client: this instance cannot reach
  // Enable Banking at all. Refuse here, at the one door every bank call goes
  // through, with a message a user can read. The signer would throw the name
  // of the missing environment variable, which the routes pass on to the
  // client; the names go to the log instead.
  if (!connector && !hasSigningCredentials()) {
    console.error('[enable-banking] Bank upstream not configured', {
      endpoint,
      hint: 'set ENABLE_BANKING_APP_ID and ENABLE_BANKING_PRIVATE_KEY (or their _PRODUCTION variants), or GNUBOK_CONNECTOR_KEY',
    })
    throw new Error(BANK_NOT_CONFIGURED_MESSAGE)
  }
  // The direct path sends Arcim's signed EB JWT: refuse a plaintext base URL
  // (accounted#21). The connector base is checked in lib/connect/instance/config.ts.
  const url = connector
    ? `${connector.baseUrl}${endpoint}`
    : `${requireHttpsUrl(ENABLE_BANKING_API_URL, 'ENABLE_BANKING_API_URL')}${endpoint}`
  const authorization = connector ? `Bearer ${connector.key}` : getAuthorizationHeader()
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)

  try {
    const response = await fetch(url, {
      ...options,
      signal: controller.signal,
      headers: {
        'Authorization': authorization,
        'Content-Type': 'application/json',
        // Connect reads the caller's contract version on every family.
        ...(connector ? { [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION } : {}),
        ...options.headers,
      },
    })

    return response
  } finally {
    clearTimeout(timeout)
  }
}

/**
 * Retry wrapper for idempotent read operations.
 * Retries on 502, 503, 504 and AbortError (timeout). A 429 is retried only
 * when the bank names a wait short enough to sit out inside this request
 * (INLINE_RETRY_AFTER_MAX_MS) and the limit is not a quota: a blind retry a
 * second later only spends more of a quota that is already gone. Every other
 * 429 is returned at once for the caller to type.
 */
async function authenticatedFetchWithRetry(
  endpoint: string,
  options: RequestInit = {}
): Promise<Response> {
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    try {
      const response = await authenticatedFetch(endpoint, options)
      if (response.status === 429) {
        // Read the body from a clone so the returned response stays consumable.
        const body = await response.clone().text().catch(() => '')
        const retryAfterMs = parseRetryAfter(response.headers.get('retry-after'))
        const quota = isQuotaLimit(body)
        const canWait =
          attempt < MAX_RETRIES && !quota && retryAfterMs !== null && retryAfterMs <= INLINE_RETRY_AFTER_MAX_MS
        // Never the body: a provider error can quote account identifiers.
        console.warn(`[enable-banking] 429 for ${endpoint}: ${canWait ? 'waiting out Retry-After' : 'not retrying'}`, {
          status: response.status,
          retryAfterMs,
          quota,
          bodyLength: body.length,
        })
        if (!canWait) return response
        await new Promise(resolve => setTimeout(resolve, retryAfterMs as number))
        continue
      }
      if (attempt < MAX_RETRIES && [502, 503, 504].includes(response.status)) {
        console.warn(`[enable-banking] Retrying ${endpoint} (attempt ${attempt + 1}/${MAX_RETRIES})`, {
          status: response.status,
          statusText: response.statusText,
        })
        await new Promise(resolve => setTimeout(resolve, RETRY_DELAY_MS * (attempt + 1)))
        continue
      }
      return response
    } catch (error: unknown) {
      const isAbort = error instanceof Error && error.name === 'AbortError'
      if (attempt < MAX_RETRIES && isAbort) {
        console.warn(`[enable-banking] Request timeout, retrying ${endpoint} (attempt ${attempt + 1}/${MAX_RETRIES})`)
        await new Promise(resolve => setTimeout(resolve, RETRY_DELAY_MS * (attempt + 1)))
        continue
      }
      console.error(`[enable-banking] Request failed for ${endpoint}`, {
        attempt,
        error: error instanceof Error ? error.message : String(error),
        name: error instanceof Error ? error.name : undefined,
        isTimeout: isAbort,
      })
      throw error
    }
  }
  // Unreachable, but satisfies TypeScript
  throw new Error('Max retries exceeded')
}

// API Functions

/**
 * Get list of supported banks (ASPSPs) for a country
 */
export async function getASPSPs(country: string = 'SE', psuType?: 'personal' | 'business'): Promise<ASPSP[]> {
  const resolvedPsuType = psuType || process.env.ENABLE_BANKING_PSU_TYPE || 'business'
  const isSandbox = ENABLE_BANKING_API_URL.includes('tilisy')
  const params = new URLSearchParams({
    country,
    sandbox: String(isSandbox),
    psu_type: resolvedPsuType,
  })
  const response = await authenticatedFetchWithRetry(`/aspsps?${params.toString()}`)

  if (!response.ok) {
    const body = await response.text()
    console.error('[enable-banking] getASPSPs failed', {
      status: response.status,
      statusText: response.statusText,
      body,
      country,
      psuType: resolvedPsuType,
      sandbox: isSandbox,
      apiUrl: ENABLE_BANKING_API_URL,
    })
    throw new Error(`Failed to fetch banks (${response.status})`)
  }

  const data = await response.json()
  return data.aspsps || []
}

/**
 * Pick the DECOUPLED auth method worth pinning explicitly, or undefined to let
 * Enable Banking run the ASPSP's default flow.
 *
 * A method is only pinned when pinning is both NECESSARY and APPLICABLE:
 *
 * - hidden_method === true: a hidden method is never used unless requested
 *   explicitly via auth_method, so pinning is the only way to reach it. That
 *   is the Handelsbanken case: its Mobile BankID (DECOUPLED) is hidden, and
 *   without pinning it corporate PSUs fail right after approving in the
 *   BankID app ("fel efter BankID"). A VISIBLE decoupled method is already
 *   part of the bank's own default flow; force-pinning it overrides a working
 *   default. That regression (from PR #854) broke Lunar-class banks: the user
 *   typed their personnummer on Enable Banking's page, was told to approve in
 *   the bank's app, and no approval request ever arrived.
 * - psu_types, when present and non-empty, must include the PSU type we are
 *   authorizing as: a method scoped to 'personal' must never be pinned for a
 *   'business' consent (and vice versa). A missing or empty psu_types means
 *   the method applies to all PSU types.
 */
export function selectPreferredAuthMethod(
  authMethods: AuthMethod[] | undefined,
  psuType: 'personal' | 'business'
): AuthMethod | undefined {
  return authMethods?.find(
    (m) =>
      m.approach === 'DECOUPLED' &&
      m.hidden_method === true &&
      (!m.psu_types || m.psu_types.length === 0 || m.psu_types.includes(psuType))
  )
}

/**
 * Resolve the auth method to pin for a given bank, with full metadata so the
 * caller can log approach/hidden_method/psu_types, or undefined to let Enable
 * Banking use the ASPSP's default flow. Selection rules live in
 * selectPreferredAuthMethod. Returns undefined on lookup failure so banks
 * that already work are untouched.
 */
export async function getPreferredAuthMethodDetails(
  aspspName: string,
  country: string,
  psuType: 'personal' | 'business'
): Promise<AuthMethod | undefined> {
  try {
    const aspsps = await getASPSPs(country, psuType)
    const aspsp = aspsps.find((a) => a.name === aspspName)
    return selectPreferredAuthMethod(aspsp?.auth_methods, psuType)
  } catch (error) {
    console.error('[enable-banking] getPreferredAuthMethodDetails failed; using ASPSP default', {
      aspspName,
      country,
      psuType,
      error: error instanceof Error ? error.message : String(error),
    })
    return undefined
  }
}

/**
 * The ASPSP's `maximum_consent_validity` (seconds) from the /aspsps list, or
 * undefined when the bank or the field is missing or the lookup fails (the
 * caller then keeps the 90-day default). Never throws.
 */
export async function getMaxConsentValidity(
  aspspName: string,
  country: string,
  psuType: 'personal' | 'business'
): Promise<number | undefined> {
  try {
    const aspsps = await getASPSPs(country, psuType)
    const limit = aspsps.find((a) => a.name === aspspName)?.maximum_consent_validity
    return typeof limit === 'number' ? limit : undefined
  } catch (error) {
    console.error('[enable-banking] getMaxConsentValidity failed; using default consent validity', {
      aspspName,
      country,
      psuType,
      error: error instanceof Error ? error.message : String(error),
    })
    return undefined
  }
}

/**
 * Start bank authorization flow
 *
 * @param aspspName - The name of the ASPSP (bank) exactly as returned from /aspsps
 * @param aspspCountry - The country code (e.g., 'SE')
 * @param redirectUrl - URL to redirect user after bank authorization
 * @param state - State parameter returned in callback (e.g., user ID)
 * @param psuType - Type of user: 'personal' or 'business'
 * @param authMethod - Optional Enable Banking auth_method name. When omitted,
 *   Enable Banking uses the ASPSP's visible default method. See
 *   getPreferredAuthMethodDetails for why we pin Mobile BankID at some banks.
 * @param maxConsentValiditySeconds - The ASPSP's `maximum_consent_validity`
 *   (see getMaxConsentValidity). Unknown keeps the 90-day default.
 */
export async function startAuthorization(
  aspspName: string,
  aspspCountry: string,
  redirectUrl: string,
  state: string,
  psuType: 'personal' | 'business' = 'personal',
  authMethod?: string,
  companyId?: string,
  credentials?: Record<string, string>,
  maxConsentValiditySeconds?: number
): Promise<AuthResponse> {
  // Request the longest consent the bank allows (capped at 180 days); 90 days
  // when the bank's limit is unknown. The stored consent_expires still comes
  // from the bank's own response (access.valid_until) in the callback.
  const validUntil = resolveConsentValidUntil(maxConsentValiditySeconds)

  const requestBody: {
    access: { valid_until: string }
    aspsp: { name: string; country: string }
    state: string
    redirect_url: string
    psu_type: 'personal' | 'business'
    auth_method?: string
    credentials?: Record<string, string>
    credentials_autosubmit?: boolean
  } = {
    access: {
      valid_until: validUntil.toISOString()
    },
    aspsp: {
      name: aspspName,
      country: aspspCountry
    },
    state,
    redirect_url: redirectUrl,
    psu_type: psuType
  }
  if (authMethod) {
    requestBody.auth_method = authMethod
  }
  // Credentials we already know (the company's organisationsnummer) go in
  // prefilled; Enable Banking's page still asks for the rest (the signer's
  // personnummer). autosubmit stays off so the person sees the value before
  // the bank flow starts; the page locks a prefilled field, so only a value
  // we know is right for this bank is ever sent.
  if (credentials && Object.keys(credentials).length > 0) {
    requestBody.credentials = credentials
    requestBody.credentials_autosubmit = false
  }

  // In connector mode the hosted bank proxy meters the per-company connection
  // quota, so it needs to know which company this authorization is for. This is
  // gated on bankConnectorMode(), NOT merely on companyId: on hosted and on
  // own-credentials self-hosts companyId is always set, and sending an internal
  // company UUID to the real Enable Banking API is both a needless behavior
  // change and an identifier leak to a third-party processor. Off the connector
  // path the direct request stays byte-identical.
  const authHeaders =
    companyId && bankConnectorMode() ? { [CONNECTOR_COMPANY_HEADER]: companyId } : undefined

  const send = (body: typeof requestBody) =>
    authenticatedFetch('/auth', {
      method: 'POST',
      body: JSON.stringify(body),
      ...(authHeaders ? { headers: authHeaders } : {}),
    })

  let sentBody = requestBody
  let response = await send(sentBody)

  // Prefilled credentials are a convenience, never a requirement: if the
  // upstream rejects the request with them (a 4xx: the shape or the value
  // is not what this ASPSP takes), start the authorization once more the
  // way it always worked, and let Enable Banking's page ask for the value.
  // A 5xx is upstream trouble either way and is not retried here.
  if (!response.ok && sentBody.credentials && response.status >= 400 && response.status < 500) {
    // The upstream body is not logged: a validation error can echo the
    // submitted value back, and a sole trader's companyId is a personnummer.
    console.warn('[enable-banking] startAuthorization rejected prefilled credentials; retrying without', {
      status: response.status,
      aspspName,
      aspspCountry,
      psuType,
      credentialKeys: Object.keys(sentBody.credentials),
    })
    const { credentials: _credentials, credentials_autosubmit: _autosubmit, ...bare } = sentBody
    void _credentials
    void _autosubmit
    sentBody = bare
    response = await send(sentBody)
  }

  if (!response.ok) {
    const body = await response.text()
    // A request that carried credentials gets neither its body nor the
    // upstream's echoed back into a log line or an error message: a sole
    // trader's companyId is their personnummer.
    const carriedCredentials = !!sentBody.credentials
    console.error('[enable-banking] startAuthorization failed', {
      status: response.status,
      statusText: response.statusText,
      body: carriedCredentials ? '[omitted: request carried credentials]' : body,
      aspspName,
      aspspCountry,
      psuType,
      redirectUrl,
      apiUrl: ENABLE_BANKING_API_URL,
      requestBody: JSON.stringify({
        ...sentBody,
        ...(carriedCredentials ? { credentials: '[redacted]' } : {}),
      }),
    })
    throw new Error(
      `Failed to start bank connection (${response.status})${carriedCredentials ? '' : `: ${body}`}`,
    )
  }

  return response.json()
}

/**
 * Create a session after user completes bank authorization
 *
 * @param code - The authorization code from callback
 * @param connectorState - The signed connector state echoed back through the
 *   hosted callback in connector mode. The bank proxy binds the /sessions
 *   exchange to the pending row it signed at /auth time (single-use, race-safe),
 *   so it is required in connector mode and absent on the direct path.
 */
export async function createSession(code: string, connectorState?: string): Promise<SessionResponse> {
  const response = await authenticatedFetch('/sessions', {
    method: 'POST',
    body: JSON.stringify(connectorState ? { code, connector_state: connectorState } : { code })
  })

  if (!response.ok) {
    const body = await response.text()
    console.error('[enable-banking] createSession failed', {
      status: response.status,
      statusText: response.statusText,
      body,
      hasCode: !!code,
      codeLength: code?.length,
      apiUrl: ENABLE_BANKING_API_URL,
    })
    throw new Error(`Failed to create bank session (${response.status}): ${body}`)
  }

  return response.json()
}

/**
 * Get session details
 *
 * @param sessionId - The session ID
 */
export async function getSession(sessionId: string): Promise<SessionResponse> {
  const response = await authenticatedFetchWithRetry(`/sessions/${sessionId}`)

  if (!response.ok) {
    const body = await response.text()
    console.error('[enable-banking] getSession failed', {
      status: response.status,
      statusText: response.statusText,
      body,
      sessionId,
    })
    throw new Error(`Failed to get session (${response.status}): ${body}`)
  }

  return response.json()
}

/**
 * Session lifecycle values that mean the consent can no longer be used. Kept
 * deliberately narrow: an unrecognized status resolves to 'unknown' and leaves
 * the stored connection state untouched, because wrongly flipping a live
 * connection to 'expired' costs the user a full BankID re-authorization.
 */
const SESSION_DEAD_STATUSES = new Set([
  'CANCELLED',
  'CLOSED',
  'EXPIRED',
  'INVALID',
  'REJECTED',
  'REVOKED',
])

/**
 * Session lifecycle values that mean the consent is usable. Anything outside
 * both sets (including a response carrying no status at all) is 'unknown':
 * claiming 'alive' for a value we do not recognize would be asserting more
 * than the probe actually established.
 */
const SESSION_ALIVE_STATUSES = new Set(['AUTHORIZED', 'VALID', 'ACTIVE'])

export type SessionHealth = 'alive' | 'dead' | 'unknown'

/**
 * Ask Enable Banking whether a PSD2 session is still usable, without fetching
 * any account data.
 *
 * Until this existed, a connection only ever learned its session was dead by
 * TRYING to sync: a bank that invalidates a consent server-side (several
 * ASPSPs drop the previous session when the same PSU authorizes again) left
 * the row sitting at status 'active' with a stale last_synced_at, so the UI
 * kept presenting old balances as current. Never throws: probing is a
 * best-effort health signal, and 'unknown' is always a safe answer.
 */
export async function probeSessionHealth(sessionId: string): Promise<SessionHealth> {
  try {
    const response = await authenticatedFetchWithRetry(`/sessions/${sessionId}`)
    const body = await response.text()

    if (!response.ok) {
      if (isSessionExpiredResponse(response.status, body)) return 'dead'
      // The session record itself is gone: nothing left to sync with.
      if (response.status === 404) return 'dead'
      return 'unknown'
    }

    try {
      const parsed = JSON.parse(body) as SessionResponse
      const status = typeof parsed.status === 'string' ? parsed.status.toUpperCase() : null
      if (status && SESSION_DEAD_STATUSES.has(status)) return 'dead'
      if (status && SESSION_ALIVE_STATUSES.has(status)) return 'alive'
    } catch {
      // Unparseable body on a 200: treat as inconclusive, not as dead.
      return 'unknown'
    }
    return 'unknown'
  } catch (error) {
    console.warn('[enable-banking] probeSessionHealth failed', {
      sessionId,
      error: error instanceof Error ? error.message : String(error),
    })
    return 'unknown'
  }
}

/**
 * Delete/revoke a session
 *
 * @param sessionId - The session ID to revoke
 */
export async function deleteSession(sessionId: string): Promise<void> {
  const response = await authenticatedFetch(`/sessions/${sessionId}`, {
    method: 'DELETE'
  })

  if (!response.ok) {
    const body = await response.text()
    // A session Enable Banking has already dropped (404, a 401/403 naming
    // an expired/closed session, or a 400 whose error code is CLOSED_SESSION,
    // its answer to a DELETE of a session that is already closed) is the
    // expected answer when we revoke a connection whose PSD2 consent ran out:
    // every caller catches and carries on, so it does not belong in the
    // error panel.
    const alreadyGone = response.status === 404 || isSessionExpiredResponse(response.status, body)
      || (response.status === 400 && envelopeErrorCode(body) === 'CLOSED_SESSION')
    // Enable Banking is retired as a provider: our application is no longer
    // active there, and it refuses every call with exactly this 403. No
    // session of ours can be used under an inactive application, so it is
    // as good as gone and worth an info line, not an error on every
    // disconnect. Only this answer: any other 403 stays an error.
    const applicationInactive = response.status === 403
      && envelopeMessage(body) === APPLICATION_NOT_ACTIVE_MESSAGE
    const logLine = {
      status: response.status,
      statusText: response.statusText,
      body,
      sessionId,
    }
    if (applicationInactive) {
      console.info('[enable-banking] deleteSession: application not active at Enable Banking, session treated as gone', logLine)
    } else if (alreadyGone) {
      console.warn('[enable-banking] deleteSession: session already gone at Enable Banking', logLine)
    } else {
      console.error('[enable-banking] deleteSession failed', logLine)
    }
    throw new Error(`Failed to revoke session (${response.status}): ${body}`)
  }
}

/** The code of an Enable Banking error envelope ({"error":"CLOSED_SESSION", ...}), or null for any other body. */
function envelopeErrorCode(body: string): string | null {
  try {
    const { error } = (JSON.parse(body) ?? {}) as { error?: unknown }
    return typeof error === 'string' ? error : null
  } catch {
    // Not JSON, so no envelope and no code: deleteSession logs the raw body.
    return null
  }
}

/** Enable Banking's 403 message once our application is no longer active there. */
const APPLICATION_NOT_ACTIVE_MESSAGE = 'Application is not active'

/** The message of an Enable Banking error envelope ({"message":"...", ...}), or null for any other body. */
function envelopeMessage(body: string): string | null {
  try {
    const { message } = (JSON.parse(body) ?? {}) as { message?: unknown }
    return typeof message === 'string' ? message : null
  } catch {
    // Not JSON, so no envelope and no message: deleteSession logs the raw body.
    return null
  }
}

/**
 * Get account balances
 *
 * @param accountUid - The account UID (from session.accounts[].uid)
 * @param psu - The person who asked (./psu-headers.ts); omit for a background read.
 * @param backgroundRetry - Whether a bank that refuses the PSU headers is read
 *   again without them. That read counts against the account's daily balance
 *   calls, so a caller whose stored balance is still fresh passes false.
 */
export async function getAccountBalances(accountUid: string, psu?: PsuHeaders, backgroundRetry = true): Promise<Balance[]> {
  const endpoint = `/accounts/${accountUid}/balances`
  let response = await authenticatedFetchWithRetry(endpoint, psu ? { headers: psu } : {})

  if (!response.ok && psu && backgroundRetry) {
    const body = await response.clone().text().catch(() => '')
    if (isPsuHeaderRefusal(body)) {
      console.warn('[enable-banking] getAccountBalances: bank refused the PSU headers, reading in the background', {
        status: response.status,
        accountUid,
      })
      response = await authenticatedFetchWithRetry(endpoint)
    }
  }

  if (!response.ok) {
    const body = await response.text()
    console.error('[enable-banking] getAccountBalances failed', {
      status: response.status,
      statusText: response.statusText,
      body,
      accountUid,
    })
    throw new Error(`Failed to get account balances (${response.status}): ${body}`)
  }

  const data: BalanceResponse = await response.json()
  return data.balances || []
}

// Balance-type preference orders. ASPSPs report types either as camelCase
// names or ISO 20022 codes; both spellings of each type are accepted,
// case-insensitively. Booked answers "what has the bank settled", available
// answers "what can be spent right now" (the covering-decision number).
// closingBooked (settled, definitive) wins over expected, which wins over
// interimBooked (intraday booked): fall through to less-final booked types
// only when the stabler one is absent, and to the generic first-entry
// fallback only when no booked type exists at all.
const BOOKED_BALANCE_TYPES = ['closingbooked', 'clbd', 'expected', 'xpcd', 'interimbooked', 'itbd']
const AVAILABLE_BALANCE_TYPES = [
  'interimavailable',
  'itav',
  'closingavailable',
  'clav',
  'forwardavailable',
  'fwav',
]

function pickBalanceByType(balances: Balance[], preference: string[]): Balance | undefined {
  for (const type of preference) {
    const match = balances.find(b => b.balance_type?.toLowerCase() === type)
    if (match) return match
  }
  return undefined
}

/**
 * Get account balance from one BALANCES call: the booked amount (falling back
 * to the first reported balance, as before) plus the available amount when the
 * ASPSP reports one. One call: both figures come from the same quota-limited
 * response, so exposing `available` costs nothing extra.
 *
 * Returns null when the ASPSP reports NO balances at all. The old behavior
 * fabricated `amount: 0` here; once balances became user-facing ("how much
 * money is in the bank", covering decisions before payment runs) a fabricated
 * zero with a fresh timestamp is dangerous, so the caller keeps its previous
 * stored value instead.
 *
 * `referenceDate` and `type` are the bank's own day and type for the booked
 * amount (null when the bank gave no day): a closingBooked balance is the
 * close of that day, often yesterday, not of the day it was fetched.
 *
 * `accountCurrency`, when given, is the currency the account is stored
 * under: a balance the bank reports in another currency is never this
 * account's balance. An account without one fixed currency (PayPal reports
 * 'XXX', crm#1767) can come back with one balance per currency it holds, and
 * the first booked one, whatever its currency, was shown as the account's
 * kronor. A balance without a usable currency code stays a candidate, as
 * before. Only balances in other currencies: null, as for no balances.
 */
export async function getAccountBalance(
  accountUid: string,
  psu?: PsuHeaders,
  accountCurrency?: string,
  backgroundRetry = true,
): Promise<{ amount: number; referenceDate: string | null; type: string; available: number | null } | null> {
  const reported = await getAccountBalances(accountUid, psu, backgroundRetry)
  const wanted = usableCurrency(accountCurrency)
  const balances = wanted
    ? reported.filter(b => {
        const code = usableCurrency(b.balance_amount?.currency)
        return code === null || code === wanted
      })
    : reported

  // Prefer closingBooked, then expected, then first available
  const balance = pickBalanceByType(balances, BOOKED_BALANCE_TYPES) || balances[0]

  if (!balance) {
    return null
  }

  const availableBalance = pickBalanceByType(balances, AVAILABLE_BALANCE_TYPES)
  const available = availableBalance
    ? parseFloat(availableBalance.balance_amount.amount)
    : null

  return {
    amount: parseFloat(balance.balance_amount.amount),
    referenceDate: balance.reference_date || null,
    type: balance.balance_type,
    available: available != null && Number.isFinite(available) ? available : null,
  }
}

/**
 * Lookback windows (days before date_to) we step through when an ASPSP rejects
 * the requested transaction history. Descending so each fallback yields a
 * strictly narrower window. PSD2 obliges banks to ~90 days without fresh SCA;
 * the smaller rungs cover banks that cap below that.
 */
const ASPSP_HISTORY_FALLBACK_DAYS = [90, 60, 30] as const

/**
 * Per-account knowledge the caller can hand the pagination loop (#2202).
 */
export interface HistoryWindowOptions {
  /**
   * Widest window (whole days before date_to) this account's bank has
   * accepted before: StoredAccount.accepted_history_days. When set, a
   * rejected window that is no wider than this is reported as the bank being
   * unavailable (AspspUnavailableError) instead of narrowed, and a wider
   * rejected window jumps straight to this width instead of walking the
   * 90/60/30 ladder. Unset (first sync, legacy rows): the ladder runs as
   * before.
   */
  acceptedHistoryDays?: number
}

/**
 * Enable Banking wraps upstream-bank failures in a generic envelope, e.g.
 * {"code":400,"message":"Error interacting with ASPSP","error":"ASPSP_ERROR"}.
 * The envelope is the SAME for a history window beyond the bank's PSD2 limit
 * and for a bank that is refusing right now (maintenance, throttling, an
 * upstream error): the one sample of a transient failure on record carried
 * "detail":"Unknown error", exactly like a window rejection does. So the
 * string alone cannot tell the two apart; planFirstPageRecovery uses what the
 * account has accepted before to decide (issue #2202).
 */
function isAspspError(body: string): boolean {
  return body.includes('ASPSP_ERROR') || body.includes('interacting with ASPSP')
}

/**
 * Enable Banking's 422 {"error":"WRONG_TRANSACTIONS_PERIOD","detail":{"message":
 * "Invalid date range requested"}}: the bank refused the window. Every sample
 * on record (Nordea, 2026-10-28 07:00-08:52 UTC, eight syncs) was a 7-day
 * window ending on the UTC date, which the same accounts answered the day
 * before and the day after, while Nordea also failed other calls (ASPSP_ERROR,
 * a 502 through Open Payments). So it is read like ASPSP_ERROR: a window this
 * account has answered before means the bank is refusing right now, a wider
 * one is narrowed toward what it has answered.
 */
function isWrongTransactionsPeriod(body: string): boolean {
  return body.includes('WRONG_TRANSACTIONS_PERIOD')
}

/**
 * Given the date_from we just tried, return the next strictly-narrower
 * date_from from ASPSP_HISTORY_FALLBACK_DAYS, anchored to date_to. Returns
 * undefined when no narrower window remains (or date_to is missing), which
 * ends the retry loop. The "strictly narrower" guard keeps the loop monotonic
 * and terminating even if the original window was already short.
 */
function nextNarrowerDateFrom(
  currentDateFrom: string | undefined,
  dateTo: string | undefined
): string | undefined {
  if (!dateTo) return undefined
  const anchor = new Date(`${dateTo}T00:00:00Z`)
  if (!Number.isFinite(anchor.getTime())) return undefined

  for (const days of ASPSP_HISTORY_FALLBACK_DAYS) {
    const candidate = new Date(anchor.getTime() - days * 24 * 60 * 60 * 1000)
      .toISOString()
      .split('T')[0]
    if (!currentDateFrom || candidate > currentDateFrom) {
      return candidate
    }
  }
  return undefined
}

/**
 * First-page recovery policy for getAllTransactionsWithRaw. Fallbacks
 * apply only to the very first request (page 0, no continuation_key): a
 * continuation_key is scoped to the window/strategy that produced it, so the
 * query is never rewritten mid-pagination.
 *
 * The window cases take a 400 ASPSP_ERROR and a 422 WRONG_TRANSACTIONS_PERIOD
 * alike (isWrongTransactionsPeriod).
 *
 *  - 'drop-strategy'     : an unsupported strategy enum: retry the same window.
 *  - 'narrow'            : the ASPSP rejected the history window: retry with a
 *                          narrower date_from (the bank caps history below the
 *                          ask). With a known accepted width the retry jumps
 *                          straight to it; without one it steps down the
 *                          90/60/30 ladder.
 *  - 'aspsp-unavailable' : the ASPSP rejected a window it has accepted before,
 *                          or every narrower window too: width is not the
 *                          problem, the bank is refusing right now. The caller
 *                          throws AspspUnavailableError (#2202).
 *  - 'give-up'           : nothing left to try; the caller should rethrow.
 */
type FirstPageRecovery =
  | { type: 'drop-strategy' }
  | { type: 'narrow'; dateFrom: string }
  | { type: 'aspsp-unavailable'; reason: AspspUnavailableError['reason'] }
  | { type: 'give-up' }

function planFirstPageRecovery(args: {
  status: number
  body: string
  page: number
  hasContinuationKey: boolean
  activeStrategy: TransactionsFetchStrategy | undefined
  activeDateFrom: string | undefined
  dateTo: string | undefined
  acceptedHistoryDays: number | undefined
}): FirstPageRecovery {
  const {
    status,
    body,
    page,
    hasContinuationKey,
    activeStrategy,
    activeDateFrom,
    dateTo,
    acceptedHistoryDays,
  } = args
  if (page !== 0 || hasContinuationKey) return { type: 'give-up' }
  const periodRefused = status === 422 && isWrongTransactionsPeriod(body)
  if (status !== 400 && !periodRefused) return { type: 'give-up' }
  // Drop an unsupported strategy first: preserves the full requested window.
  if (activeStrategy) return { type: 'drop-strategy' }
  if (!periodRefused && !isAspspError(body)) return { type: 'give-up' }

  // A window this account has fetched before is the strongest signal on hand
  // that width is not the problem: stop after this one call. Wider than that:
  // retry once at the known-good width, which is the cheapest test with the
  // best odds, instead of spending three rungs on a bank that is saying no.
  const requestedDays = historyWindowDays(activeDateFrom, dateTo)
  if (acceptedHistoryDays !== undefined && requestedDays !== undefined) {
    if (requestedDays <= acceptedHistoryDays) {
      return { type: 'aspsp-unavailable', reason: 'window-already-accepted' }
    }
    const dateFrom = dateFromDaysBefore(dateTo, acceptedHistoryDays)
    if (dateFrom) return { type: 'narrow', dateFrom }
  }

  // No accepted width on record (first sync, legacy rows): step date_from
  // toward date_to (e.g. Danske past ~90 days) so a partial sync survives.
  const dateFrom = nextNarrowerDateFrom(activeDateFrom, dateTo)
  if (dateFrom) return { type: 'narrow', dateFrom }
  return { type: 'aspsp-unavailable', reason: 'ladder-exhausted' }
}

/** Log and build the error the pagination loop throws on 'aspsp-unavailable'. */
function bankUnavailable(
  accountUid: string,
  status: number,
  body: string,
  reason: AspspUnavailableError['reason'],
  activeDateFrom: string | undefined,
  dateTo: string | undefined
): AspspUnavailableError {
  console.warn('[enable-banking] ASPSP refused a request that narrowing cannot fix; treating the bank as unavailable', {
    accountUid,
    reason,
    dateFrom: activeDateFrom,
    dateTo,
    status,
    body,
  })
  return new AspspUnavailableError(status, body, reason, activeDateFrom)
}

/** A Retry-After beyond this is treated as malformed, not obeyed. */
const RETRY_AFTER_MAX_MS = 24 * 60 * 60 * 1000

/**
 * Retry-After per RFC 9110: delay-seconds or an HTTP-date. Returns the delay
 * in ms from `now`, or null when the header is missing, malformed, or beyond
 * RETRY_AFTER_MAX_MS. A date in the past is a valid "now": 0.
 */
export function parseRetryAfter(header: string | null | undefined, now: number = Date.now()): number | null {
  const value = header?.trim()
  if (!value) return null
  let delayMs: number
  if (/^\d+$/.test(value)) {
    delayMs = Number(value) * 1000
  } else {
    // Date.parse accepts far more than an HTTP-date ("12", "1.5"); require
    // the shape of one so a stray number is not read as a year.
    if (!/[a-z]{3}/i.test(value)) return null
    const at = Date.parse(value)
    if (!Number.isFinite(at)) return null
    delayMs = Math.max(0, at - now)
  }
  return Number.isFinite(delayMs) && delayMs <= RETRY_AFTER_MAX_MS ? delayMs : null
}

/**
 * Quota-type limits cannot clear within a request or within the hour: the
 * PSD2 unattended quota is a handful of calls per DAY (observed: "Consent
 * daily limit 4 is exceeded", ASPSP_RATE_LIMIT_EXCEEDED).
 */
function isQuotaLimit(body: string): boolean {
  return /daily limit/i.test(body) || body.includes('ASPSP_RATE_LIMIT_EXCEEDED')
}

/** Build the error every transaction fetch path throws on a 429 (direct, and the connector relaying the bank's). */
export function bankRateLimited(
  response: Response,
  body: string,
  activeDateFrom: string | undefined
): AspspUnavailableError {
  const retryAfterMs = parseRetryAfter(response.headers.get('retry-after'))
  return new AspspUnavailableError(response.status, body, 'rate-limited', activeDateFrom, {
    dailyQuota: isQuotaLimit(body),
    ...(retryAfterMs !== null && retryAfterMs > 0 ? { retryAfterSeconds: Math.ceil(retryAfterMs / 1000) } : {}),
  })
}

/**
 * Get all transactions with raw JSON responses for archival.
 * Returns both parsed transactions and the raw response strings.
 *
 * If `strategy` is provided and the API rejects it with a 400 on the first
 * request, retry once without `strategy` so unknown enum values can't break
 * the sync. Logs a warning when the fallback fires.
 *
 * If the ASPSP then still rejects the first page with an ASPSP_ERROR (typically
 * a history window beyond the bank's PSD2 limit, e.g. Danske past ~90 days),
 * progressively narrow date_from toward date_to (90→60→30 days, or straight to
 * options.acceptedHistoryDays when the account has one) so a partial sync of
 * the recent window survives instead of failing outright. Logs a warning on
 * each narrowing. A rejection that narrowing cannot fix throws
 * AspspUnavailableError (see planFirstPageRecovery).
 *
 * The result names the date_from the bank finally ANSWERED (effectiveDateFrom)
 * next to the one that was asked for, so a truncated window is visible to the
 * caller instead of looking like a complete sync (#2202).
 */
export interface TransactionsWithRaw {
  transactions: Transaction[]
  rawPages: string[]
  /** The date_from the caller asked for. */
  requestedDateFrom: string | undefined
  /** The date_from the bank answered: equal to requestedDateFrom unless narrowed. */
  effectiveDateFrom: string | undefined
  /** True when the bank refused the requested window and a narrower one was used. */
  narrowed: boolean
  /**
   * True when paging stopped at MAX_PAGINATION_PAGES while the bank still
   * handed out a continuation key: the bank had not finished, so the window is
   * incomplete (PH 195). Enable Banking may answer page after page of empty
   * transactions with a key (its documented contract: keep calling until no
   * key comes back), so an empty result here says nothing about the account.
   */
  truncated: boolean
}

export async function getAllTransactionsWithRaw(
  accountUid: string,
  dateFrom?: string,
  dateTo?: string,
  strategy?: TransactionsFetchStrategy,
  options?: HistoryWindowOptions & {
    /** The person who asked (./psu-headers.ts); omit for a background read. */
    psu?: PsuHeaders
  }
): Promise<TransactionsWithRaw> {
  const allTransactions: Transaction[] = []
  const rawPages: string[] = []
  let continuationKey: string | undefined
  let page = 0
  let activeStrategy = strategy
  // date_from is narrowed in place when the ASPSP rejects the window (below).
  let activeDateFrom = dateFrom
  // Dropped once if the bank refuses them; the read then goes on in the background.
  let activePsu = options?.psu

  while (true) {
    const params = new URLSearchParams()
    if (activeDateFrom) params.set('date_from', activeDateFrom)
    if (dateTo) params.set('date_to', dateTo)
    if (continuationKey) params.set('continuation_key', continuationKey)
    if (activeStrategy) params.set('strategy', activeStrategy)
    params.set('limit', String(DEFAULT_PAGE_SIZE))

    const queryString = params.toString()
    const endpoint = `/accounts/${accountUid}/transactions${queryString ? `?${queryString}` : ''}`

    const response = await authenticatedFetchWithRetry(endpoint, activePsu ? { headers: activePsu } : {})

    if (!response.ok) {
      const body = await response.text()
      // Before any other recovery: a refused PSU header says nothing about
      // the strategy or the window, so the same request goes again without.
      if (activePsu && isPsuHeaderRefusal(body)) {
        console.warn('[enable-banking] getAllTransactionsWithRaw: bank refused the PSU headers, reading in the background', {
          status: response.status,
          accountUid,
          page,
        })
        activePsu = undefined
        continue
      }
      const recovery = planFirstPageRecovery({
        status: response.status,
        body,
        page,
        hasContinuationKey: !!continuationKey,
        activeStrategy,
        activeDateFrom,
        dateTo,
        acceptedHistoryDays: options?.acceptedHistoryDays,
      })
      if (recovery.type === 'drop-strategy') {
        console.warn('[enable-banking] strategy rejected by API, retrying without strategy', {
          accountUid,
          strategy: activeStrategy,
          body,
        })
        activeStrategy = undefined
        continue
      }
      if (recovery.type === 'narrow') {
        console.warn('[enable-banking] ASPSP rejected history window, retrying with narrower date_from', {
          accountUid,
          previousDateFrom: activeDateFrom,
          nextDateFrom: recovery.dateFrom,
          dateTo,
          body,
        })
        activeDateFrom = recovery.dateFrom
        continue
      }
      if (recovery.type === 'aspsp-unavailable') {
        throw bankUnavailable(accountUid, response.status, body, recovery.reason, activeDateFrom, dateTo)
      }
      // An expired PSD2 session is an expected end of life for a consent, not
      // a failure: SessionExpiredError below flips the connection to 'expired'
      // and asks the user to re-authorize. Log it at warn so only the genuine
      // ASPSP/upstream failures reach the error panel.
      const sessionExpired = isSessionExpiredResponse(response.status, body)
      const logLine = {
        status: response.status,
        statusText: response.statusText,
        body,
        accountUid,
        dateFrom: activeDateFrom,
        dateTo,
        strategy: activeStrategy,
        page,
        hasContinuationKey: !!continuationKey,
      }
      if (sessionExpired) {
        console.warn('[enable-banking] getAllTransactionsWithRaw: bank session expired', logLine)
        throw new SessionExpiredError(response.status, body)
      }
      // A 401/403 naming no session is the application being refused, not
      // this consent: typed so no caller flips the row or asks for a renewal,
      // and so the cron can stop a run that would only repeat it.
      if (isCredentialRejection(response.status, body)) {
        console.warn('[enable-banking] getAllTransactionsWithRaw: application credentials refused', logLine)
        throw new ProviderCredentialError(response.status, body)
      }
      if (response.status === 429) {
        console.warn('[enable-banking] getAllTransactionsWithRaw: bank rate limit', logLine)
        throw bankRateLimited(response, body, activeDateFrom)
      }
      console.error('[enable-banking] getAllTransactionsWithRaw failed', logLine)
      throw new Error(`Failed to get transactions (${response.status}): ${body}`)
    }

    const rawText = await response.text()
    rawPages.push(rawText)

    const data: TransactionsResponse = JSON.parse(rawText)
    allTransactions.push(...data.transactions)
    continuationKey = data.continuation_key
    page++

    if (!continuationKey) break
    if (page >= MAX_PAGINATION_PAGES) {
      console.warn(`[enable-banking] Pagination cap reached (${MAX_PAGINATION_PAGES} pages) for account ${accountUid}`)
      break
    }
  }

  return {
    transactions: allTransactions,
    rawPages,
    requestedDateFrom: dateFrom,
    effectiveDateFrom: activeDateFrom,
    narrowed: activeDateFrom !== dateFrom,
    // The loop only ends with a key in hand at the cap.
    truncated: Boolean(continuationKey),
  }
}

/**
 * Convert Enable Banking transaction to legacy format
 */
export function convertTransaction(tx: Transaction, accountCurrency: string): BankTransaction {
  const rawAmount = parseFloat(tx.transaction_amount.amount)

  // Use credit_debit_indicator to determine sign
  // CRDT = credit (money in) = positive
  // DBIT = debit (money out) = negative
  const isCredit = tx.credit_debit_indicator === 'CRDT'
  const amount = isCredit ? Math.abs(rawAmount) : -Math.abs(rawAmount)

  // Get counterparty name from creditor/debtor objects or direct fields
  const creditorName = tx.creditor?.name || tx.creditor_name
  const debtorName = tx.debtor?.name || tx.debtor_name

  // Enable Banking's codes arrive as { description, code, sub_code } objects.
  // Flatten them ONCE here, with the rule the Connect service applies on its
  // side (normalizeBankTransactionCode), so the label derivation below sees a
  // string and the ledger column receives text, not the object's JSON.
  const bankTransactionCode = normalizeBankTransactionCode(tx.bank_transaction_code) ?? undefined
  const proprietaryBankTransactionCode =
    normalizeBankTransactionCode(tx.proprietary_bank_transaction_code) ?? undefined

  // The bank's dates as Swedish days (bankBookingDay): a date as written, a
  // date-time with an offset on the day it fell on in Stockholm.
  const bookingDate = bankBookingDay(tx.booking_date)
  const valueDate = bankBookingDay(tx.value_date)

  return {
    id: tx.entry_reference || tx.transaction_id || `${tx.booking_date}_${rawAmount}`,
    date: valueDate || bookingDate || todayIsoStockholm(),
    booking_date: bookingDate || valueDate || todayIsoStockholm(),
    amount,
    currency: tx.transaction_amount.currency || accountCurrency,
    // Fallback chain: bank's payment message → counterparty name → a Swedish
    // label derived from the ISO 20022 / MCC codes the bank DID send (card
    // purchases, ATM, fees, interest) → 'Okänd transaktion'. The final fallback
    // is also normalized at the ingest boundary, so any leftover lands as the
    // same Swedish neutral.
    description: tx.remittance_information?.filter(r => r.trim()).join(' ') ||
                 (isCredit ? debtorName : creditorName) ||
                 deriveTransactionLabel({
                   bankTransactionCode,
                   proprietaryBankTransactionCode,
                   mcc: tx.merchant_category_code,
                   isCredit,
                 }) ||
                 FALLBACK_DESCRIPTION,
    counterparty_name: isCredit ? debtorName : creditorName,
    reference: tx.reference_number?.trim() || undefined,
    value_date: valueDate || undefined,
    provider_transaction_id: tx.entry_reference || tx.transaction_id || undefined,
    counterparty_account: isCredit
      ? pickAccountIdentifier(tx.debtor_account, tx.debtor_account_additional_identification)
      : pickAccountIdentifier(tx.creditor_account, tx.creditor_account_additional_identification),
    merchant_category_code: tx.merchant_category_code,
    bank_transaction_code: bankTransactionCode,
    proprietary_bank_transaction_code: proprietaryBankTransactionCode,
  }
}

/**
 * Whether the current configuration targets the sandbox API
 */
export function isSandboxMode(): boolean {
  return ENABLE_BANKING_API_URL.includes('tilisy')
}

// Utility functions

/**
 * Check if consent is expiring soon (within 7 days)
 */
export function isConsentExpiringSoon(expiresAt: string | null): boolean {
  if (!expiresAt) return false

  const expiryDate = new Date(expiresAt)
  const warningDate = new Date()
  warningDate.setDate(warningDate.getDate() + 7)

  return expiryDate <= warningDate
}

/**
 * Get days until consent expires
 */
export function getDaysUntilExpiry(expiresAt: string | null): number | null {
  if (!expiresAt) return null

  const expiryDate = new Date(expiresAt)
  const now = new Date()
  const diffTime = expiryDate.getTime() - now.getTime()
  const diffDays = Math.ceil(diffTime / (1000 * 60 * 60 * 24))

  return Math.max(0, diffDays)
}
