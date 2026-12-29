/**
 * Connecting a bank with BankID through Open Payments (Connect's AIS family),
 * and keeping that connection: the service behind the operations in
 * lib/operations/bank-feed.ts and the session routes under
 * /api/bank/open-payments.
 *
 *   start      the consent is created at the bank and BankID started; the
 *              attempt is a 'pending' bank_connections row (aggregator
 *              open_payments, provider 'open_payments', bic, the consent id in
 *              session_id, the authorisation in authorization_id, everything
 *              else about the attempt in consent_attempt), so poll and
 *              restart take no body and a person can resume from Kopplingar.
 *              A bank that signs on its own page (redirect) gets the entry
 *              point's return URL (lib/bank-feed/return-url.ts) and answers
 *              the bank's page in the challenge; the browser comes back with
 *              the connection named and polls as for decoupled. The attempts
 *              nobody finished go first, each with the consents it names
 *              (dropAttempt);
 *   poll       fresh BankID data while pending; a valid consent's accounts
 *              are read and finalize_open_payments_consent makes the row
 *              await account selection (adopting the Enable Banking dedup
 *              scope; the bank's older Open Payments rows stay as they are);
 *              Svea's second consent (naming the chosen accounts) goes
 *              straight to active with the selection saved earlier;
 *   restart    a new BankID authorisation for the same consent (a new consent
 *              when the bank says the first is over);
 *   select     the same account selection every bank feed uses
 *              (resolvePsd2LedgerAccount, save_bank_account_selection), the
 *              bank's older Open Payments rows superseded by the save that
 *              activates the connection (never earlier, so leaving the
 *              account step keeps a working connection), the
 *              Enable Banking rows it takes over handed over (the one a
 *              switch named, and any reading only accounts this connection
 *              now reads: ./handover.ts), then the
 *              first import inline; Svea gets its second consent instead,
 *              started as the first was (the bank's page with the entry
 *              point's return when that is how the bank signs), the listing
 *              consent ended once the second is valid;
 *   switch     one account of an active connection on or off, the others
 *              saved as they are;
 *   sync       "Synka nu": one read with the person present;
 *   disconnect the shared disconnect RPC, then every consent the row names
 *              (consentsOf) ended at the bank under the revocation claim of
 *              the 'openpayments' namespace; a
 *              consent the bank did not end stays named on the removed row,
 *              asked again by the next attempt and by the daily retry
 *              (./unended-consents.ts).
 *
 * Connect counts one bank connection per company: a consent holds the place
 * until it is ended. A new consent that replaces one (a renewal's, Svea's
 * listing consent) names it on the creation, so Connect keeps the old one
 * live, outside that count, until the new one is valid, and ends it then.
 * When Connect refuses a new consent over the count all the same, other
 * consents hold the places: the removed rows' unended consents are ended and
 * the consent asked for once more when one was (createConsentReplacing,
 * releaseHeldConsents). The one it replaces is never ended for it: Connect
 * does not count that one, and a renewal's is the one the company still
 * reads with.
 *
 * The signer's personnummer comes from their BankID login or the number they
 * typed; it is sent to the bank and never logged. The number a consent was
 * created with is kept encrypted (bank_connection_psus,
 * lib/auth/resource-psu.ts) and sent on every later call to that consent:
 * several banks require the same PSU-ID throughout. A co-signer's own
 * authorisation on a partly signed consent carries the co-signer's number
 * and never replaces the kept one.
 */

import type { AisAccount, AisBankDetails, AisConsentCreated, AisConsentSigningProgress, AisConsentSigningStarted, AisParty } from '@accounted/connect-contract'
import { signerSourceOnFile } from '@/lib/auth/bankid-signer'
import { rememberConnectionPsu, storedConnectionPsu, type ConnectionPsuSource } from '@/lib/auth/resource-psu'
import { isCashAccountBusy, retryWhileCashAccountBusy } from '@/lib/bookkeeping/cash-account-busy'
import { isEntityType, usesPersonnummerAsOrgNumber } from '@/lib/company/entity-type'
import { aggregatorOf, AGGREGATOR_SESSION_NAMESPACE, LIVE_CONNECTION_STATUSES, OPEN_PAYMENTS_AGGREGATOR, OPEN_PAYMENTS_PROVIDER_SLUG } from '@/lib/bank-sync/aggregator'
import { disconnectBankConnection, readBankConfiguration, saveBankAccountSelection, type BankAccountSelection, type BankConfigurationSnapshot } from '@/lib/cash-accounts/configuration'
import { ensureChartAccount, putBackCashAccountName } from '@/lib/cash-accounts/invoice-payee'
import { resolvePsd2LedgerAccount } from '@/lib/cash-accounts/service'
import { normalizeIban, physicalAccountKey } from '@/lib/cash-accounts/ledger-slots'
import { refuseNewCardAtConnect, requireCardDecision } from '@/lib/cash-accounts/card-decision'
import { cardRowOfAccount, isCardLedgerAccount } from '@/lib/cash-accounts/card-ledger'
import { mapWithConcurrency } from '@/lib/concurrency'
import { endOfDayIsoStockholm } from '@/lib/dates/iso'
import { hasErrorEntry } from '@/lib/errors/structured-errors'
import { userFacingCode } from '@/lib/errors/user-facing'
import { eventBus } from '@/lib/events/bus'
import { requireCompanyAdmin } from '@/lib/operations/access'
import type { OperationContext, OperationOutcome, OperationWarning } from '@/lib/operations/types'
import type { SigningChallenge } from '@/lib/payments/initiation/provider'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { createServiceClient } from '@/lib/supabase/server'
import type { TriggerSyncResult } from '@/lib/bank-sync/trigger-sync-contract'
import { bankCoveredByOpenPayments } from './bank-coverage'
import { BANK_FEED_NOT_FOUND, BankFeedError, BankFeedRefusedError, ConsentOverError, getBankFeedConnect, type BankFeedConnect } from './connect'
import { openBankFeedDoor, reachesUncoveredBanks } from './door'
import { consentFailureText, OPEN_BANKING_FAILURE_TEXTS, refusalNamesReason } from './failure-text'
import { runOpenPaymentsSync } from './feed'
import { enableBankingRowsTakenOver, openPaymentsRowsTakenOver, type HandoverCandidate } from './handover'
import { firstImportRunning } from './lease'
import { buildBankFeedParty, psuTypeOf, UNATTENDED_SIGNER, type BankFeedSignerInput, type PartyResult, type PsuType } from './party'
import { BANK_CONNECT_SIGNATORY_TARGET, bankConnectReturnUrl, type BankConnectReturnTarget } from './return-url'
import { viaCanonicalOrigin } from '@/lib/connect/return-bounce'
import { getCanonicalAppOrigin } from '@/lib/domains/trusted-app-origin'
import type { BankFeedAccount } from './sync'

/** BankID in our screen (same_device, qr) or on the bank's own page (redirect). */
export type ConsentMethod = 'same_device' | 'qr' | 'redirect'
export type ConsentStep = 'identify' | 'consent' | null

/** The BankID attempt in flight, as the browser renders it. */
export interface AttemptView {
  authorisation_id: string | null
  method: ConsentMethod
  state: 'pending' | 'failed' | 'partially_authorised'
  challenge: SigningChallenge | null
  sca_status: string | null
  step: ConsentStep
  failure_code: string | null
  failure_text: string | null
}

export interface StartView {
  connection_id: string
  attempt: AttemptView
}

/** One account the consent reaches, with the ledger it would get. */
export interface ConsentAccountView {
  uid: string
  name: string | null
  iban: string | null
  bban: string | null
  currency: string
  usage: string | null
  /** The company's accounts (ORGA) start selected; the signer's own (PRIV) do not. */
  preselected: boolean
  enabled: boolean
  /** The BAS number a new account would get. */
  suggested_ledger_account: string | null
  /** The ledger of the cash account this company already books the same IBAN + currency on; null when none. */
  matches_existing: string | null
  /**
   * True when suggested_ledger_account is the number the stored account
   * already carries (a poll repeated after a selection was saved), not one
   * handed out now. The selection screen moves a fresh suggestion to follow
   * what the person ticks (components/bank-feed/account-selection.ts), never
   * a kept one.
   */
  ledger_kept: boolean
}

export interface PollView {
  connection_id: string
  state: 'pending' | 'valid' | 'partially_authorised' | 'failed'
  method: ConsentMethod
  challenge: SigningChallenge | null
  sca_status: string | null
  step: ConsentStep
  failure_code: string | null
  failure_text: string | null
  /** On valid, while the connection awaits account selection. */
  accounts?: ConsentAccountView[]
  consent_expires?: string | null
  /** Svea: the first consent only lists accounts; a second one naming the chosen ones follows. */
  needs_second_consent?: boolean
  /** The connection's status after this poll. */
  status: string
}

export interface ConnectionView {
  connection_id: string
  bank_name: string | null
  bic: string | null
  provider: string
  status: string
  consent_expires: string | null
  last_synced_at: string | null
  initial_sync_completed_at: string | null
  error_message: string | null
  accounts: Array<{ uid: string; name: string | null; iban: string | null; currency: string; enabled: boolean; ledger_account: string | null; usage: string | null }>
}

export interface OverviewView {
  available: boolean
  reason: 'no_connector' | 'not_in_pilot' | 'subscription' | 'sandbox' | null
  connections: ConnectionView[]
  /** The person has a personnummer on file (BankID login or remembered), so no typing is needed. Never the number itself. */
  signer_known: boolean
}

export interface SelectView {
  connection: ConnectionView
  /** The first import, when it finished inside the request; null when it runs on (sync_pending) or was not due. */
  sync: { imported: number; duplicates: number; from: string; to: string } | null
  sync_pending: boolean
  /** Svea: the second consent to sign; poll the connection again, then call sync. */
  attempt?: AttemptView
}

/** The consent is asked to last this long; the bank clamps it and validUntil comes back. */
export const CONSENT_DAYS = 180
/** A pending attempt older than this was abandoned, unless a second signatory is still to sign. */
export const STALE_ATTEMPT_MS = 60 * 60 * 1000
/**
 * How long the account selection waits for the first import before it
 * answers that the import runs on (sync_pending). A door that keeps the work
 * alive past its answer (keepAlive: the two select routes) answers after the
 * short wait: a two-year history with its matching passes ran up to four
 * minutes behind a spinner. A door without one is the only thing keeping the
 * import running, so it waits the long way.
 */
export const INITIAL_SYNC_ANSWER_MS = 20_000
export const INITIAL_SYNC_WAIT_MS = 240_000
/** Connections whose consents are ended in parallel when a person's account is erased. */
const CONSENT_END_CONCURRENCY = 4
/** Svea Bank lists accounts under a first consent and reads them under a second one naming them. */
export const SVEA_BIC = 'SVEASESS'
const LEDGER = /^19\d{2}$/
const MAX_ENABLED_ACCOUNTS = 50

/** What the row keeps about the attempt (bank_connections.consent_attempt). */
export interface ConsentAttempt {
  method?: ConsentMethod
  state?: 'pending' | 'failed' | 'partially_authorised'
  sca_status?: string | null
  failure_code?: string | null
  started_at?: string
  /** Svea: this consent only lists accounts. */
  listing_only?: boolean
  replace_connection_id?: string | null
  extended_history_days?: number | null
  /** Redirect: the entry point the browser comes back to, so a restart needs no body. */
  return_to?: BankConnectReturnTarget | null
  /**
   * Svea: the listing consent, ended once the second consent (naming the
   * chosen accounts) is valid, or with the row when that one never is. On a
   * removed connection: the bank did not end it, as unended_consent_id.
   */
  listing_consent_id?: string | null
  /**
   * A renewal: the Open Payments row whose consent this attempt's consent
   * replaces, so a restart that creates the consent anew names that consent
   * again (createConsentReplacing).
   */
  renews_connection_id?: string | null
  /**
   * The consent is partly signed and a co-signer signs now: their own
   * BankID, so the signing calls carry their number, not the one the consent
   * was created with. Cleared when a new consent is created for the row.
   */
  co_signing?: boolean
  /**
   * A removed connection only: its consent, which the bank did not end when
   * the connection was removed. Connect counts it against the company's one
   * bank connection until it is ended, so the next attempt ends it first
   * (releaseHeldConsents), and the daily retry asks for a company that does
   * not come back (./unended-consents.ts); cleared once it is.
   */
  unended_consent_id?: string | null
  /** Kept through finalize for the selection step (listing_only, replace_connection_id, extended_history_days, and Svea's chosen accounts). */
  selection?: {
    listing_only?: boolean
    replace_connection_id?: string | null
    extended_history_days?: number | null
    accounts?: Array<{ uid: string; enabled: boolean; ledger_account: string | null }>
    method?: ConsentMethod
    return_to?: BankConnectReturnTarget | null
  }
}

type Row = {
  id: string
  company_id: string
  user_id: string
  status: string
  aggregator?: string | null
  provider: string
  bic: string | null
  affiliated_aspsp_id: string | null
  psu_type: string | null
  bank_name: string | null
  session_id: string | null
  authorization_id: string | null
  consent_expires: string | null
  last_synced_at: string | null
  initial_sync_completed_at: string | null
  sync_lease_until?: string | null
  error_message: string | null
  accounts_data: BankFeedAccount[] | null
  consent_attempt: ConsentAttempt | null
}

const ROW_COLUMNS =
  'id, company_id, user_id, status, aggregator, provider, bic, affiliated_aspsp_id, psu_type, bank_name, session_id, authorization_id, consent_expires, last_synced_at, initial_sync_completed_at, sync_lease_until, error_message, accounts_data, consent_attempt'

/**
 * Every bank consent a row names, each once: the one it signs or reads with,
 * Svea's listing consent while the second one is signed, and one the bank
 * did not end when the connection was removed. Connect counts each as the
 * company's bank connection until it is ended, and nothing but the row names
 * them: whatever drops a row ends all of them.
 */
function consentsOf(row: Pick<Row, 'session_id' | 'consent_attempt'>): string[] {
  const named = [row.session_id, row.consent_attempt?.listing_consent_id, row.consent_attempt?.unended_consent_id]
  return [...new Set(named.filter((consentId): consentId is string => Boolean(consentId)))]
}

/** The removed connections that still name a consent (consentsOf: their session_id is cleared), as a PostgREST or(). */
const NAMES_UNENDED_CONSENT = 'consent_attempt->>listing_consent_id.not.is.null,consent_attempt->>unended_consent_id.not.is.null'

type Failure = Extract<OperationOutcome<never>, { ok: false }>

/** Connect's refusal when the company already holds its one bank connection (or an attempt in progress). */
const CONNECTOR_QUOTA_EXCEEDED = 'CONNECTOR_QUOTA_EXCEEDED'

/** Connect's refusal when the connector key already serves all the companies it covers. */
const CONNECTOR_COMPANY_LIMIT = 'CONNECTOR_COMPANY_LIMIT'

/**
 * Connect's refusals about the connector key itself and its company list
 * (the company is not on the list, the connection was made for another
 * organisationsnummer, the company's day is used up, the key's paid period
 * is over). Not the bank's refusal: each is answered under its own code,
 * which lib/errors/structured-errors.ts has a sentence for.
 */
const CONNECTOR_KEY_REFUSALS: ReadonlySet<string> = new Set([
  CONNECTOR_COMPANY_LIMIT,
  'CONNECTOR_COMPANY_NOT_LISTED',
  'CONNECTOR_COMPANY_MISMATCH',
  'CONNECTOR_COMPANY_DAILY_LIMIT',
  'CONNECTOR_PERIOD_ENDED',
])

function isQuotaRefusal(error: unknown): boolean {
  return error instanceof BankFeedError && error.code === CONNECTOR_QUOTA_EXCEEDED
}

function providerFailure(error: unknown, log?: Pick<OperationContext['log'], 'warn'>): Failure {
  if (error instanceof ConsentOverError) return { ok: false, code: 'BANK_CONSENT_OVER', details: { provider_code: error.providerCode } }
  if (error instanceof BankFeedError) {
    if (error.code === BANK_FEED_NOT_FOUND) return { ok: false, code: 'BANK_CONSENT_CHANGED', details: { provider_code: error.providerCode } }
    // One bank connection per company: another connection, or an attempt
    // still in progress, holds the place. Not the bank's refusal.
    if (error.code === CONNECTOR_QUOTA_EXCEEDED) return { ok: false, code: 'BANK_CONNECTION_IN_PROGRESS' }
    // The connector key does not cover the company (it covers no more, or
    // the company is not on its list), or the company's day or the key's
    // period is over. Not the bank's refusal either.
    if (CONNECTOR_KEY_REFUSALS.has(error.code)) return { ok: false, code: error.code }
    // The bank's own code reaches the log: the response names it only in
    // details, and the route logs the generic refusal.
    log?.warn('bank provider refused', { code: error.code, provider_code: error.providerCode, status: error.status, retryable: error.retryable })
    // A code the provider has a sentence for is that sentence on screen
    // (Nordea Corporate Netbank's missing logon id, Handelsbanken's missing
    // third-party access, a mismatched agreement, ...): most are fixed by the
    // person at the bank, which the generic refusal never tells them.
    const known = error.providerCode ? OPEN_BANKING_FAILURE_TEXTS[error.providerCode.trim().toUpperCase()] : undefined
    return {
      ok: false,
      code: error.retryable ? 'BANK_PROVIDER_UNAVAILABLE' : 'BANK_PROVIDER_REFUSED',
      details: { provider_code: error.providerCode ?? error.code, ...(error.providerCode ? { provider_text: consentFailureText(error.providerCode).sv } : {}) },
      ...(known ? { messageSv: known.sv } : {}),
    }
  }
  log?.warn('bank provider failed unexpectedly', { error: error instanceof Error ? error.message : String(error) })
  return { ok: false, code: 'BANK_PROVIDER_REFUSED', details: { provider_code: 'UNEXPECTED_ERROR' } }
}

/** A database refusal raised by name (the finalize, selection and supersede RPCs) keeps that name as its code. */
function databaseFailure(error: unknown): Failure {
  // A refusal written for the reader (the bank accounts the plan includes, lib/usage/gate.ts) keeps its sentence.
  const readable = userFacingCode(error)
  if (readable && hasErrorEntry(readable)) {
    const details = (error as { details?: unknown }).details
    return { ok: false, code: readable, messageSv: (error as Error).message, ...(details && typeof details === 'object' ? { details: details as Record<string, unknown> } : {}) }
  }
  const message = (error as { message?: unknown } | null)?.message
  if (typeof message === 'string' && hasErrorEntry(message)) return { ok: false, code: message }
  const code = (error as { code?: unknown } | null)?.code
  if (typeof code === 'string' && hasErrorEntry(code)) return { ok: false, code }
  if (code === 'P0002') return { ok: false, code: 'NOT_FOUND' }
  return { ok: false, code: 'INTERNAL_ERROR', error }
}

/**
 * Which BankID step the person is at, from the bank's SCA status as the
 * provider relays it: an identification first (authenticationStarted), then
 * the consent signing. Null when the status says neither.
 */
export function consentStep(scaStatus: string | null | undefined): ConsentStep {
  if (!scaStatus) return null
  if (/authentic|identif/i.test(scaStatus)) return 'identify'
  if (/authoris|started|sign|consent|scaMethodSelected/i.test(scaStatus)) return 'consent'
  return null
}

function toChallenge(challenge: AisConsentSigningStarted['challenge']): SigningChallenge | null {
  if (!challenge) return null
  return {
    approach: challenge.approach,
    autostartToken: challenge.autostartToken,
    qrData: challenge.qrData,
    qrImage: challenge.qrImage ?? null,
    redirectUrl: challenge.redirectUrl,
  }
}

function attemptView(
  method: ConsentMethod,
  authorisationId: string | null,
  progress: Pick<AisConsentSigningProgress, 'challenge' | 'failureCode' | 'scaStatus'> & { state: 'pending' | 'failed' | 'partially_authorised' },
): AttemptView {
  const failure = progress.state === 'failed' ? (progress.failureCode ?? 'SIGNING_UNSUCCESSFUL') : null
  return {
    authorisation_id: authorisationId,
    method,
    state: progress.state,
    challenge: progress.state === 'pending' ? toChallenge(progress.challenge) : null,
    sca_status: progress.scaStatus ?? null,
    step: progress.state === 'pending' ? consentStep(progress.scaStatus) : null,
    failure_code: failure,
    failure_text: failure ? consentFailureText(failure).sv : null,
  }
}

function connectionView(row: Row): ConnectionView {
  return {
    connection_id: row.id,
    bank_name: row.bank_name,
    bic: row.bic,
    provider: row.provider,
    status: row.status,
    consent_expires: row.consent_expires,
    last_synced_at: row.last_synced_at,
    initial_sync_completed_at: row.initial_sync_completed_at,
    error_message: row.error_message,
    accounts: (row.accounts_data ?? []).map((a) => ({
      uid: a.uid,
      name: a.name ?? null,
      iban: a.iban ?? null,
      currency: a.currency,
      enabled: a.enabled !== false,
      ledger_account: a.ledger_account ?? null,
      usage: a.usage ?? null,
    })),
  }
}

/** The consent grants access through its last day: the bank's day ends at midnight in Stockholm, not in UTC. */
function consentExpiresAt(validUntil: string): string {
  return endOfDayIsoStockholm(validUntil)
}

function validUntilRequested(now: number): string {
  return new Date(now + CONSENT_DAYS * 24 * 60 * 60 * 1000).toISOString().slice(0, 10)
}

/**
 * The consent's accounts as accounts_data entries. The company's accounts
 * (usage ORGA) start selected; the signer's own (PRIV) do not and keep only
 * what the picker shows (no balance, no owner name: accounts_data is readable
 * by every member of the company). When the bank reports no usage at all,
 * every account starts selected.
 */
export function toStoredAccounts(accounts: readonly AisAccount[], observedAt: string): Array<BankFeedAccount & { enabled: boolean }> {
  const anyUsage = accounts.some((a) => a.usage === 'ORGA' || a.usage === 'PRIV')
  return accounts.map((a) => {
    const enabled = anyUsage ? a.usage === 'ORGA' : true
    const entry: BankFeedAccount & { enabled: boolean } = { uid: a.uid, currency: a.currency.toUpperCase(), enabled }
    const iban = normalizeIban(a.iban)
    if (iban) entry.iban = iban
    if (a.bban) entry.bban = a.bban
    if (a.name) entry.name = a.name
    if (a.usage) entry.usage = a.usage
    if (!enabled) return entry
    if (a.balance !== null) {
      entry.balance = a.balance
      if (a.availableBalance !== null) entry.available_balance = a.availableBalance
      entry.balance_updated_at = observedAt
    }
    return entry
  })
}

/**
 * The consent's accounts, where one that no connection reads keeps the time
 * it was last read (its cash row's balance time) instead of getting this
 * listing's balance. Switched on at the renewal it is then asked for from
 * that day (accountIncrementalWindow), and does not count as read before it
 * is (lib/collections/bank-check.ts). With the listing's own time it got a
 * week, and a payment from before that stayed unseen.
 *
 * Not read is an account the company has switched off, and one left out at
 * an earlier renewal or whose connection was removed: that releases its row,
 * which then has no connection and is still enabled.
 */
function keepLastReadOfUnreadAccounts<T extends BankFeedAccount>(accounts: readonly T[], rows: readonly AccountStepCashRow[]): T[] {
  const read = new Set(rows.filter((r) => r.bank_connection_id && r.enabled !== false).map(physicalAccountKey))
  return accounts.map((account) => {
    const key = physicalAccountKey(account)
    if (!key || read.has(key)) return account
    const lastRead = rows.filter((r) => physicalAccountKey(r) === key).map((r) => r.balance_updated_at).filter((at): at is string => Boolean(at)).sort().at(-1)
    if (!lastRead) return account
    const kept: T = { ...account, balance_updated_at: lastRead }
    delete kept.balance
    delete kept.available_balance
    return kept
  })
}

async function loadRow(ctx: OperationContext, connectionId: string): Promise<Row | null> {
  const { data, error } = await ctx.supabase
    .from('bank_connections')
    .select(ROW_COLUMNS)
    .eq('id', connectionId)
    .eq('company_id', ctx.companyId)
    .eq('aggregator', OPEN_PAYMENTS_AGGREGATOR)
    .maybeSingle()
  if (error) throw error
  return (data as Row | null) ?? null
}

/**
 * The party for a call to the row's consent: the PSU-ID the consent was
 * created with first (bank_connection_psus), else the typed number or the one
 * on file. coSigner: a co-signer's own authorisation, carrying their number.
 */
async function partyFor(
  ctx: OperationContext,
  row: Pick<Row, 'id' | 'bic' | 'affiliated_aspsp_id' | 'psu_type'>,
  signer: BankFeedSignerInput,
  requireSigner: boolean,
  options: { coSigner?: boolean } = {},
) {
  return buildBankFeedParty(ctx.supabase, {
    companyId: ctx.companyId,
    bic: row.bic ?? '',
    affiliatedAspspId: row.affiliated_aspsp_id,
    psuType: row.psu_type,
    signer,
    userId: ctx.userId,
    requireSigner,
    connectionId: row.id,
    coSigner: options.coSigner === true,
  })
}

/**
 * Whether the row's attempt is a co-signer's: the consent was partly signed
 * before this BankID. It waits for them however their own try went, so such
 * an attempt is never swept as abandoned.
 */
export function isCoSigning(attempt: ConsentAttempt | null): boolean {
  return attempt?.state === 'partially_authorised' || attempt?.co_signing === true
}

/**
 * The party a consent is created with, for the method it will be signed
 * with. A bank that signs both ways fixes the flow when the consent is
 * created (TPP-Redirect-Preferred, the party's redirectPreferred): a consent
 * created for BankID in our screen refuses a signing on the bank's own page
 * ("request does not match the SCA flow the resource was created with", SEB,
 * every "Signera hos banken" from a phone, 2026-10-30 to 2026-11-10). So the
 * choice of the bank's page is made before the consent exists and goes with
 * it. A bank with one way to sign ignores the preference.
 */
export function consentPartyFor(party: AisParty, method: ConsentMethod): AisParty {
  return method === 'redirect' ? { ...party, redirectPreferred: true } : party
}

/**
 * A restart the bank refused without a reason the person can act on: the
 * provider gave no code we have a sentence for, or only its catch-all
 * (refusalNamesReason). What the banks answered there in production was
 * about the consent, never the person: "Cannot create consent authorisation
 * when consentStatus is Rejected" (FORMAT_ERROR), "A consent authorisation
 * already exist for consent ..." (UNEXPECTED_ERROR). Asking again for the
 * same consent never answers otherwise.
 */
function refusedWithoutReason(failure: Failure): boolean {
  if (failure.code !== 'BANK_PROVIDER_REFUSED') return false
  const code = failure.details?.provider_code
  return !refusalNamesReason(typeof code === 'string' ? code : null)
}

/** Keep the number a consent for the row was just created with (a new consent overwrites). */
async function rememberConsentPsu(ctx: OperationContext, connectionId: string, party: { party: AisParty; source: ConnectionPsuSource | null }): Promise<void> {
  if (!party.party.personalNumber) return
  await rememberConnectionPsu({ connectionId, companyId: ctx.companyId, personalNumber: party.party.personalNumber, source: party.source ?? 'typed' })
}

/**
 * Writes onto the attempt only while the row is the one that was read: the
 * same status and consent. One dropped meanwhile (dropAttempt) names its
 * consents in consent_attempt, and an older copy written over it would lose
 * them. The rows written: none when the row has changed.
 */
async function writeAttempt(ctx: OperationContext, row: Pick<Row, 'id' | 'status' | 'session_id'>, patch: Record<string, unknown>): Promise<number> {
  const query = ctx.supabase
    .from('bank_connections')
    .update(patch)
    .eq('id', row.id)
    .eq('company_id', ctx.companyId)
    .eq('aggregator', OPEN_PAYMENTS_AGGREGATOR)
    .eq('status', row.status)
  const { data, error } = await (row.session_id ? query.eq('session_id', row.session_id) : query.is('session_id', null)).select('id')
  if (error) throw error
  return (data ?? []).length
}

/**
 * Ends a consent just created for an attempt that was not written: no row
 * names it, so nothing else would. Best effort; an unsigned consent stops
 * holding a place at Connect after a quarter of an hour.
 */
async function endUnnamedConsent(ctx: OperationContext, connect: BankFeedConnect, connectionId: string, party: AisParty, consentId: string): Promise<void> {
  await connect.revokeConsent(ctx.companyId, { party, consentId }).catch((error: unknown) => {
    ctx.log.warn('bank consent no row names not ended', { connectionId, message: error instanceof Error ? error.message : String(error) })
  })
}

// ---------------------------------------------------------------------------
// banks, overview
// ---------------------------------------------------------------------------

export interface BankView {
  bic: string
  name: string
  logo_url: string | null
  decoupled: boolean | null
  redirect: boolean | null
  /** Open Payments reaches the bank for this company: not on the coverage list (./bank-coverage.ts), or the company is in the pilot for those (reachesUncoveredBanks). */
  reached: boolean
}

export async function listBankFeedBanks(ctx: OperationContext): Promise<OperationOutcome<{ banks: BankView[] }>> {
  const door = await openBankFeedDoor(ctx)
  if (!door.ok) return { ok: false, code: 'OPEN_BANKING_NOT_AVAILABLE', details: { reason: door.reason } }
  try {
    const banks = await door.connect.banks(ctx.companyId)
    const pilot = reachesUncoveredBanks(ctx.companyId)
    return {
      ok: true,
      data: {
        banks: banks.map((b) => ({
          bic: b.bic, name: b.name, logo_url: b.logoUrl, decoupled: b.decoupled, redirect: b.redirect, reached: pilot || bankCoveredByOpenPayments(b.name),
        })),
      },
    }
  } catch (error) {
    return providerFailure(error, ctx.log)
  }
}

/** One bank's details as the flow needs them: how a person signs there, and the sparbanker behind a shared BIC. */
export interface BankDetailsView {
  bic: string
  name: string
  decoupled: boolean | null
  redirect: boolean | null
  affiliates: Array<{ id: string; name: string }>
  transaction_history_max_days: number | null
  extended_transaction_history_max_days: number | null
}

function bankDetailsView(bank: AisBankDetails): BankDetailsView {
  return {
    bic: bank.bic,
    name: bank.name,
    decoupled: bank.decoupled,
    redirect: bank.redirect,
    affiliates: bank.affiliates.map((a) => ({ id: a.id, name: a.name })),
    transaction_history_max_days: bank.transactionHistoryMaxDays,
    extended_transaction_history_max_days: bank.extendedTransactionHistoryMaxDays,
  }
}

export async function getBankFeedBankDetails(ctx: OperationContext, bic: string): Promise<OperationOutcome<BankDetailsView>> {
  const door = await openBankFeedDoor(ctx)
  if (!door.ok) return { ok: false, code: 'OPEN_BANKING_NOT_AVAILABLE', details: { reason: door.reason } }
  try {
    return { ok: true, data: bankDetailsView(await door.connect.getBankDetails(ctx.companyId, bic)) }
  } catch (error) {
    if (error instanceof BankFeedRefusedError && error.code === BANK_FEED_NOT_FOUND) return { ok: false, code: 'BANK_CONSENT_UNKNOWN_BANK' }
    return providerFailure(error, ctx.log)
  }
}

export async function getBankFeedOverview(ctx: OperationContext): Promise<OperationOutcome<OverviewView>> {
  const door = await openBankFeedDoor(ctx)
  const { data, error } = await ctx.supabase
    .from('bank_connections')
    .select(ROW_COLUMNS)
    .eq('company_id', ctx.companyId)
    .eq('aggregator', OPEN_PAYMENTS_AGGREGATOR)
    .in('status', ['pending', 'pending_selection', 'active', 'error', 'expired'])
    .order('created_at', { ascending: false })
  if (error) throw error
  return {
    ok: true,
    data: {
      available: door.ok,
      reason: door.ok ? null : door.reason,
      connections: ((data ?? []) as Row[]).map(connectionView),
      signer_known: (await signerSourceOnFile(ctx.userId, ctx.companyId)) !== null,
    },
  }
}

// ---------------------------------------------------------------------------
// start, poll, restart
// ---------------------------------------------------------------------------

export interface StartInput {
  bic: string
  affiliatedAspspId?: string | null
  accountContext?: 'corporate' | 'private' | null
  method: ConsentMethod
  signer: BankFeedSignerInput
  /** The connection this one replaces: an Enable Banking row (switch, handed over at account selection) or an Open Payments row (renewal, superseded once the new connection's accounts are saved). */
  replaceConnectionId?: string | null
  /** Redirect: the entry point to come back to, and the app origin the request came to (the route resolves it). */
  returnTo?: BankConnectReturnTarget | null
  returnOrigin?: string | null
  /** The signatory page's link token: its return URL is built from it (the koppla target only). */
  returnToken?: string | null
  now?: number
}

/** What a renewal takes from the Open Payments row it replaces: the bank and the agreement the consent was granted under, and the consent it holds. */
interface RenewedConnection {
  id: string
  bic: string | null
  affiliated_aspsp_id: string | null
  bank_name: string | null
  psu_type: string | null
  /** The consent being replaced: named on the new consent's creation, so Connect does not count it while the new one is signed. */
  session_id: string | null
}

/** Where a redirect signing sends the browser back: the entry point, on the resolved app origin; the signatory page carries its link token. */
interface SigningReturn {
  surface: BankConnectReturnTarget
  origin: string
  token: string | null
}

function signingReturn(surface: BankConnectReturnTarget | null | undefined, origin: string | null | undefined, token?: string | null): SigningReturn | null {
  if (!surface || !origin) return null
  // The signatory page is reachable only through its link: without the token there is no page to come back to.
  if (surface === BANK_CONNECT_SIGNATORY_TARGET && !token) return null
  return { surface, origin, token: token ?? null }
}

const RETURN_REQUIRED: Failure = { ok: false, code: 'VALIDATION_ERROR', details: { field: 'return_to', reason: 'required_for_redirect' } }

async function startSigning(
  ctx: OperationContext,
  connect: BankFeedConnect,
  row: Row,
  party: AisParty,
  method: ConsentMethod,
  ret: SigningReturn | null,
  options: { coSigning?: boolean } = {},
): Promise<OperationOutcome<StartView>> {
  const coSigning = options.coSigning === true ? { co_signing: true } : {}
  if (method === 'redirect' && !ret) return RETURN_REQUIRED
  let started: AisConsentSigningStarted
  try {
    started = await connect.startConsentSigning(ctx.companyId, {
      party,
      consentId: row.session_id!,
      method,
      // Connect takes returns on the canonical origin only: a brand host's
      // return goes through the hop there (lib/connect/return-bounce.ts).
      ...(method === 'redirect' && ret
        ? { returnUrl: viaCanonicalOrigin(bankConnectReturnUrl(ret.origin, ret.surface, row.id, { token: ret.token }), getCanonicalAppOrigin()), returnState: row.id }
        : {}),
    })
  } catch (error) {
    return providerFailure(error, ctx.log)
  }
  // The bank imposed its own page on a start made for our screen: without a
  // return URL there is no way back, so the attempt is over.
  if (started.method === 'redirect' && method !== 'redirect') {
    await writeAttempt(ctx, row, {
      authorization_id: started.providerAuthorisationId,
      consent_attempt: { ...(row.consent_attempt ?? {}), ...coSigning, method, state: 'failed', sca_status: started.scaStatus, failure_code: 'SCA_REDIRECT_UNSUPPORTED', started_at: new Date().toISOString() },
    })
    return { ok: false, code: 'BANK_CONSENT_REDIRECT_UNSUPPORTED' }
  }
  // The other way round, a bank that signs in our screen anyway answers a
  // redirect start with a decoupled challenge: the attempt goes on with the
  // bank's method, and the browser shows the QR or the same-device button.
  const effective: ConsentMethod = method === 'redirect' && started.method !== 'redirect' ? started.method : method
  const attempt = attemptView(effective, started.providerAuthorisationId, { ...started, state: started.state })
  await writeAttempt(ctx, row, {
    authorization_id: started.providerAuthorisationId,
    consent_attempt: {
      ...(row.consent_attempt ?? {}),
      ...coSigning,
      method: effective,
      state: attempt.state,
      sca_status: started.scaStatus,
      failure_code: attempt.failure_code,
      started_at: new Date().toISOString(),
      ...(ret ? { return_to: ret.surface } : {}),
    },
  })
  return { ok: true, data: { connection_id: row.id, attempt } }
}

/**
 * The consent a new one replaces: a renewal's, or Svea's listing consent
 * that its second consent (naming the chosen accounts) replaces.
 */
interface ReplacedConsent {
  consentId: string
  /** The row that keeps the PSU-ID the replaced consent was created with (bank_connection_psus). */
  connectionId: string
}

/**
 * Creates a consent, naming the one it replaces, if any. Connect keeps the
 * old consent live, outside the company's places, until the new one is
 * valid, then ends it with the PSU-ID it was created with (a renewal by
 * another signatory must not end it under the new signer's number). Refused
 * over the count all the same, other consents hold the company's places:
 * those of removed connections the bank did not end are ended
 * (releaseHeldConsents) and, when one was, the consent asked for once more,
 * naming the same one. That one is never ended for it: Connect does not
 * count it, so ending it frees no place, and a renewal's is the one the
 * company still reads with.
 */
async function createConsentReplacing(
  ctx: OperationContext,
  connect: BankFeedConnect,
  input: { party: AisParty; validUntil: string; accounts?: Array<{ iban: string }> },
  replaced: ReplacedConsent | null,
): Promise<AisConsentCreated> {
  const kept = replaced ? await storedConnectionPsu(replaced.connectionId) : null
  const naming = replaced
    ? { ...input, replacesConsentId: replaced.consentId, ...(kept ? { replacedPersonalNumber: kept.personalNumber } : {}) }
    : input
  try {
    return await connect.createConsent(ctx.companyId, naming)
  } catch (error) {
    if (!isQuotaRefusal(error) || !(await releaseHeldConsents(ctx, connect))) throw error
    return connect.createConsent(ctx.companyId, naming)
  }
}

/**
 * The consent a pending row's new consent replaces, for a restart that has
 * to create the consent anew: Svea's listing consent on the row itself, or
 * the consent of the row the attempt renews while that row still holds one.
 */
async function replacedConsentOf(ctx: OperationContext, row: Row): Promise<ReplacedConsent | null> {
  const attempt = row.consent_attempt
  const listing = attempt?.listing_consent_id
  if (attempt?.listing_only !== true && listing && listing !== row.session_id) return { consentId: listing, connectionId: row.id }
  if (!attempt?.renews_connection_id) return null
  const { data, error } = await ctx.supabase
    .from('bank_connections')
    .select('id, status, session_id')
    .eq('id', attempt.renews_connection_id)
    .eq('company_id', ctx.companyId)
    .maybeSingle()
  if (error) throw error
  const renewed = data as Pick<Row, 'id' | 'status' | 'session_id'> | null
  if (!renewed?.session_id || renewed.status === 'revoked') return null
  return { consentId: renewed.session_id, connectionId: renewed.id }
}

export async function startBankFeedConsent(ctx: OperationContext, input: StartInput): Promise<OperationOutcome<StartView>> {
  const door = await openBankFeedDoor(ctx)
  if (!door.ok) return { ok: false, code: 'OPEN_BANKING_NOT_AVAILABLE', details: { reason: door.reason } }
  const connect = door.connect
  const now = input.now ?? Date.now()

  // The connection this one replaces. An Open Payments row is a RENEWAL: its
  // bank, sparbank, name and agreement context fix the new consent, and the
  // account selection supersedes it as it does any older row of the bank
  // once the new connection's accounts are saved (the new recurring consent
  // makes the old one expire at the bank when authorised). An Enable Banking
  // row is a SWITCH, handed over at account selection.
  let renewed: RenewedConnection | null = null
  if (input.replaceConnectionId) {
    const { data: replaced, error } = await ctx.supabase
      .from('bank_connections')
      .select('id, status, aggregator, bic, affiliated_aspsp_id, bank_name, psu_type, session_id')
      .eq('id', input.replaceConnectionId)
      .eq('company_id', ctx.companyId)
      .maybeSingle()
    if (error) throw error
    const old = replaced as ({ status: string; aggregator?: string | null } & RenewedConnection) | null
    if (!old || old.status === 'revoked') return { ok: false, code: 'NOT_FOUND', details: { field: 'replace_connection_id' } }
    if (aggregatorOf(old) === 'open_payments') renewed = old
  }
  // A renewal stays at its bank: the row's BIC, not the browser's, and a
  // browser naming another bank is a bug surfaced, not a silent move.
  if (renewed?.bic && input.bic !== renewed.bic) {
    return { ok: false, code: 'VALIDATION_ERROR', details: { field: 'bic', reason: 'renewal_other_bank' } }
  }
  const bic = renewed?.bic ?? input.bic

  let bank: AisBankDetails
  try {
    bank = await connect.getBankDetails(ctx.companyId, bic)
  } catch (error) {
    if (error instanceof BankFeedRefusedError && error.code === BANK_FEED_NOT_FOUND) return { ok: false, code: 'BANK_CONSENT_UNKNOWN_BANK' }
    return providerFailure(error, ctx.log)
  }
  // The sparbank behind a shared BIC: the connection is named after it, not
  // after Swedbank, so the rows and the title say which bank it is. A renewal
  // keeps the row's sparbank.
  const affiliatedAspspId = renewed ? renewed.affiliated_aspsp_id ?? input.affiliatedAspspId ?? null : input.affiliatedAspspId ?? null
  const affiliate = affiliatedAspspId ? (bank.affiliates.find((a) => a.id === affiliatedAspspId) ?? null) : null
  if (affiliatedAspspId && bank.affiliates.length > 0 && !affiliate) {
    return { ok: false, code: 'VALIDATION_ERROR', details: { field: 'affiliated_aspsp_id', reason: 'unknown_affiliate' } }
  }
  // A bank that only signs on its own page is started that way when the
  // caller said where to come back to; a bank that also signs in our screen
  // keeps the method the person chose. Decided before anything is created,
  // so a redirect without a return leaves no consent behind.
  const ret = signingReturn(input.returnTo, input.returnOrigin, input.returnToken)
  const method: ConsentMethod = bank.decoupled === false && bank.redirect === true && ret ? 'redirect' : input.method
  if (method === 'redirect' && !ret) return RETURN_REQUIRED

  // The bank agreement of a legal form that trades under the owner's
  // personnummer is the owner's private one; every other form has a
  // corporate agreement. The caller may say otherwise; a renewal keeps the
  // agreement the consent was granted under.
  const { data: company } = await ctx.supabase.from('companies').select('entity_type').eq('id', ctx.companyId).maybeSingle()
  const entityType = (company as { entity_type?: string | null } | null)?.entity_type
  const accountContext = input.accountContext ?? (isEntityType(entityType) && usesPersonnummerAsOrgNumber(entityType) ? 'private' : 'corporate')
  const psuType: PsuType = renewed?.psu_type === 'personal' || renewed?.psu_type === 'business' ? renewed.psu_type : psuTypeOf(accountContext)

  const party = await buildBankFeedParty(ctx.supabase, {
    companyId: ctx.companyId,
    bic: bank.bic,
    affiliatedAspspId,
    psuType,
    signer: input.signer,
    userId: ctx.userId,
    requireSigner: true,
  })
  if (!party.ok) return party.outcome

  // A new attempt replaces an abandoned one for the same bank, and the
  // company's stale attempts go with it, each with the consents it names: one
  // left behind would hold the company's place at Connect and refuse this new
  // attempt. A partly signed one waits for its co-signer and is never swept.
  // One at a time: each removal takes the company's lock, and fails while
  // another holds it.
  //
  // One this start would only repeat is asked about first: the person may
  // have signed it at the bank without the browser coming back here, and then
  // goes on with it to the accounts instead of signing once more.
  const { data: pendingRows } = await ctx.supabase
    .from('bank_connections')
    .select('id, bic, affiliated_aspsp_id, psu_type, session_id, authorization_id, updated_at, consent_attempt, created_at')
    .eq('company_id', ctx.companyId)
    .eq('aggregator', OPEN_PAYMENTS_AGGREGATOR)
    .eq('status', 'pending')
  const swept = ((pendingRows ?? []) as Array<AbandonedAttempt & { created_at: string }>)
    .filter((r) => !isCoSigning(r.consent_attempt))
    .filter((r) => r.bic === bank.bic || new Date(r.consent_attempt?.started_at ?? r.created_at).getTime() < now - STALE_ATTEMPT_MS)
  const sameStart = async (attempt: AbandonedAttempt): Promise<boolean> =>
    attempt.bic === bank.bic &&
    (attempt.affiliated_aspsp_id ?? null) === affiliatedAspspId &&
    attempt.psu_type === psuType &&
    (attempt.consent_attempt?.replace_connection_id ?? null) === (renewed ? null : input.replaceConnectionId ?? null) &&
    (attempt.consent_attempt?.renews_connection_id ?? null) === (renewed?.session_id ? renewed.id : null) &&
    // Svea's second consent carries the accounts chosen before it; a new start chooses them anew.
    !attempt.consent_attempt?.selection?.accounts &&
    (await storedConnectionPsu(attempt.id))?.personalNumber === party.party.personalNumber
  for (const pending of swept) {
    let abandoned: AbandonedAttempt | null = pending
    if (await sameStart(pending)) {
      const asked = await askBankAboutAttempt(ctx, pending, input.signer)
      if (asked.state === 'signed') {
        // The poll the browser asks for next answers valid, with the accounts.
        const signed = { state: 'pending' as const, challenge: null, failureCode: null, scaStatus: null }
        return { ok: true, data: { connection_id: pending.id, attempt: attemptView(pending.consent_attempt?.method ?? method, pending.authorization_id, signed) } }
      }
      if (asked.state === 'partly_signed') continue
      if (asked.state === 'unsigned') abandoned = asked.attempt
    }
    if (abandoned) await dropAttempt(ctx, connect, abandoned)
  }

  const listingOnly = bank.bic === SVEA_BIC
  const consentInput = { party: consentPartyFor(party.party, method), validUntil: validUntilRequested(now) }
  // A renewal names the consent it replaces. Should Connect refuse over the
  // company's places anyway, a place held by a removed connection's consent
  // that the bank did not end at the time is freed, and the consent asked for
  // once more (createConsentReplacing).
  const replaced: ReplacedConsent | null = renewed?.session_id ? { consentId: renewed.session_id, connectionId: renewed.id } : null
  let created: AisConsentCreated
  try {
    created = await createConsentReplacing(ctx, connect, consentInput, replaced)
  } catch (error) {
    ctx.log.warn('bank consent did not start', { code: error instanceof BankFeedError ? error.code : undefined })
    return providerFailure(error, ctx.log)
  }

  const attempt: ConsentAttempt = {
    method,
    state: 'pending',
    started_at: new Date(now).toISOString(),
    listing_only: listingOnly,
    // The Enable Banking row a switch hands over at selection; a renewed Open
    // Payments row is superseded at selection instead, never handed over.
    replace_connection_id: renewed ? null : input.replaceConnectionId ?? null,
    extended_history_days: bank.extendedTransactionHistoryMaxDays ?? bank.transactionHistoryMaxDays ?? null,
    return_to: ret?.surface ?? null,
    ...(replaced ? { renews_connection_id: replaced.connectionId } : {}),
  }
  const { data: inserted, error: insertError } = await ctx.supabase
    .from('bank_connections')
    .insert({
      company_id: ctx.companyId,
      user_id: ctx.userId,
      aggregator: OPEN_PAYMENTS_AGGREGATOR,
      provider: OPEN_PAYMENTS_PROVIDER_SLUG,
      // The same name as the renewed row: the selection supersedes by bank_name.
      bank_name: renewed?.bank_name ?? affiliate?.name ?? bank.name,
      bic: bank.bic,
      affiliated_aspsp_id: affiliatedAspspId,
      session_id: created.consentId,
      status: 'pending',
      psu_type: psuType,
      consent_expires: consentExpiresAt(created.validUntil),
      consent_attempt: attempt,
    })
    .select(ROW_COLUMNS)
    .single()
  if (insertError || !inserted) {
    // Nothing points at the consent: end it rather than leave it signable.
    await connect.revokeConsent(ctx.companyId, { party: party.party, consentId: created.consentId }).catch((revokeError: unknown) => {
      // The consent lapses at the bank unsigned; the attempt already answers as failed.
      ctx.log.warn('open payments consent of an attempt not stored was not ended', { message: revokeError instanceof Error ? revokeError.message : String(revokeError) })
    })
    return { ok: false, code: 'INTERNAL_ERROR', error: insertError ?? new Error('Bank connection attempt not stored') }
  }
  // The bank accepted the consent with this PSU-ID: every later call to it sends the same one.
  await rememberConsentPsu(ctx, (inserted as Row).id, party)
  return startSigning(ctx, connect, inserted as Row, party.party, method, ret)
}

export async function restartBankFeedConsent(
  ctx: OperationContext,
  input: {
    connectionId: string
    method?: ConsentMethod | null
    signer?: BankFeedSignerInput
    /** Redirect: the entry point to come back to (the row's own when absent) and the app origin the request came to. */
    returnTo?: BankConnectReturnTarget | null
    returnOrigin?: string | null
    /** The signatory page's link token (the koppla target only). */
    returnToken?: string | null
    now?: number
  },
): Promise<OperationOutcome<StartView>> {
  const connect = getBankFeedConnect()
  if (!connect) return { ok: false, code: 'OPEN_BANKING_NOT_AVAILABLE', details: { reason: 'no_connector' } }
  const row = await loadRow(ctx, input.connectionId)
  if (!row) return { ok: false, code: 'NOT_FOUND' }
  if (row.status !== 'pending' || !row.session_id || !row.bic) return { ok: false, code: 'BANK_CONSENT_CHANGED' }
  const ret = signingReturn(input.returnTo ?? row.consent_attempt?.return_to, input.returnOrigin, input.returnToken)
  // The bank imposed its own page on the last attempt (SCA_REDIRECT_UNSUPPORTED):
  // "starta om och välj bankens sida" is this restart, so it goes there when
  // the browser said where to come back to, whatever method it asked for.
  const imposed = row.consent_attempt?.state === 'failed' && row.consent_attempt.failure_code === 'SCA_REDIRECT_UNSUPPORTED'
  // A partly signed consent waits for a co-signer: their own BankID, their
  // number. Any other restart is the same consent again, with the PSU-ID it
  // was created with.
  const coSigning = isCoSigning(row.consent_attempt)
  // The partly signed consent keeps the way it was created to be signed
  // (consentPartyFor): one first signed on the bank's page is co-signed
  // there, when the browser said where to come back to, whatever method it
  // asked for. The co-signer's screen offers BankID here at a bank that
  // signs both ways, which that consent would refuse.
  const coSignsAtBank = coSigning && row.consent_attempt?.method === 'redirect'
  const method: ConsentMethod = (imposed || coSignsAtBank) && ret ? 'redirect' : input.method ?? row.consent_attempt?.method ?? 'qr'
  const party = await partyFor(ctx, row, input.signer ?? UNATTENDED_SIGNER, false, { coSigner: coSigning })
  if (!party.ok) return party.outcome
  // A consent the bank will not sign again is created anew: one whose signing
  // window closed (over), and one the bank refuses to start a signing on
  // without a reason for the person (refusedWithoutReason: rejected at the
  // bank, already holding its one authorisation, created for another way to
  // sign). The attempt record (listing-only, the row a switch replaces, the
  // return) carries over, and the new consent names the live one it replaces
  // as the first did (a renewal's, Svea's listing consent): without it, that
  // consent holds the company's one place at Connect and the new one is
  // refused. A co-signer signs the partly signed consent or none: their
  // refusal stands.
  const started = await startSigning(ctx, connect, row, party.party, method, ret, { coSigning })
  const refused = !started.ok && !coSigning && refusedWithoutReason(started)
  if (!started.ok && (started.code === 'BANK_CONSENT_OVER' || refused)) {
    const now = input.now ?? Date.now()
    // The refused consent is not over at the bank and holds the company's
    // place at Connect (an unsigned one for a quarter of an hour), so it is
    // ended first. Connect frees the place whatever the bank answers; when
    // Connect itself did not answer the place may still be held, and a new
    // consent would be refused over it: then the refusal stands instead.
    if (refused) {
      const held = await connect.revokeConsent(ctx.companyId, { party: party.party, consentId: row.session_id }).then(
        () => false,
        (error: unknown) => {
          ctx.log.warn('refused bank consent not ended before its replacement', { connectionId: row.id, message: error instanceof Error ? error.message : String(error) })
          return !(error instanceof BankFeedError) || error.retryable
        },
      )
      if (held) return started
    }
    let created
    try {
      const replaced = await replacedConsentOf(ctx, row)
      created = await createConsentReplacing(ctx, connect, {
        party: consentPartyFor(party.party, method),
        validUntil: validUntilRequested(now),
        ...(row.consent_attempt?.selection?.accounts
          ? { accounts: chosenIbans(row) }
          : {}),
      }, replaced)
    } catch (error) {
      return providerFailure(error, ctx.log)
    }
    // A new consent, created with this party's PSU-ID and signed from the
    // start: it replaces the kept number, and nobody co-signs it yet.
    const attempt: ConsentAttempt = { ...(row.consent_attempt ?? {}), co_signing: false }
    if ((await writeAttempt(ctx, row, { session_id: created.consentId, consent_expires: consentExpiresAt(created.validUntil), authorization_id: null, consent_attempt: attempt })) === 0) {
      // The attempt was dropped meanwhile (dropAttempt): no row names the new
      // consent, so it is ended rather than left signable.
      await endUnnamedConsent(ctx, connect, row.id, party.party, created.consentId)
      return { ok: false, code: 'BANK_CONSENT_CHANGED' }
    }
    await rememberConsentPsu(ctx, row.id, party)
    return startSigning(ctx, connect, { ...row, session_id: created.consentId, consent_attempt: attempt }, party.party, method, ret)
  }
  return started
}

function chosenIbans(row: Row): Array<{ iban: string }> {
  const chosen = new Set((row.consent_attempt?.selection?.accounts ?? []).filter((a) => a.enabled).map((a) => a.uid))
  return (row.accounts_data ?? [])
    .filter((a) => chosen.has(a.uid))
    .map((a) => normalizeIban(a.iban))
    .filter((iban): iban is string => Boolean(iban))
    .map((iban) => ({ iban }))
}

/** The accounts of a connection awaiting selection, each with the ledger it would get and the one it already has. */
async function accountChoices(ctx: OperationContext, accounts: readonly BankFeedAccount[]): Promise<ConsentAccountView[]> {
  const used = new Set<string>()
  const views = new Map<string, ConsentAccountView>()
  // Selected accounts are placed first so they get the natural BAS numbers.
  const ordered = [...accounts].sort((a, b) => Number(b.enabled !== false) - Number(a.enabled !== false))
  // The seeded row goes to the account its onboarding payment details name (crm#1498).
  const consent = ordered.filter((a) => a.enabled !== false && !a.ledger_account)
  for (const account of ordered) {
    let suggested: string | null = account.ledger_account ?? null
    const kept = suggested !== null
    let existing: string | null = null
    if (!suggested) {
      const resolved = await resolvePsd2LedgerAccount(ctx.supabase, ctx.companyId, ctx.userId, {
        iban: account.iban ?? null, bban: account.bban ?? null, currency: account.currency, accountName: account.name ?? null,
        consent, exclude: used, prepareOnly: true,
      }).catch((error: unknown) => {
        // Only the suggestion shown next to the account: none is shown, and
        // the ledger account is resolved again when the selection is saved.
        ctx.log.warn('ledger account suggestion for a bank account not read', { message: error instanceof Error ? error.message : String(error) })
        return null
      })
      suggested = resolved?.ledgerAccount ?? null
      if (resolved?.source === 'iban') existing = resolved.ledgerAccount
    }
    if (suggested) used.add(suggested)
    views.set(account.uid, {
      uid: account.uid,
      name: account.name ?? null,
      iban: account.iban ?? null,
      bban: account.bban ?? null,
      currency: account.currency,
      usage: account.usage ?? null,
      preselected: account.enabled !== false,
      enabled: account.enabled !== false,
      suggested_ledger_account: suggested,
      matches_existing: existing,
      ledger_kept: kept,
    })
  }
  return accounts.map((a) => views.get(a.uid)!)
}

export async function pollBankFeedConsent(
  ctx: OperationContext,
  input: {
    connectionId: string
    signer?: BankFeedSignerInput
    keepAlive?: (work: Promise<unknown>) => void
    /** As for the select: the poll saves the choice made before Svea's second consent. */
    mayMakeCards?: boolean
  },
): Promise<OperationOutcome<PollView>> {
  const connect = getBankFeedConnect()
  if (!connect) return { ok: false, code: 'OPEN_BANKING_NOT_AVAILABLE', details: { reason: 'no_connector' } }
  const row = await loadRow(ctx, input.connectionId)
  if (!row) return { ok: false, code: 'NOT_FOUND' }
  const method: ConsentMethod = row.consent_attempt?.method ?? 'qr'
  const base = (state: PollView['state'], extra: Partial<PollView> = {}): OperationOutcome<PollView> => ({
    ok: true,
    data: {
      connection_id: row.id, state, method, challenge: null, sca_status: null, step: null, failure_code: null, failure_text: null,
      status: row.status, ...extra,
    },
  })

  // A second poll that also saw the consent valid finds the work done.
  if (row.status === 'pending_selection') {
    return base('valid', { accounts: await accountChoices(ctx, row.accounts_data ?? []), consent_expires: row.consent_expires, needs_second_consent: row.consent_attempt?.selection?.listing_only === true })
  }
  if (row.status === 'active') return base('valid', { consent_expires: row.consent_expires })
  if (row.status !== 'pending' || !row.session_id || !row.bic) return { ok: false, code: 'BANK_CONSENT_CHANGED' }
  if (!row.authorization_id) {
    const failure = row.consent_attempt?.failure_code ?? 'SIGNING_UNSUCCESSFUL'
    return base('failed', { failure_code: failure, failure_text: consentFailureText(failure).sv })
  }

  // The consent's own calls carry the PSU-ID it was created with; a
  // co-signer's authorisation is polled with the co-signer's number.
  const party = await partyFor(ctx, row, input.signer ?? UNATTENDED_SIGNER, false)
  if (!party.ok) return party.outcome
  let signingParty = party.party
  if (isCoSigning(row.consent_attempt)) {
    const coSigner = await partyFor(ctx, row, input.signer ?? UNATTENDED_SIGNER, false, { coSigner: true })
    if (!coSigner.ok) return coSigner.outcome
    signingParty = coSigner.party
  }
  let progress: AisConsentSigningProgress
  try {
    progress = await connect.pollConsentSigning(ctx.companyId, { party: signingParty, consentId: row.session_id, providerAuthorisationId: row.authorization_id, method })
  } catch (error) {
    return providerFailure(error, ctx.log)
  }

  const state = progress.state
  if (state === 'pending' || state === 'partially_authorised') {
    const previous = row.consent_attempt?.state
    if (previous !== state || (row.consent_attempt?.sca_status ?? null) !== (progress.scaStatus ?? null)) {
      await writeAttempt(ctx, row, { consent_attempt: { ...(row.consent_attempt ?? {}), state, sca_status: progress.scaStatus ?? null } })
    }
    const view = attemptView(method, row.authorization_id, { ...progress, state })
    return base(state, { challenge: view.challenge, sca_status: view.sca_status, step: view.step })
  }
  if (progress.state === 'failed') {
    // The attempt is over but the row stays: restart gives it a new authorisation.
    const failure = progress.failureCode ?? 'SIGNING_UNSUCCESSFUL'
    await writeAttempt(ctx, row, { consent_attempt: { ...(row.consent_attempt ?? {}), state: 'failed', sca_status: progress.scaStatus ?? null, failure_code: failure } })
    return base('failed', { sca_status: progress.scaStatus ?? null, failure_code: failure, failure_text: consentFailureText(failure).sv })
  }

  // Valid: read the accounts and make the row await selection, once.
  const listingOnly = row.consent_attempt?.listing_only === true
  let accounts: AisAccount[]
  try {
    accounts = await connect.accounts(ctx.companyId, { party: party.party, consentId: row.session_id, withBalance: !listingOnly })
  } catch (error) {
    return providerFailure(error, ctx.log)
  }
  const cash = await readAccountStepCashRows(ctx)
  if (!cash.ok) return cash
  const observedAt = new Date().toISOString()
  const expires = progress.validUntil ? consentExpiresAt(progress.validUntil) : row.consent_expires
  const { data: finalized, error } = await createServiceClient().rpc('finalize_open_payments_consent', {
    p_company_id: ctx.companyId,
    p_user_id: ctx.userId,
    p_connection_id: row.id,
    p_consent_id: row.session_id,
    p_consent_expires: expires,
    p_accounts: keepLastReadOfUnreadAccounts(toStoredAccounts(accounts, observedAt), cash.rows),
  })
  if (error) return databaseFailure(error)
  // The bank's older rows stay as they are until the accounts are saved
  // (supersedeOlderOpenPaymentsRows): a person who leaves the account step
  // keeps the connection that works.
  const receipt = finalized as { already_finalized?: boolean; accounts?: BankFeedAccount[] } | null
  if (receipt && receipt.already_finalized !== true) {
    await emitQuietly(ctx, {
      type: 'bank_connection.consent_granted',
      payload: { connectionId: row.id, bankName: row.bank_name, accountCount: receipt.accounts?.length ?? 0, consentExpiresAt: expires, userId: ctx.userId, companyId: ctx.companyId },
    })
  }

  // Svea's second consent: the person chose the accounts before signing it,
  // so the selection is saved now and the connection goes straight to active.
  // The first import is the sync the browser asks for next. The listing
  // consent has served its purpose only now that the second one is valid:
  // ending it is best effort.
  const chosen = row.consent_attempt?.selection?.accounts
  if (chosen && !listingOnly) {
    const fresh = await loadRow(ctx, row.id)
    if (fresh) {
      const selection = secondConsentSelection(chosen, row.accounts_data ?? [], fresh.accounts_data ?? [])
      // A chosen account the second consent does not cover: the person
      // chooses again from the accounts it does. The listing consent stays,
      // as for any selection that is not saved.
      if (!selection) {
        return base('valid', { accounts: await accountChoices(ctx, fresh.accounts_data ?? []), consent_expires: expires, needs_second_consent: false, status: 'pending_selection' })
      }
      const saved = await saveSelection(ctx, fresh, selection, { skipInitialSync: true, mayMakeCards: input.mayMakeCards })
      if (!saved.ok) return saved
    }
    const listingConsentId = row.consent_attempt?.listing_consent_id
    if (listingConsentId && listingConsentId !== row.session_id) await endRemovedConsent(ctx, connect, row, listingConsentId)
    return base('valid', { consent_expires: expires, status: 'active' })
  }
  return base('valid', {
    accounts: await accountChoices(ctx, (receipt?.accounts ?? []) as BankFeedAccount[]),
    consent_expires: expires,
    needs_second_consent: listingOnly,
    status: 'pending_selection',
  })
}

/**
 * Svea's earlier choice, as the accounts of the second consent. The choice
 * covers every account the listing consent listed, chosen or not; the
 * second consent names the chosen ones by IBAN, and the accounts it lists
 * can leave the others out and carry ids of their own. So each account it
 * lists takes the choice of the listed account with the same IBAN and
 * currency (by id when it has no IBAN), and an account it left out is not
 * part of the selection at all: saved as it was, the choice named accounts
 * the connection no longer has, and the save was refused. Null when a
 * chosen account is not among the accounts it lists, or one choice would
 * go to two of them.
 */
function secondConsentSelection(
  chosen: NonNullable<NonNullable<ConsentAttempt['selection']>['accounts']>,
  listed: readonly BankFeedAccount[],
  second: readonly BankFeedAccount[],
): SelectionInput[] | null {
  const byUid = new Map(chosen.map((choice) => [choice.uid, choice]))
  const byAccount = new Map<string, (typeof chosen)[number]>()
  for (const account of listed) {
    const key = physicalAccountKey(account)
    const choice = byUid.get(account.uid)
    if (key && choice) byAccount.set(key, choice)
  }
  // An id names the same account only where the listed account had no IBAN:
  // a listed account with one is known by it, whatever id now carries.
  const keyed = new Set(listed.filter((account) => physicalAccountKey(account)).map((account) => account.uid))
  const matched = new Set<(typeof chosen)[number]>()
  let twice = false
  const selection = second.map((account) => {
    const key = physicalAccountKey(account)
    const choice = (key ? byAccount.get(key) : undefined) ?? (keyed.has(account.uid) ? undefined : byUid.get(account.uid))
    if (choice) {
      if (matched.has(choice)) twice = true
      matched.add(choice)
    }
    return { uid: account.uid, enabled: choice?.enabled === true, ledgerAccount: choice?.ledger_account ?? null }
  })
  return !twice && chosen.every((choice) => !choice.enabled || matched.has(choice)) ? selection : null
}

type CoreEventInput = Parameters<typeof eventBus.emit>[0]

async function emitQuietly(ctx: OperationContext, event: CoreEventInput): Promise<void> {
  try {
    await eventBus.emit(event)
  } catch (emitError) {
    ctx.log.error('bank feed event not emitted', { type: event.type, message: emitError instanceof Error ? emitError.message : String(emitError) })
  }
}

// ---------------------------------------------------------------------------
// select, sync, disconnect
// ---------------------------------------------------------------------------

export interface SelectionInput {
  uid: string
  enabled: boolean
  ledgerAccount?: string | null
}

/**
 * The bank's older Open Payments rows a connection replaces (the same bank
 * connected again, a renewal): the rows reading the same accounts
 * (supersede_bank_connections) are revoked, their transactions and cash rows
 * handed to this connection, their dedup scope and sync history carried over.
 * Called by the saves of the selection, from the one that activates the
 * connection, never when its consent turns valid: a person who leaves at the
 * account step keeps the connection that works. The dedup scope finalize took from an Enable Banking
 * feed of an account is kept (p_preserve_scope_uids). A configuration that
 * moved between the read and the call is read once more; a failure leaves the
 * selection standing and is reported, as the Enable Banking handover's is.
 */
async function supersedeOlderOpenPaymentsRows(ctx: OperationContext, connection: { id: string; bank_name: string | null }): Promise<void> {
  const service = createServiceClient()
  for (let attempt = 1; ; attempt++) {
    try {
      const snapshot = await readBankConfiguration(service, ctx.companyId, connection.id)
      const accounts = (Array.isArray(snapshot.connection.accounts_data) ? snapshot.connection.accounts_data : []) as BankFeedAccount[]
      const { data, error } = await service.rpc('supersede_bank_connections', {
        p_company_id: ctx.companyId,
        p_user_id: ctx.userId,
        p_connection_id: connection.id,
        p_expected_token: snapshot.token,
        p_expected_session_id: snapshot.connection.session_id,
        p_preserve_scope_uids: accounts.filter((account) => account.dedup_scope).map((account) => account.uid),
      })
      if (error) throw error
      const superseded = (data as { superseded?: Array<{ id: string; session_id?: string | null }> } | null)?.superseded ?? []
      for (const sibling of superseded) {
        await emitQuietly(ctx, {
          type: 'bank_connection.superseded',
          payload: { connectionId: sibling.id, supersededById: connection.id, bankName: connection.bank_name, userId: ctx.userId, companyId: ctx.companyId },
        })
      }
      await endSupersededConsents(ctx, superseded, snapshot.connection.session_id ?? null)
      return
    } catch (error) {
      const message = (error as { message?: unknown } | null)?.message
      if (message === 'BANK_CONFIGURATION_CHANGED' && attempt < 2) continue
      ctx.log.warn('older open payments connections not superseded', { connectionId: connection.id, message: typeof message === 'string' ? message : String(error) })
      return
    }
  }
}

/**
 * Ends the consents of the rows a connection superseded. The supersede clears
 * their session_id, and Connect counts a consent nobody told it to end as the
 * company's bank connection for as long as the consent is valid: a later
 * attempt at another bank is refused as already connected, and nothing in the
 * app can name that consent any more. As at a disconnect, one the bank does
 * not end now stays named on its row (unended_consent_id), for the next
 * attempt (releaseHeldConsents) and the daily retry. A renewal's replaced
 * consent, which Connect has already ended, is answered as ended.
 */
async function endSupersededConsents(
  ctx: OperationContext,
  superseded: Array<{ id: string; session_id?: string | null }>,
  survivorConsentId: string | null,
): Promise<void> {
  const live = superseded.filter((s): s is { id: string; session_id: string } => Boolean(s.session_id) && s.session_id !== survivorConsentId)
  const connect = live.length > 0 ? getBankFeedConnect() : null
  if (!connect) return
  const { data, error } = await ctx.supabase
    .from('bank_connections')
    .select('id, bic, affiliated_aspsp_id, psu_type, consent_attempt')
    .eq('company_id', ctx.companyId)
    .eq('aggregator', OPEN_PAYMENTS_AGGREGATOR)
    .in('id', live.map((s) => s.id))
  if (error) {
    ctx.log.warn('superseded bank consents not ended: rows not read', { connectionIds: live.map((s) => s.id), message: error.message })
    return
  }
  for (const row of (data ?? []) as UnendedConsentRow[]) {
    const consentId = live.find((s) => s.id === row.id)?.session_id
    if (consentId) await endRemovedConsents(ctx, connect, row, consentsOf({ session_id: consentId, consent_attempt: row.consent_attempt }))
  }
}

/** Another Open Payments connection of the same bank awaits its account selection; a failed read counts as one. */
async function anotherAttemptAtAccountStep(ctx: OperationContext, connection: { id: string; bank_name: string | null }): Promise<boolean> {
  if (!connection.bank_name) return true
  const { data, error } = await ctx.supabase
    .from('bank_connections')
    .select('id')
    .eq('company_id', ctx.companyId)
    .eq('aggregator', OPEN_PAYMENTS_AGGREGATOR)
    .eq('bank_name', connection.bank_name)
    .eq('status', 'pending_selection')
    .neq('id', connection.id)
    .limit(1)
  return Boolean(error) || (data ?? []).length > 0
}

/** A company cash row as the account step reads it. */
interface AccountStepCashRow {
  id: string
  iban: string | null
  currency: string
  ledger_account: string
  bank_connection_id?: string | null
  external_uid?: string | null
  is_primary?: boolean | null
  invoice_payee?: boolean | null
  payee_iban?: string | null
  clearing_number?: string | null
  account_number?: string | null
  name?: string | null
  enabled?: boolean | null
  balance_updated_at?: string | null
  created_at?: string | null
}

/** The company's cash rows: an account already synced before (by another feed or connection) keeps its row and history when its IBAN matches. */
async function readAccountStepCashRows(ctx: OperationContext): Promise<{ ok: true; rows: AccountStepCashRow[] } | Failure> {
  const { data, error } = await ctx.supabase
    .from('cash_accounts')
    .select('id, iban, currency, ledger_account, bank_connection_id, external_uid, is_primary, invoice_payee, payee_iban, clearing_number, account_number, name, enabled, balance_updated_at, created_at')
    .eq('company_id', ctx.companyId)
  if (error) return databaseFailure(error)
  return { ok: true, rows: (data ?? []) as AccountStepCashRow[] }
}

/**
 * The account step's rule for a company card. A card keeps its liability
 * account here, as a renewal carries it: only the ledger change makes it a
 * bank account again (lib/cash-accounts/ledger-change.ts). Any other account
 * put on a card's liability account becomes a card, which an owner or admin
 * decides by the rule every door shares (lib/cash-accounts/card-decision.ts),
 * where the door asks a person who can (mayMakeCards).
 * What an account books on now is the row this connection binds it to. An
 * account it binds no row to yet (a renewal or a reconnect is a new
 * connection) goes by its stored ledger, else by the card that carries its
 * IBAN and currency (cardRowOfAccount, the card the renewal's suggestion
 * names too). A row left with the same IBAN never speaks for a bound account.
 *
 * Asked by the save, and for Svea before the second consent is signed too,
 * so a mapping the save would refuse is refused before anyone signs. Answers
 * the accounts that become cards.
 */
async function cardMapping(
  ctx: OperationContext,
  input: {
    connectionId: string
    existing: readonly BankFeedAccount[]
    selection: readonly SelectionInput[]
    rows: readonly AccountStepCashRow[]
    mayMakeCards?: boolean
  },
): Promise<{ ok: true; newCards: Array<{ account: BankFeedAccount; ledger: string }> } | Failure> {
  const { connectionId, existing, selection, rows } = input
  const boundRow = (uid: string) => rows.find((r) => r.bank_connection_id === connectionId && r.external_uid === uid)
  const sameAccountRows = (uid: string) => {
    const physical = physicalAccountKey(existing.find((e) => e.uid === uid) ?? {})
    return physical === null ? [] : rows.filter((r) => physicalAccountKey(r) === physical)
  }
  const cardLedgerOf = (uid: string) => {
    const bound = boundRow(uid)
    if (bound) return isCardLedgerAccount(bound.ledger_account) ? bound.ledger_account : null
    const ledger = existing.find((e) => e.uid === uid)?.ledger_account
    if (isCardLedgerAccount(ledger)) return ledger
    return cardRowOfAccount(sameAccountRows(uid))?.ledger_account ?? null
  }
  const leavesCard = selection.find((a) => {
    const card = a.ledgerAccount ? cardLedgerOf(a.uid) : null
    return card !== null && card !== a.ledgerAccount
  })
  if (leavesCard) return { ok: false, code: 'VALIDATION_ERROR', details: { field: 'ledger_account', reason: 'card_keeps_ledger' } }

  const newCards = selection.flatMap((a) => {
    if (!isCardLedgerAccount(a.ledgerAccount)) return []
    const account: BankFeedAccount = existing.find((e) => e.uid === a.uid) ?? { uid: a.uid, currency: 'SEK' }
    const bound = boundRow(a.uid)
    const booksThere = bound
      ? bound.ledger_account === a.ledgerAccount
      : account.ledger_account === a.ledgerAccount || sameAccountRows(a.uid).some((r) => r.ledger_account === a.ledgerAccount)
    return booksThere ? [] : [{ account, ledger: a.ledgerAccount, enabled: a.enabled }]
  })
  if (newCards.length === 0) return { ok: true, newCards }
  if (!input.mayMakeCards || newCards.some((card) => !card.enabled)) {
    return { ok: false, code: 'VALIDATION_ERROR', details: { field: 'ledger_account', reason: 'not_a_bank_account' } }
  }
  const denied = await requireCardDecision(ctx)
  if (denied) return denied
  for (const { account, ledger } of newCards) {
    const refused = refuseNewCardAtConnect({ connectionId, account, ledger, rows })
    if (refused) return refused
  }
  return { ok: true, newCards }
}

async function saveSelection(
  ctx: OperationContext,
  row: Row,
  selection: SelectionInput[],
  options: {
    skipInitialSync?: boolean
    signer?: BankFeedSignerInput
    keepAlive?: (work: Promise<unknown>) => void
    now?: number
    /** The configuration the selection was made from, when the caller read it: a change since then is refused, not overwritten. */
    snapshot?: BankConfigurationSnapshot
    /** Save the accounts and nothing else: no other connection is taken over or ended (one account switched on or off). */
    leaveOtherConnections?: boolean
    /** An account may be put on a card's liability account it does not book on yet (selectBankFeedAccounts). */
    mayMakeCards?: boolean
  } = {},
): Promise<OperationOutcome<SelectView>> {
  let snapshot
  try {
    snapshot = options.snapshot ?? (await readBankConfiguration(ctx.supabase, ctx.companyId, row.id))
  } catch (error) {
    return databaseFailure(error)
  }
  const connection = snapshot.connection as typeof snapshot.connection & { aggregator?: string | null }
  if (aggregatorOf(connection) !== 'open_payments') return { ok: false, code: 'NOT_FOUND' }
  if (connection.status !== 'pending_selection' && connection.status !== 'active') return { ok: false, code: 'BANK_CONFIGURATION_CHANGED' }

  const existing = (Array.isArray(connection.accounts_data) ? connection.accounts_data : []) as BankFeedAccount[]
  const byUid = new Map(selection.map((a) => [a.uid, a]))
  if (selection.some((a) => !existing.some((e) => e.uid === a.uid))) {
    return { ok: false, code: 'VALIDATION_ERROR', details: { field: 'accounts', reason: 'unknown_account' } }
  }
  if (selection.some((a) => a.ledgerAccount && !LEDGER.test(a.ledgerAccount) && !isCardLedgerAccount(a.ledgerAccount))) {
    return { ok: false, code: 'VALIDATION_ERROR', details: { field: 'ledger_account', reason: 'not_a_bank_account' } }
  }
  const enabled = existing.filter((a) => byUid.get(a.uid)?.enabled === true)
  if (enabled.length === 0 || enabled.length > MAX_ENABLED_ACCOUNTS) {
    return { ok: false, code: 'VALIDATION_ERROR', details: { field: 'accounts', reason: enabled.length === 0 ? 'none_selected' : 'too_many' } }
  }
  const explicit = enabled.map((a) => byUid.get(a.uid)?.ledgerAccount).filter((l): l is string => Boolean(l))
  if (new Set(explicit).size !== explicit.length) return { ok: false, code: 'BANK_SELECTION_LEDGER_CONFLICT' }

  const cash = await readAccountStepCashRows(ctx)
  if (!cash.ok) return cash
  const rows = cash.rows
  const cards = await cardMapping(ctx, { connectionId: connection.id, existing, selection, rows, mayMakeCards: options.mayMakeCards })
  if (!cards.ok) return cards

  // Selected accounts claim their BAS numbers first. An unselected account
  // keeps the number it already had only while no selected account wants it
  // (it yields, as in every bank feed's picker), and never gets a new one.
  const used = new Set(explicit)
  const selectionByUid = new Map<string, BankAccountSelection>()
  // The seeded row goes to the account its onboarding payment details name (crm#1498).
  const consent = enabled.filter((a) => !byUid.get(a.uid)?.ledgerAccount && !a.ledger_account)
  for (const account of enabled) {
    let ledger = byUid.get(account.uid)?.ledgerAccount ?? account.ledger_account ?? null
    let reuse: string | null = null
    if (!ledger || (used.has(ledger) && !explicit.includes(ledger))) {
      const resolved = await resolvePsd2LedgerAccount(ctx.supabase, ctx.companyId, ctx.userId, {
        iban: account.iban ?? null, bban: account.bban ?? null, currency: account.currency, accountName: account.name ?? null,
        consent, exclude: used, prepareOnly: true,
      })
      if (!resolved) return { ok: false, code: 'BANK_SELECTION_LEDGER_CONFLICT' }
      ledger = resolved.ledgerAccount
      reuse = resolved.reuseCashAccountId
    }
    used.add(ledger)
    const physical = physicalAccountKey(account)
    if (!reuse && physical) {
      reuse = rows.find((r) => physicalAccountKey(r) === physical && r.ledger_account === ledger)?.id ?? null
    }
    selectionByUid.set(account.uid, { uid: account.uid, enabled: true, currency: account.currency, ledger_account: ledger, reuse_cash_account_id: reuse })
  }
  const selections: BankAccountSelection[] = existing.map((account) => {
    const selected = selectionByUid.get(account.uid)
    if (selected) return selected
    const kept = account.ledger_account && !used.has(account.ledger_account) ? account.ledger_account : null
    return { uid: account.uid, enabled: false, currency: account.currency, ...(kept ? { ledger_account: kept } : {}), reuse_cash_account_id: null }
  })

  let saved
  try {
    // A card ledger the chart lacks is added first, as when a card is added by
    // hand: the save adds 19xx bank accounts only. Kept if the save refuses.
    for (const { account, ledger } of cards.newCards) {
      await ensureChartAccount(ctx.supabase, ctx.companyId, ctx.userId, ledger, account.name?.trim() || 'Företagskort')
    }
    saved = await saveBankAccountSelection(ctx.supabase, ctx.companyId, ctx.userId, connection.id, snapshot.token, selections)
  } catch (error) {
    return databaseFailure(error)
  }
  await emitQuietly(ctx, {
    type: 'bank_connection.account_selection_changed',
    payload: {
      connectionId: connection.id, bankName: connection.bank_name, previousStatus: connection.status, newStatus: saved.status,
      enabledCount: enabled.length, totalCount: existing.length, userId: ctx.userId, companyId: ctx.companyId,
    },
  })

  const savedRow = { ...row, status: saved.status, accounts_data: saved.accounts as BankFeedAccount[] }
  // Answered from the save's own receipt: a read that failed here would report a saved switch as failed.
  if (options.leaveOtherConnections) return { ok: true, data: { connection: connectionView(savedRow), sync: null, sync_pending: false } }

  // The connection takes over the bank's older Open Payments rows (a
  // reconnect, a renewal) with the selection that activates it. Every later
  // save asks again, so a takeover that failed is tried by the next one,
  // except while another connection of the bank is at its account step: a
  // save of this one must never supersede that newer attempt.
  if (connection.status === 'pending_selection' || !(await anotherAttemptAtAccountStep(ctx, connection))) {
    await supersedeOlderOpenPaymentsRows(ctx, connection)
  }

  // The Enable Banking rows this connection takes over (./handover.ts): the
  // one a switch named, and any whose every account this connection now
  // reads, whichever door the connection came through. Each hands over its
  // history now that the selection has adopted its cash rows, and is revoked.
  // Its consent at Enable Banking lapses on its own; the Enable Banking paths
  // never touch a revoked row. Every save asks, so a handover that failed is
  // tried again by the next one.
  const replaced = row.consent_attempt?.selection?.replace_connection_id ?? row.consent_attempt?.replace_connection_id ?? null
  const { data: liveRows, error: liveError } = await ctx.supabase
    .from('bank_connections')
    .select('id, aggregator, status, accounts_data')
    .eq('company_id', ctx.companyId)
    .in('status', [...LIVE_CONNECTION_STATUSES])
    .is('superseded_by', null)
    .neq('id', connection.id)
  if (liveError) ctx.log.warn('rows to take over not read', { connectionId: connection.id, message: liveError.message })
  const live = Array.isArray(liveRows) ? (liveRows as Array<HandoverCandidate & { status: string }>) : []
  const takenOver = liveError
    ? (replaced ? [replaced] : [])
    : enableBankingRowsTakenOver({ reads: enabled, replaced, live })
  for (const old of takenOver) {
    const { data: handover, error: supersedeError } = await ctx.supabase.rpc('supersede_enable_banking_connection', {
      p_company_id: ctx.companyId, p_user_id: ctx.userId, p_new: connection.id, p_old: old,
    })
    if (supersedeError) {
      // The selection stands; the switch is reported, not undone.
      ctx.log.warn('enable banking connection not superseded', { connectionId: connection.id, replaced: old, message: supersedeError.message })
    } else {
      const moved = (handover as { superseded?: Array<{ id: string }> } | null)?.superseded ?? []
      for (const sibling of moved) {
        await emitQuietly(ctx, {
          type: 'bank_connection.superseded',
          payload: { connectionId: sibling.id, supersededById: connection.id, bankName: connection.bank_name, userId: ctx.userId, companyId: ctx.companyId },
        })
      }
    }
  }

  // The same bank connected under another name (a savings bank and its group)
  // is not among the bank's older rows above, which are found by name, and a
  // row of the same name the takeover left live (it refused, or the row
  // changed meanwhile) is not taken over either. An Open Payments row whose
  // every account this connection now reads is ended the way a person removes
  // one: its history stays, nothing is carried over, so this connection still
  // makes its own full first import. Asked once more when a sync wrote the row
  // between the read and the write.
  for (const old of openPaymentsRowsTakenOver({ reads: enabled, live })) {
    const end = () => disconnectBankFeedConnection(ctx, old, connection.id).catch((error: unknown) => databaseFailure(error))
    let ended = await end()
    if (!ended.ok && ended.code === 'BANK_CONFIGURATION_CHANGED') ended = await end()
    if (!ended.ok) ctx.log.warn('open payments connection of the same accounts not ended', { connectionId: connection.id, replaced: old, code: ended.code })
  }

  const view = connectionView((await loadRow(ctx, row.id)) ?? savedRow)
  if (options.skipInitialSync || connection.status !== 'pending_selection') {
    return { ok: true, data: { connection: view, sync: null, sync_pending: false } }
  }

  // The first import starts now, with the person present, so it gets the
  // extended history window the bank serves right after the consent; past the
  // wait it keeps going (keepAlive), and the cron retries whatever did not land.
  // It writes through the service role, as the cron's syncs do, every query
  // scoped to this company: the person's session writes only to their active
  // company, so switching to another company while the import ran on refused
  // every row left, and the cron's retry, with nobody present, gets only the
  // ordinary window, so the older history was never imported. The selection
  // saved above, as the person, is the write check.
  const sync = runOpenPaymentsSync(createServiceClient(), {
    companyId: ctx.companyId, userId: ctx.userId, connectionId: connection.id, log: ctx.log,
    trigger: 'initial', signer: options.signer, now: options.now,
  })
  // Only stops an unhandled rejection: the race below and keepAlive's own
  // handler (the select routes log it) take the failure.
  sync.catch(() => {}) // handled by the race and keepAlive
  const waitMs = options.keepAlive ? INITIAL_SYNC_ANSWER_MS : INITIAL_SYNC_WAIT_MS
  let timer: ReturnType<typeof setTimeout> | undefined
  const result = await Promise.race([
    sync,
    new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), waitMs) }),
  ]).catch((error: unknown) => {
    // The import threw before the wait was up: the answer says it is pending
    // (sync_pending) and the cron reads what did not land.
    ctx.log.warn('initial open payments import failed; the cron reads again', { connectionId: connection.id, message: error instanceof Error ? error.message : String(error) })
    return null
  })
  if (timer) clearTimeout(timer)
  if (!result) options.keepAlive?.(sync)
  const synced = await loadRow(ctx, row.id)
  return {
    ok: true,
    data: {
      connection: synced ? connectionView(synced) : view,
      sync: result && result.ok ? { imported: result.imported, duplicates: result.duplicates, from: result.from_date, to: result.to_date } : null,
      sync_pending: !result,
    },
  }
}

export async function selectBankFeedAccounts(
  ctx: OperationContext,
  input: {
    connectionId: string
    accounts: SelectionInput[]
    method?: ConsentMethod | null
    signer?: BankFeedSignerInput
    /** Svea's second consent may sign on the bank's page: the entry point to come back to and the app origin the request came to, as for start. */
    returnTo?: BankConnectReturnTarget | null
    returnOrigin?: string | null
    /** The signatory page's link token (the koppla target only). */
    returnToken?: string | null
    keepAlive?: (work: Promise<unknown>) => void
    now?: number
    /**
     * The door may make an account a company card (cardMapping): the session
     * routes, where the context is the person choosing. A signatory's link
     * acts as the person who sent it, whoever opens it, so asking for owner
     * or admin there would ask about the sender: it never says so.
     */
    mayMakeCards?: boolean
  },
): Promise<OperationOutcome<SelectView>> {
  const connect = getBankFeedConnect()
  if (!connect) return { ok: false, code: 'OPEN_BANKING_NOT_AVAILABLE', details: { reason: 'no_connector' } }
  const row = await loadRow(ctx, input.connectionId)
  if (!row) return { ok: false, code: 'NOT_FOUND' }
  if (row.status === 'pending') return { ok: false, code: 'BANK_CONSENT_NOT_READY' }
  if (row.status !== 'pending_selection' && row.status !== 'active') return { ok: false, code: 'BANK_CONFIGURATION_CHANGED' }

  // Svea: the first consent only listed the accounts. A second consent naming
  // the chosen ones is created and signed; the selection waits on the row and
  // is saved when that consent is valid (pollBankFeedConsent), which is also
  // when the listing consent is ended.
  if (row.status === 'pending_selection' && row.consent_attempt?.selection?.listing_only === true) {
    const chosen = input.accounts.filter((a) => a.enabled)
    if (chosen.length === 0) return { ok: false, code: 'VALIDATION_ERROR', details: { field: 'accounts', reason: 'none_selected' } }
    const existing = row.accounts_data ?? []
    if (chosen.some((a) => !existing.some((e) => e.uid === a.uid))) {
      return { ok: false, code: 'VALIDATION_ERROR', details: { field: 'accounts', reason: 'unknown_account' } }
    }
    const ibans = chosen.map((a) => normalizeIban(existing.find((e) => e.uid === a.uid)?.iban)).filter((iban): iban is string => Boolean(iban))
    if (ibans.length !== chosen.length) return { ok: false, code: 'VALIDATION_ERROR', details: { field: 'accounts', reason: 'iban_missing' } }
    // The card rule of the save, asked before anyone signs: refused only at
    // the save, after the second signing, the person would have signed for a
    // choice that cannot be saved, and a signatory's link is spent by then.
    // The save asks again, as the second consent lists the accounts anew.
    const cash = await readAccountStepCashRows(ctx)
    if (!cash.ok) return cash
    const cards = await cardMapping(ctx, { connectionId: row.id, existing, selection: input.accounts, rows: cash.rows, mayMakeCards: input.mayMakeCards })
    if (!cards.ok) return cards
    // The second signing is started the way the first was: on the bank's
    // page when that is the only way it signs and the browser said where
    // to come back to, else with the person's method. The bank's details
    // come from the adapter's cache.
    const ret = signingReturn(input.returnTo ?? row.consent_attempt?.selection?.return_to ?? row.consent_attempt?.return_to, input.returnOrigin, input.returnToken)
    const requested = input.method ?? row.consent_attempt?.selection?.method ?? 'qr'
    let redirectOnly = false
    if (row.bic) {
      try {
        const bank = await connect.getBankDetails(ctx.companyId, row.bic)
        redirectOnly = bank.decoupled === false && bank.redirect === true
      } catch {
        // The person's method stands.
      }
    }
    // Without a return there is no way back from the bank's page: refused
    // before a consent exists.
    if ((redirectOnly || requested === 'redirect') && !ret) return RETURN_REQUIRED
    const method: ConsentMethod = redirectOnly ? 'redirect' : requested
    const party = await partyFor(ctx, row, input.signer ?? UNATTENDED_SIGNER, true)
    if (!party.ok) return party.outcome
    const now = input.now ?? Date.now()
    // The second consent replaces the listing one: Connect keeps the listing
    // consent live while the second signs and ends it once that is valid, so
    // a failed second attempt never leaves the company without bank access.
    // The accounts it listed stay on the row, so a second consent that fails
    // is created again from them without listing anew.
    let created
    try {
      created = await createConsentReplacing(ctx, connect, {
        party: consentPartyFor(party.party, method),
        validUntil: validUntilRequested(now),
        accounts: ibans.map((iban) => ({ iban })),
      }, row.session_id ? { consentId: row.session_id, connectionId: row.id } : null)
    } catch (error) {
      return providerFailure(error, ctx.log)
    }
    const attempt: ConsentAttempt = {
      method,
      state: 'pending',
      started_at: new Date(now).toISOString(),
      listing_only: false,
      // finalize_open_payments_consent keeps only these top-level facts for
      // the selection step, as from the first consent: nested under
      // `selection` alone, the switch's row and the history window were lost.
      replace_connection_id: row.consent_attempt?.selection?.replace_connection_id ?? null,
      extended_history_days: row.consent_attempt?.selection?.extended_history_days ?? null,
      listing_consent_id: row.session_id,
      return_to: ret?.surface ?? null,
      selection: {
        ...(row.consent_attempt?.selection ?? {}),
        listing_only: false,
        method,
        accounts: input.accounts.map((a) => ({ uid: a.uid, enabled: a.enabled, ledger_account: a.ledgerAccount ?? null })),
      },
    }
    const written = await writeAttempt(ctx, row, {
      session_id: created.consentId,
      consent_expires: consentExpiresAt(created.validUntil),
      status: 'pending',
      authorization_id: null,
      accounts_data: existing.map((a) => ({ ...a, enabled: chosen.some((c) => c.uid === a.uid) })),
      consent_attempt: attempt,
    })
    if (written === 0) {
      // The row changed meanwhile: no row names the second consent, so it is
      // ended rather than left signable.
      await endUnnamedConsent(ctx, connect, row.id, party.party, created.consentId)
      return { ok: false, code: 'BANK_CONFIGURATION_CHANGED' }
    }
    await rememberConsentPsu(ctx, row.id, party)
    const started = await startSigning(ctx, connect, { ...row, session_id: created.consentId, status: 'pending', consent_attempt: attempt }, party.party, method, ret)
    if (!started.ok) return started
    return {
      ok: true,
      data: {
        connection: connectionView({ ...row, status: 'pending', session_id: created.consentId }),
        sync: null,
        sync_pending: false,
        ...(started.dryRun ? {} : { attempt: started.data.attempt }),
      },
    }
  }

  return saveSelection(ctx, row, input.accounts, { signer: input.signer, keepAlive: input.keepAlive, now: input.now, mayMakeCards: input.mayMakeCards })
}

const SWITCH_ADMIN_MESSAGE = 'Bara företagets ägare eller en administratör kan slå på och av bankkonton.'
const SWITCH_ADMIN_MESSAGE_EN = 'Only the company\'s owner or an administrator can turn bank accounts on and off.'
/** Also sent as the refusal's issue: an English reader gets the sentence from there, not the code's general one. */
const LAST_ACCOUNT = {
  message_sv: 'Det här är det enda konto som hämtas från banken. Koppla från banken om inget konto ska hämtas.',
  message_en: 'This is the only account fetched from the bank. Disconnect the bank if no account should be fetched.',
}
/** The code's own text asks the reader to open the account picker again, which a switch does not have. */
const SWITCH_CHANGED: Failure = {
  ok: false,
  code: 'BANK_CONFIGURATION_CHANGED',
  messageSv: 'Bankkopplingen eller bankkontona ändrades under tiden. Inget sparades. Ladda om sidan och försök igen.',
  messageEn: 'The bank connection or its accounts changed in the meantime. Nothing was saved. Reload the page and try again.',
}
const SWITCH_FIRST_IMPORT: Failure = {
  ok: false,
  code: 'BANK_CONFIGURATION_CHANGED',
  messageSv: 'Kontona hämtas från banken för första gången just nu. Inget sparades. Vänta en kvart och försök igen.',
  messageEn: 'The accounts are being fetched from the bank for the first time right now. Nothing was saved. Wait fifteen minutes and try again.',
  details: { reason: 'first_import_running' },
}

/**
 * One account of an active connection on or off. The account step was the
 * only place to leave an account out, so a company that no longer wanted one
 * of its accounts read had to renew or remove the whole connection.
 *
 * The caller names one account and never the rest: the others are saved as
 * they are now, each on the ledger account its cash row books on, against
 * the configuration they were read from. An account switched off keeps its
 * cash row, its ledger account and every row fetched so far, so switching it
 * on again goes on where it was. Unbooked rows do not hold it back, as they
 * do for an account kept by hand (lib/cash-accounts/manage.ts): they stay in
 * the list and are booked as before. The account itself is not reconciled
 * while it is off, and an invoice paid to it is checked as one paid to an
 * account without a bank (lib/collections/bank-check.ts).
 *
 * The accounts that will be on, and the one switched, must have their cash
 * row on this connection. The save would bind a row another connection has
 * taken over back here, so the switch is refused: which connection reads the
 * account is chosen at a renewal. For the same reason the save takes no other
 * connection over, as the account step's does: the bank's connections are
 * matched on every account this one lists, also those that are off, so a
 * newer connection reading one of them would be ended.
 *
 * Refused while the first import reads the bank. That run stops on an account
 * switched off under it and never sees one switched on, and its retry comes
 * when the bank no longer serves the long history: the accounts it had not
 * reached would lack those rows. A later sync that stops the same way is made
 * up by the next one.
 *
 * Owner or admin only, and never the primary account: the rules an account
 * kept by hand has. The last account that is on stays on, since removing the
 * connection is what ends the reading.
 */
export async function switchBankFeedAccount(
  ctx: OperationContext,
  input: { connectionId: string; uid: string; enabled: boolean },
): Promise<OperationOutcome<SelectView>> {
  const denied = await requireCompanyAdmin(ctx, SWITCH_ADMIN_MESSAGE)
  if (denied) return { ...denied, messageEn: SWITCH_ADMIN_MESSAGE_EN }
  const row = await loadRow(ctx, input.connectionId)
  if (!row) return { ok: false, code: 'NOT_FOUND' }
  if (row.status !== 'active') return SWITCH_CHANGED
  if (firstImportRunning(row, Date.now())) return SWITCH_FIRST_IMPORT

  let snapshot: BankConfigurationSnapshot
  try {
    snapshot = await readBankConfiguration(ctx.supabase, ctx.companyId, row.id)
  } catch (error) {
    return databaseFailure(error)
  }
  const accounts = (Array.isArray(snapshot.connection.accounts_data) ? snapshot.connection.accounts_data : []) as BankFeedAccount[]
  if (!accounts.some((a) => a.uid === input.uid)) {
    return { ok: false, code: 'VALIDATION_ERROR', details: { field: 'account_uid', reason: 'unknown_account' } }
  }
  const cash = await readAccountStepCashRows(ctx)
  if (!cash.ok) return cash
  const boundRow = (uid: string) => cash.rows.find((r) => r.bank_connection_id === row.id && r.external_uid === uid)

  // A missing flag counts as on, as the sync reads it (isSyncedAccount).
  const selection: SelectionInput[] = accounts.map((a) => ({
    uid: a.uid,
    enabled: a.uid === input.uid ? input.enabled : a.enabled !== false,
    ledgerAccount: boundRow(a.uid)?.ledger_account ?? null,
  }))
  if (selection.some((a) => (a.enabled || a.uid === input.uid) && !boundRow(a.uid))) {
    return {
      ok: false,
      code: 'BANK_CONFIGURATION_CHANGED',
      messageSv: 'Ett av bankens konton hör inte till den här kopplingen längre. Inget sparades. Förnya kopplingen, så väljer du vilka konton som ska hämtas.',
      messageEn: 'One of the bank\'s accounts no longer belongs to this connection. Nothing was saved. Renew the connection to choose which accounts are fetched.',
      details: { field: 'account_uid', reason: 'not_on_connection' },
    }
  }
  if (!input.enabled) {
    if (boundRow(input.uid)?.is_primary) return { ok: false, code: 'CASH_ACCOUNT_DISABLE_PRIMARY' }
    if (!selection.some((a) => a.enabled)) {
      return {
        ok: false,
        code: 'VALIDATION_ERROR',
        messageSv: LAST_ACCOUNT.message_sv,
        messageEn: LAST_ACCOUNT.message_en,
        details: { field: 'enabled', reason: 'last_account', issues: [LAST_ACCOUNT] },
      }
    }
  }
  // The save leaves an account that is off on the ledger account the snapshot
  // names, so the snapshot names the one its cash row books on, and none for
  // an account without a cash row: the save would make a row for it.
  const booked = accounts.map((a) => ({ ...a, ledger_account: boundRow(a.uid)?.ledger_account ?? null }))
  const saved = await saveSelection(ctx, row, selection, {
    snapshot: { ...snapshot, connection: { ...snapshot.connection, accounts_data: booked } },
    leaveOtherConnections: true,
  })
  if (!saved.ok) return saved.code === 'BANK_CONFIGURATION_CHANGED' ? SWITCH_CHANGED : saved
  if (saved.dryRun) return saved

  // The save writes the bank's own name on every account's cash row, so the
  // names the company has given its accounts are put back. The switch is
  // saved by now: a name that could not be put back is told, not a failure.
  const lost: OperationWarning[] = []
  for (const account of accounts) {
    const own = boundRow(account.uid)
    if (!own?.name || !account.name || own.name === account.name) continue
    const names = { own: own.name, bank: account.name, connectionId: row.id }
    const error = await retryWhileCashAccountBusy(
      () => putBackCashAccountName(ctx.supabase, ctx.companyId, own.id, names).then(() => null, (failed: unknown) => failed),
      isCashAccountBusy,
    )
    if (error === null) continue
    ctx.log.warn('bank account name not put back after a switch', { connectionId: row.id, cashAccountId: own.id, message: error instanceof Error ? error.message : String(error) })
    lost.push(nameLost(own.name, selection.some((a) => a.uid === account.uid && a.enabled)))
  }
  return lost.length === 0 ? saved : { ...saved, warnings: lost }
}

/** Only an account that is on is listed where accounts are renamed. */
const nameLost = (name: string, on: boolean): OperationWarning => ({
  code: 'BANK_ACCOUNT_NAME_RESET',
  message_sv: `Namnet ${name} kunde inte behållas, så kontot har bankens eget namn nu. Byt namn på det igen under Pengar → Konton och saldo${on ? '' : ' när kontot är på'}.`,
  message_en: `The name ${name} could not be kept, so the account has the bank's own name now. Rename it again under Money → Accounts and balances${on ? '' : ' once the account is on'}.`,
})

/** "Synka nu": one read of the connection with the person present. The first read after selection takes the extended window. */
export async function syncBankFeedConnection(
  ctx: OperationContext,
  input: { connectionId: string; signer: BankFeedSignerInput; now?: number },
): Promise<OperationOutcome<Extract<TriggerSyncResult, { ok: true }>>> {
  if (!getBankFeedConnect()) return { ok: false, code: 'OPEN_BANKING_NOT_AVAILABLE', details: { reason: 'no_connector' } }
  const result = await runOpenPaymentsSync(ctx.supabase, {
    companyId: ctx.companyId, userId: ctx.userId, connectionId: input.connectionId, log: ctx.log, trigger: 'manual', signer: input.signer, now: input.now,
  })
  if (result.ok) return { ok: true, data: result }
  const { ok: _ok, code, ...details } = result
  return { ok: false, code, details }
}

/** What ending a removed connection's consent came to (endRemovedConsent). */
export type RemovedConsentOutcome = 'ended' | 'already_ended' | 'busy' | 'failed'

/**
 * The answer that the consent is no longer there to end: over (expired,
 * revoked or rejected at the bank), unknown to the bank, or not one Connect
 * holds for this key. Nothing is left live to hold the company's place or to
 * be billed, and asking again never answers otherwise.
 */
function consentAlreadyGone(error: unknown): boolean {
  return error instanceof ConsentOverError || (error instanceof BankFeedRefusedError && (error.code === BANK_FEED_NOT_FOUND || error.code === 'CONNECTOR_NOT_OWNED'))
}

/**
 * Ends a consent no connection reads with any more (a removed connection's,
 * Svea's listing one once the second took its place) at the bank, under the
 * claim that fences a new holder while the call is out: 'ended' now,
 * 'already_ended' earlier or, by the answer, no longer there
 * (consentAlreadyGone), 'busy' while another call holds the claim or a
 * connection still holds the consent, 'failed' when the bank, Connect or the
 * claim did not answer (the consent may still be live). `as`: the party, when
 * it was read before the row lost the number (prepareConsentEnds).
 */
async function endRemovedConsent(
  ctx: OperationContext,
  connect: BankFeedConnect,
  row: Pick<Row, 'id' | 'bic' | 'affiliated_aspsp_id' | 'psu_type'>,
  consentId: string,
  as?: PartyResult,
): Promise<RemovedConsentOutcome> {
  const service = createServiceClient()
  const identity = { p_provider: AGGREGATOR_SESSION_NAMESPACE.open_payments, p_session_id: consentId }
  try {
    const { data: claim, error: claimError } = await service.rpc('claim_bank_session_revocation', identity)
    if (claimError) throw claimError
    const token = claim as { claimed?: boolean; token?: string; reason?: string } | null
    if (token?.claimed !== true || typeof token.token !== 'string') return token?.reason === 'already-revoked' ? 'already_ended' : 'busy'
    let outcome: 'ended' | 'already_ended' | 'failed' = 'failed'
    const party = as ?? (await partyFor(ctx, row, UNATTENDED_SIGNER, false))
    if (party.ok) {
      outcome = await connect.revokeConsent(ctx.companyId, { party: party.party, consentId }).then(
        () => 'ended' as const,
        (error: unknown) => (consentAlreadyGone(error) ? 'already_ended' as const : 'failed' as const),
      )
    }
    await service.rpc('finish_bank_session_revocation', { ...identity, p_claim_token: token.token, p_succeeded: outcome !== 'failed' })
    if (outcome === 'failed') ctx.log.warn('bank consent not ended at the bank', { connectionId: row.id })
    return outcome
  } catch (error) {
    ctx.log.warn('bank consent not ended at the bank', { connectionId: row.id, message: error instanceof Error ? error.message : String(error) })
    return 'failed'
  }
}

/** Ends consents of a removed connection, and writes on its row the ones it still has to name: those the bank has not ended. What each came to, in the order given. */
async function endRemovedConsents(ctx: OperationContext, connect: BankFeedConnect, row: UnendedConsentRow, consentIds: string[], as?: PartyResult): Promise<RemovedConsentOutcome[]> {
  const outcomes = await Promise.all(consentIds.map((consentId) => endRemovedConsent(ctx, connect, row, consentId, as)))
  const named = consentsOf({ session_id: null, consent_attempt: row.consent_attempt })
  const unended = new Set(named)
  outcomes.forEach((outcome, i) => {
    if (outcome === 'failed') unended.add(consentIds[i])
    else if (outcome !== 'busy') unended.delete(consentIds[i])
  })
  if (unended.size !== named.length || named.some((consentId) => !unended.has(consentId))) await nameUnendedConsents(ctx, row, unended)
  return outcomes
}

/** The attempt record of a removed row that still has to name these consents: the listing one where it was, the other as unended_consent_id. */
function attemptNaming(attempt: ConsentAttempt | null, unended: ReadonlySet<string>): ConsentAttempt {
  const { listing_consent_id: listing, unended_consent_id: _previous, ...rest } = attempt ?? {}
  const other = [...unended].find((consentId) => consentId !== listing)
  return {
    ...rest,
    ...(listing && unended.has(listing) ? { listing_consent_id: listing } : {}),
    ...(other ? { unended_consent_id: other } : {}),
  }
}

/** A row as its removal leaves it: session_id is cleared, so the attempt record names every consent the row held. */
function asRemoved<T extends Pick<Row, 'session_id' | 'consent_attempt'>>(row: T): T {
  return { ...row, session_id: null, consent_attempt: attemptNaming(row.consent_attempt, new Set(consentsOf(row))) }
}

/** Writes on a removed connection's row the consents it still has to name; the ended ones are cleared. */
async function nameUnendedConsents(ctx: OperationContext, row: Pick<Row, 'id' | 'consent_attempt'>, unended: ReadonlySet<string>): Promise<void> {
  const { error } = await ctx.supabase
    .from('bank_connections')
    .update({ consent_attempt: attemptNaming(row.consent_attempt, unended) })
    .eq('id', row.id)
    .eq('company_id', ctx.companyId)
    .eq('aggregator', OPEN_PAYMENTS_AGGREGATOR)
    .eq('status', 'revoked')
  if (error) ctx.log.warn('unended bank consent not recorded', { connectionId: row.id, message: error.message })
}

/** A removed connection as ending its unended consent reads it. */
type UnendedConsentRow = Pick<Row, 'id' | 'bic' | 'affiliated_aspsp_id' | 'psu_type' | 'consent_attempt'>
type HeldConsentRow = UnendedConsentRow & Pick<Row, 'company_id' | 'user_id'>

/** Every company's removed connections that still name a consent, for the daily retry (./unended-consents.ts). */
export function readUnendedConsentRows(supabase: OperationContext['supabase'], maxRows: number): Promise<HeldConsentRow[]> {
  return fetchAllRows<HeldConsentRow>(
    ({ from, to }) =>
      supabase
        .from('bank_connections')
        .select('id, company_id, user_id, bic, affiliated_aspsp_id, psu_type, consent_attempt')
        .eq('aggregator', OPEN_PAYMENTS_AGGREGATOR)
        .eq('status', 'revoked')
        .or(NAMES_UNENDED_CONSENT)
        .order('id', { ascending: true })
        .range(from, to),
    { maxRows },
  )
}

/**
 * Asks once more to end the consents a removed connection still names
 * (NAMES_UNENDED_CONSENT), and clears each from the row once it is ended or
 * already gone. One the bank still does not end stays named, its refusal on
 * the revocation claim. The connect path (releaseHeldConsents) and the daily
 * retry (./unended-consents.ts) both end them here. What each came to; none
 * when the row names no consent.
 */
export async function endUnendedConsents(ctx: OperationContext, connect: BankFeedConnect, removed: UnendedConsentRow, as?: PartyResult): Promise<RemovedConsentOutcome[]> {
  return endRemovedConsents(ctx, connect, removed, consentsOf({ session_id: null, consent_attempt: removed.consent_attempt }), as)
}

/** A pending attempt as dropping it reads it, updated_at being the state of the row that was read. */
export type AbandonedAttempt = UnendedConsentRow & Pick<Row, 'session_id' | 'authorization_id'> & { updated_at: string }

/** What the bank says about a pending attempt nobody polls any more. */
export type AttemptAtBank =
  /** Signed: the row now awaits its accounts, as after any poll that found it so. */
  | { state: 'signed' }
  /** One signatory has signed, and the consent waits for another. */
  | { state: 'partly_signed' }
  /** The bank could not answer now. */
  | { state: 'unanswered' }
  /** Not signed: the attempt as its row reads now, null when it is no longer pending. */
  | { state: 'unsigned'; attempt: AbandonedAttempt | null }

/**
 * Asks the bank about an attempt before it is dropped. Only the browser's
 * poll learns that a consent was signed, and the browser may never come back
 * from the bank's page (another app opened the return link, the tab was
 * closed): the row then still reads pending over a signed consent, and
 * dropping it ended what the person had just signed (2026-12-15). One never
 * started or refused by the bank is not asked about.
 */
export async function askBankAboutAttempt(ctx: OperationContext, attempt: AbandonedAttempt, signer: BankFeedSignerInput = UNATTENDED_SIGNER): Promise<AttemptAtBank> {
  if (!attempt.session_id || !attempt.authorization_id || attempt.consent_attempt?.state === 'failed') return { state: 'unsigned', attempt }
  try {
    const polled = await pollBankFeedConsent(ctx, { connectionId: attempt.id, signer })
    if (polled.ok && !polled.dryRun) {
      if (polled.data.state === 'valid') {
        ctx.log.info('bank consent was signed without the browser coming back: kept', { connectionId: attempt.id })
        return { state: 'signed' }
      }
      if (polled.data.state === 'partially_authorised') return { state: 'partly_signed' }
    }
    if (!polled.ok && polled.code === 'BANK_PROVIDER_UNAVAILABLE') return { state: 'unanswered' }
    // The poll may have written the bank's answer, which moves updated_at.
    const { data, error } = await ctx.supabase
      .from('bank_connections')
      .select('id, bic, affiliated_aspsp_id, psu_type, session_id, authorization_id, updated_at, consent_attempt')
      .eq('id', attempt.id)
      .eq('company_id', ctx.companyId)
      .eq('status', 'pending')
      .maybeSingle()
    if (error) throw error
    return { state: 'unsigned', attempt: (data as AbandonedAttempt | null) ?? null }
  } catch (error) {
    ctx.log.warn('bank consent attempt could not be asked about', { connectionId: attempt.id, message: error instanceof Error ? error.message : String(error) })
    return { state: 'unanswered' }
  }
}

/**
 * Drops an attempt nobody finished, the way a connection is removed: its row
 * becomes a removed one that names every consent it held, those are ended
 * (endUnendedConsents), and the row goes when every one of them is. An
 * attempt left at Svea's second signing holds a place at Connect with the
 * listing consent, signed and live, that only the row names. The first write
 * takes the row only as it was read, so an attempt written since (resumed,
 * signed, finished) keeps its row and its consents, and one written after the
 * drop finds the row changed (writeAttempt). When a consent is not ended the
 * row stays, as a connection removed under Settings does, naming it for the
 * next attempt (releaseHeldConsents) and the daily retry
 * (./unended-consents.ts). Without a connector key (null) there is nobody to
 * ask, and the row goes. True when the attempt is out of the way.
 */
export async function dropAttempt(ctx: OperationContext, connect: BankFeedConnect | null, attempt: AbandonedAttempt): Promise<boolean> {
  const removed = asRemoved(attempt)
  const { data, error } = await ctx.supabase
    .from('bank_connections')
    .update({ status: 'revoked', session_id: null, authorization_id: null, consent_attempt: removed.consent_attempt })
    .eq('id', attempt.id)
    .eq('company_id', ctx.companyId)
    .eq('aggregator', OPEN_PAYMENTS_AGGREGATOR)
    .eq('status', 'pending')
    .eq('updated_at', attempt.updated_at)
    .select('id')
  if (error) ctx.log.warn('abandoned bank consent attempt not dropped', { connectionId: attempt.id, message: error.message })
  if (error || (data ?? []).length === 0) return false

  const outcomes = connect ? await endUnendedConsents(ctx, connect, removed) : []
  if (outcomes.every((outcome) => outcome === 'ended' || outcome === 'already_ended')) {
    const { error: deleteError } = await ctx.supabase
      .from('bank_connections')
      .delete()
      .eq('id', attempt.id)
      .eq('company_id', ctx.companyId)
      .eq('aggregator', OPEN_PAYMENTS_AGGREGATOR)
      .eq('status', 'revoked')
    if (deleteError) ctx.log.warn('dropped bank consent attempt not deleted', { connectionId: attempt.id, message: deleteError.message })
  }
  return true
}

/**
 * Frees places of the company's at Connect (an active consent holds one
 * until it is ended, an unsigned one for 15 minutes) from consents the
 * company no longer needs: those of removed connections the bank did not end
 * at the time. Called when Connect refuses a new consent over that limit.
 * True when one was ended now, so asking again can succeed.
 */
async function releaseHeldConsents(ctx: OperationContext, connect: BankFeedConnect): Promise<boolean> {
  const { data, error } = await ctx.supabase
    .from('bank_connections')
    .select('id, bic, affiliated_aspsp_id, psu_type, consent_attempt')
    .eq('company_id', ctx.companyId)
    .eq('aggregator', OPEN_PAYMENTS_AGGREGATOR)
    .eq('status', 'revoked')
    .or(NAMES_UNENDED_CONSENT)
  if (error) ctx.log.warn('removed connections with a live consent not read', { message: error.message })
  let freed = false
  for (const removed of (data ?? []) as UnendedConsentRow[]) {
    if ((await endUnendedConsents(ctx, connect, removed)).includes('ended')) freed = true
  }
  return freed
}

/**
 * Remove the connection and end the consents it names at the bank;
 * supersededById names the connection that replaced it, when no person
 * removed it. expectedToken: the bank configuration a caller decided on, read
 * before it looked (bank_configuration_token); the removal is then refused
 * (BANK_CONFIGURATION_CHANGED) when anything changed since.
 */
export async function disconnectBankFeedConnection(
  ctx: OperationContext,
  connectionId: string,
  supersededById: string | null = null,
  expectedToken: string | null = null,
): Promise<OperationOutcome<{ connection_id: string }>> {
  const row = await loadRow(ctx, connectionId)
  if (!row) return { ok: false, code: 'NOT_FOUND' }
  let released
  try {
    const token = expectedToken ?? (await readBankConfiguration(ctx.supabase, ctx.companyId, connectionId)).token
    released = await disconnectBankConnection(ctx.supabase, ctx.companyId, ctx.userId, connectionId, token)
  } catch (error) {
    return databaseFailure(error)
  }

  // The local disconnect stands. Ending the consents at the bank is best
  // effort; one the bank did not end stays on the row, because Connect keeps
  // counting it as the company's bank connection: the next attempt ends it.
  const connect = getBankFeedConnect()
  if (row.bic && connect) {
    await endRemovedConsents(ctx, connect, row, consentsOf({ session_id: released.session_id, consent_attempt: row.consent_attempt }))
  }
  const ended = { connectionId, bankName: released.bank_name, userId: ctx.userId, companyId: ctx.companyId }
  await emitQuietly(ctx, supersededById
    ? { type: 'bank_connection.superseded', payload: { ...ended, supersededById } }
    : { type: 'bank_connection.revoked', payload: ended })
  return { ok: true, data: { connection_id: connectionId } }
}

/**
 * The consents of every connection a person made, read before their account
 * is erased (api/account/delete): the erasure removes the connections, clears
 * their session_id and deletes the numbers the consents were created with,
 * which ends nothing at the bank. The returned call ends them, for after the
 * erasure has gone through. It names them on the removed rows before any bank
 * is asked, so one it does not get to, or the bank does not end, is the daily
 * retry's. Null when there is none, or no connector key to end it with.
 */
export async function prepareConsentEnds(userId: string, log: OperationContext['log']): Promise<(() => Promise<void>) | null> {
  const connect = getBankFeedConnect()
  if (!connect) return null
  const supabase = createServiceClient()
  type ErasedRow = UnendedConsentRow & Pick<Row, 'company_id' | 'session_id'>
  const rows = await fetchAllRows<ErasedRow>(({ from, to }) =>
    supabase
      .from('bank_connections')
      .select('id, company_id, bic, affiliated_aspsp_id, psu_type, session_id, consent_attempt')
      .eq('user_id', userId)
      .eq('aggregator', OPEN_PAYMENTS_AGGREGATOR)
      .or(`session_id.not.is.null,${NAMES_UNENDED_CONSENT}`)
      .order('id', { ascending: true })
      .range(from, to),
  )
  if (rows.length === 0) return null
  const contextOf = (row: ErasedRow): OperationContext => ({ supabase, companyId: row.company_id, userId, log })
  // A party that cannot be read now is built at the end instead, without the number.
  const held = await mapWithConcurrency(rows, CONSENT_END_CONCURRENCY, async (row) => ({
    row,
    party: await partyFor(contextOf(row), row, UNATTENDED_SIGNER, false).catch((error: unknown) => {
      log.warn('consent end: the party was not read now; it is built at the end without the number', { connectionId: row.id, message: error instanceof Error ? error.message : String(error) })
      return undefined
    }),
  }))
  return async () => {
    const removed = held.map(({ row, party }) => ({ row: asRemoved(row), party }))
    await mapWithConcurrency(removed, CONSENT_END_CONCURRENCY, ({ row }) => nameUnendedConsents(contextOf(row), row, new Set(consentsOf(row))))
    await mapWithConcurrency(removed, CONSENT_END_CONCURRENCY, ({ row, party }) => endUnendedConsents(contextOf(row), connect, row, party))
  }
}

/** The connection as the dashboard shows it, for the routes that answer with one. */
export async function getBankFeedConnection(ctx: OperationContext, connectionId: string): Promise<OperationOutcome<ConnectionView>> {
  const row = await loadRow(ctx, connectionId)
  if (!row) return { ok: false, code: 'NOT_FOUND' }
  return { ok: true, data: connectionView(row) }
}
