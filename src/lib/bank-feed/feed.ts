/**
 * Sync one Open Payments connection now: the shared runner behind the cron,
 * "Synka nu", the first import after account selection and agents. Failures
 * come back as codes (lib/bank-sync/trigger-sync-contract.ts), never thrown,
 * so each door maps them to its own envelope.
 *
 *   - The connection's lease is claimed before the bank is asked (lease.ts):
 *     the ordinary 15-minute cooldown, whoever asks; a spent daily budget holds
 *     it for the service's Retry-After.
 *   - The window: the caller's, or the first import's extended history
 *     window while the bank still serves it (Swedbank: 760 days for 60
 *     minutes after the consent was created, then 88 days; a first import
 *     the cron retries later asks for the ordinary window and says so in
 *     history_window), or the gap since the last successful sync plus a day
 *     of overlap, at least a week, at most the bank's transactionHistoryMaxDays
 *     (88 when the bank does not say); an account switched on again since that
 *     sync is asked for from its own last read (accountIncrementalWindow). The bank's limits come from the
 *     adapter's cached `bank` details. A first import never asks past the
 *     company's books' start (lib/bank-sync/books-start.ts), short of the
 *     ordinary window.
 *   - A consent the bank reports over flips the row to 'expired' through
 *     persist_bank_sync_failure, which is what the bank notices read to ask
 *     for a renewal. So does a refusal the bank repeats until a person acts
 *     (a permanent consent failure code, ./failure-text.ts), with that code's
 *     own sentence: the cron reads active and error rows only, so it stops
 *     asking. So does the bank saying that it does not know the consent or
 *     an account the read named (isUnknownToBank, ./connect.ts) still at
 *     least the cron's six-hour hold after it first said so, and the bank
 *     refusing the read without saying why (isUnexplainedRefusal) for a day;
 *     until then the row waits in 'error' with the renewal sentence and is
 *     read again. One account the bank fails does not keep the others from
 *     being read (failedForOneAccount). A provider
 *     failure leaves the row alone: the consent is fine and the next run
 *     tries again.
 *   - A read that stops on an account no longer bound to the connection
 *     (BANK_INGEST_ROUTE_UNRESOLVED) asks the person to save the account
 *     choice again, unless another active connection holds every account it
 *     reads (takenOverBy, ./handover.ts): then the scheduled sync ends it the
 *     way a person removes a connection, since saving would move the
 *     accounts back.
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import type { AisParty } from '@accounted/connect-contract'
import { OPEN_PAYMENTS_AGGREGATOR } from '@/lib/bank-sync/aggregator'
import { isBankRoutingConflict, isBankRouteUnresolved, resolveBankIngestRoute } from '@/lib/bank-sync/ingest-route'
import { clampToBooksStart, resolveBooksStart } from '@/lib/bank-sync/books-start'
import { isSyncedAccount } from '@/lib/bank-sync/mirror-card-account'
import {
  BankSyncResultObsoleteError,
  persistBankRouteNeedsConfiguration,
  persistBankSyncFailure,
  persistBankSyncResult,
} from '@/lib/bank-sync/persist-sync-result'
import { sweepAfterOverlappingSync } from '@/lib/bank-sync/post-sync-sweep'
import { SYNC_COOLDOWN_MS, type TriggerSyncInput, type TriggerSyncLogger, type TriggerSyncResult } from '@/lib/bank-sync/trigger-sync-contract'
import { createLogger, type Logger } from '@/lib/logger'
import { eventBus } from '@/lib/events/bus'
import { announceSyncedTransactions } from '@/lib/transactions/announce-synced'
import { stableExternalIdHead } from '@/lib/transactions/external-id'
import { escapeLikePattern } from '@/lib/supabase/like-pattern'
import { BankFeedError, BankFeedRefusedError, BankThrottledError, ConsentOverError, ProviderUnavailableError, RateLimitedError, getBankFeedConnect, isUnexplainedRefusal, isUnknownToBank, type BankFeedConnect } from './connect'
import { consentFailureText, isPermanentConsentFailure } from './failure-text'
import { accountIncrementalWindow, DAY_MS, DEFAULT_TRANSACTION_HISTORY_MAX_DAYS, isoDay, ordinaryHistoryDays, type SyncWindow } from './incremental-window'
import { claimBankFeedLease, holdBankFeedLease, rateLimitCooldownMs, rateLimitHoldUntil, releaseBankFeedLease, takeOverBankFeedHold, throttleCooldownMs, UNATTENDED_FAILURE_HOLD_MS } from './lease'
import { buildBankFeedParty, UNATTENDED_SIGNER, type BankFeedSignerInput } from './party'
import { syncOpenPaymentsAccount, type BankFeedAccount, type BankFeedIngestFn } from './sync'
import { accountDedupScope } from './account-scope'
import { readBankConfiguration } from '@/lib/cash-accounts/configuration'
import { takenOverBy, type BoundAccount, type HandoverCandidate } from './handover'
import { disconnectBankFeedConnection } from './service'
import { whereMigrationImportInPlace } from '@/lib/bookkeeping/sie-import-in-place'
import { mailedFileSyncOverlap } from '@/lib/bookkeeping/imported-entries'

/** Shown on a connection whose consent is over; the bank notices surface it. */
export const CONSENT_EXPIRED_MESSAGE = 'Samtycket till banken har löpt ut. Koppla banken igen med BankID för att fortsätta hämta transaktioner.'
export const SYNC_FAILED_MESSAGE = 'Hämtningen från banken misslyckades. Försök igen om en stund.'
/**
 * Shown on a connection whose read the bank answered as not knowing the
 * consent or the account it named (isUnknownToBank): a renewal lists the
 * accounts the bank knows now. The consent need not have run out, so the
 * expiry sentence would not say what happened. The first such answer leaves
 * the row in 'error' with this sentence, stamped with that run's start
 * (sync_result_started_at): how a later run knows how long the bank has
 * been saying it (refusedSince).
 */
export const UNKNOWN_TO_BANK_MESSAGE = 'Banken känner inte längre igen kopplingen eller ett av kontona i den. Förnya kopplingen med BankID för att fortsätta synka.'

/**
 * Since when the bank has given the answer `message` tells of: the start of
 * the run that left the sentence on the row, null when the row does not carry
 * it. A success clears the sentence, and another failure that leaves its own
 * sentence replaces it, so the time is that of an unbroken run of the same
 * answer.
 */
function refusedSince(connection: Pick<FeedConnection, 'status' | 'error_message' | 'sync_result_started_at'>, message: string): number | null {
  if (connection.status !== 'error' || connection.error_message !== message || !connection.sync_result_started_at) return null
  const since = new Date(connection.sync_result_started_at).getTime()
  return Number.isFinite(since) ? since : null
}

/**
 * Shown on a connection the bank refuses with a permanent consent failure
 * code: the code's own sentence (the one the BankID step shows for it), then
 * the renewal, since only a new consent signed by someone the bank accepts
 * brings the feed back.
 */
export function consentRefusedMessage(providerCode: string | null): string {
  if (isReadAuthenticationRefusal(providerCode)) return READ_AUTHENTICATION_REFUSED_MESSAGE
  return `${consentFailureText(providerCode).sv} Förnya kopplingen med BankID för att fortsätta hämta transaktioner.`
}

/**
 * A read the bank refuses as AUTHENTICATION_FAILED: the bank no longer
 * accepts the consent's access. In production no connection read again after
 * it without a renewal (62 refusals on three connections, 2026-10-22 to
 * 11-06), while the cron asked every six hours with "Försök igen om en
 * stund". In the BankID step the same code is a signing that failed and may
 * be tried again (./failure-text.ts), so it is a read refusal only, not one
 * of OPEN_BANKING_PERMANENT_FAILURES.
 */
export const READ_AUTHENTICATION_REFUSED_MESSAGE = 'Banken godtar inte längre kopplingens behörighet. Förnya kopplingen med BankID för att fortsätta synka.'

function isReadAuthenticationRefusal(providerCode: string | null | undefined): boolean {
  return providerCode?.trim().toUpperCase() === 'AUTHENTICATION_FAILED'
}

/** How long a bank must keep refusing without saying why (isUnexplainedRefusal) before the connection waits for a renewal. */
export const UNEXPLAINED_REFUSAL_LASTS_MS = 24 * 60 * 60 * 1000

/**
 * The answers that end a connection only once they have lasted: the sentence
 * the first one leaves on the row, and how much later the same answer means
 * that nothing but a renewal helps. Null for every other failure.
 */
function lastingRefusal(error: unknown): { message: string; lastsMs: number } | null {
  if (isUnknownToBank(error)) return { message: UNKNOWN_TO_BANK_MESSAGE, lastsMs: UNATTENDED_FAILURE_HOLD_MS }
  if (isUnexplainedRefusal(error)) return { message: READ_AUTHENTICATION_REFUSED_MESSAGE, lastsMs: UNEXPLAINED_REFUSAL_LASTS_MS }
  return null
}

/** How long after the consent was created the extended history is served, when the bank does not say (Swedbank: 60). */
export const DEFAULT_EXTENDED_HISTORY_WINDOW_MINUTES = 60
/**
 * Days kept off the edge of the extended history a first import asks for.
 * Länsförsäkringar lists 395 days and refuses a dateFrom exactly 395 days back
 * ("Max history is limited to 13 months"); counting in UTC against a bank's
 * Stockholm calendar can also land a day past the edge.
 */
export const EXTENDED_HISTORY_MARGIN_DAYS = 3

export interface FeedConnection {
  id: string
  company_id: string
  user_id: string
  bank_name: string | null
  session_id: string | null
  status: string
  bic: string | null
  affiliated_aspsp_id: string | null
  psu_type: string | null
  accounts_data: BankFeedAccount[] | null
  last_synced_at: string | null
  initial_sync_completed_at: string | null
  sync_lease_until: string | null
  /** The bank's enrichment time the last sync's account details reported; decides whether this sync asks for it again. */
  last_enriched_at?: string | null
  /** When the row (and so its first consent) was created: the extended history window counts from here. */
  created_at?: string | null
  consent_attempt: { extended_history_days?: number | null; selection?: { extended_history_days?: number | null } } | null
  /** What the last failed sync left on the row, and when that run started: the sentence of a lasting refusal on an 'error' row says since when the bank has given that answer (refusedSince). */
  error_message?: string | null
  sync_result_started_at?: string | null
}

export const FEED_CONNECTION_COLUMNS =
  'id, company_id, user_id, bank_name, session_id, status, bic, affiliated_aspsp_id, psu_type, accounts_data, last_synced_at, initial_sync_completed_at, sync_lease_until, last_enriched_at, created_at, consent_attempt, error_message, sync_result_started_at'

/**
 * Whether an unattended sync asks the service for the account's enrichment
 * facts (one details read at the bank per account). Only the first sync of
 * a UTC day may ask, and only while the stored last_enriched_at is missing
 * or older than today: a bank that reports no stamp at all (Swedbank) would
 * otherwise be asked on every run, and two details reads a day on top of the
 * two transaction reads is the whole of the four unattended reads per
 * account and day Open Payments allows. The stamp is informational (the
 * seven-day re-read takes the enrichment either way), so one ask a day is
 * enough. A sync a person triggered never asks.
 */
export function shouldAskForEnrichment(connection: Pick<FeedConnection, 'last_enriched_at' | 'last_synced_at'>, unattended: boolean, now: number): boolean {
  if (!unattended) return false
  const today = isoDay(now)
  const synced = connection.last_synced_at ? new Date(connection.last_synced_at).getTime() : Number.NaN
  if (Number.isFinite(synced) && isoDay(synced) >= today) return false
  if (!connection.last_enriched_at) return true
  const stamped = new Date(connection.last_enriched_at).getTime()
  if (!Number.isFinite(stamped)) return true
  return isoDay(stamped) < today
}

/** When the bank does not say how far back it serves right after a consent, a year is asked for. */
export const DEFAULT_EXTENDED_HISTORY_DAYS = 365

/** What the bank serves: on an ordinary read, and for how long after the consent the extended range. */
export interface BankHistoryLimits {
  maxDays: number
  extendedWindowMinutes: number
}

const moduleLog = createLogger('bank-feed/feed')

export const DEFAULT_BANK_HISTORY_LIMITS: BankHistoryLimits = { maxDays: DEFAULT_TRANSACTION_HISTORY_MAX_DAYS, extendedWindowMinutes: DEFAULT_EXTENDED_HISTORY_WINDOW_MINUTES }

/**
 * Banks whose extended history closes sooner than the details or the default
 * say, by BIC: Länsförsäkringar serves past 90 days for 20 minutes after the
 * consent is created (Open Payments support, 2026-10-15). The shorter one
 * counts, so a first import made later asks for the ordinary window at once
 * instead of being refused first.
 */
export const EXTENDED_HISTORY_WINDOW_CAP_MINUTES: Readonly<Record<string, number>> = { ELLFSESS: 20 }

function capExtendedWindow(bic: string, limits: BankHistoryLimits): BankHistoryLimits {
  const cap = EXTENDED_HISTORY_WINDOW_CAP_MINUTES[bic.toUpperCase()]
  return cap === undefined ? limits : { ...limits, extendedWindowMinutes: Math.min(limits.extendedWindowMinutes, cap) }
}

/** The bank's history limits from the adapter's cached details, an ordinary read never past UNATTENDED_MAX_LOOKBACK_DAYS and the extended window never past the bank's known cap; the defaults when the bank or the adapter cannot say. */
export async function bankHistoryLimits(connect: BankFeedConnect, companyId: string, bic: string): Promise<BankHistoryLimits> {
  if (typeof connect.getBankDetails !== 'function') return capExtendedWindow(bic, DEFAULT_BANK_HISTORY_LIMITS)
  try {
    const bank = await connect.getBankDetails(companyId, bic)
    return capExtendedWindow(bic, {
      maxDays: ordinaryHistoryDays(bank.transactionHistoryMaxDays),
      extendedWindowMinutes: bank.extendedTransactionHistoryAvailableWindowMinutes ?? DEFAULT_EXTENDED_HISTORY_WINDOW_MINUTES,
    })
  } catch (error) {
    // The defaults, as the docstring says: they only size the window asked
    // for, and rows outside it are read by a later sync.
    moduleLog.warn('bank details not read; the default history limits apply', {
      companyId,
      bic,
      error: error instanceof Error ? error.message : String(error),
    })
    return capExtendedWindow(bic, DEFAULT_BANK_HISTORY_LIMITS)
  }
}

/**
 * Whether the bank still serves the extended history: the consent was
 * created (the row inserted right after it) less than the bank's window
 * ago. A consent made anew by a restart is younger than the row, so this
 * errs towards the ordinary window, never the other way. An unknown
 * creation time counts as open.
 */
export function extendedHistoryWindowOpen(connection: Pick<FeedConnection, 'created_at'>, extendedWindowMinutes: number, now: number): boolean {
  const createdAt = connection.created_at ? new Date(connection.created_at).getTime() : Number.NaN
  if (!Number.isFinite(createdAt)) return true
  return now - createdAt < extendedWindowMinutes * 60 * 1000
}
/** The first import overlaps the Enable Banking history by a week; dedupe makes the overlap harmless. */
export const FIRST_IMPORT_OVERLAP_DAYS = 7

export type SyncTrigger = 'agent' | 'cron' | 'manual' | 'initial'

/**
 * The first import's window: banks serve their extended history only right
 * after the consent (Swedbank: 760 days for 60 minutes, then 88 days), so the
 * import asks for it at once, from the later of the Enable Banking history's
 * last booked day minus a week (a switch) and today minus the extended window.
 */
export function initialWindow(input: { extendedHistoryDays: number | null | undefined; lastBookedDate: string | null }, now: number): SyncWindow & { lookbackDays: number } {
  const days = input.extendedHistoryDays && input.extendedHistoryDays > 0 ? input.extendedHistoryDays : DEFAULT_EXTENDED_HISTORY_DAYS
  const earliest = now - days * DAY_MS
  const overlap = input.lastBookedDate ? new Date(`${input.lastBookedDate}T00:00:00Z`).getTime() - FIRST_IMPORT_OVERLAP_DAYS * DAY_MS : Number.NaN
  const from = Number.isFinite(overlap) ? Math.max(earliest, overlap) : earliest
  return { fromDate: isoDay(Math.min(from, now)), toDate: isoDay(now), lookbackDays: Math.max(1, Math.round((now - Math.min(from, now)) / DAY_MS)) }
}

/**
 * The newest booking day among the rows one account has stored on this
 * connection, found by the start of its own keys (`eb_{scope}_`).
 *
 * A first import overlaps, per account, the later of this and the history
 * the connection took over (takenOverLastBookedDay): never the connection's
 * newest row. A first import stopped after one account (the run's deadline,
 * a failure, a kill) has stored that account's rows up to today, and the
 * next attempt asked every other account for a week only, then marked the
 * import done, so their history was cut short for good. A first import the
 * bank had not finished (PH 195) still resumes, per account. A read that
 * fails counts as no row: the longer window, whose overlap the stored keys
 * dedupe.
 */
async function ownLastBookedDay(
  supabase: SupabaseClient,
  connection: Pick<FeedConnection, 'id' | 'company_id'>,
  account: BankFeedAccount,
): Promise<string | null> {
  const { data } = await supabase
    .from('transactions')
    .select('date')
    .eq('company_id', connection.company_id)
    .eq('bank_connection_id', connection.id)
    .like('external_id', `${escapeLikePattern(stableExternalIdHead('eb', accountDedupScope(account)))}%`)
    .order('date', { ascending: false })
    .limit(1)
    .maybeSingle()
  return (data as { date?: string } | null)?.date ?? null
}

/** The newest booking day of the history a connection took over: rows stored before the connection was made. */
async function takenOverLastBookedDay(
  supabase: SupabaseClient,
  connection: Pick<FeedConnection, 'id' | 'company_id' | 'created_at'>,
): Promise<string | null> {
  let query = supabase
    .from('transactions')
    .select('date')
    .eq('company_id', connection.company_id)
    .eq('bank_connection_id', connection.id)
  // Without a creation time every row counts, as before this was per account.
  if (connection.created_at) query = query.lt('created_at', connection.created_at)
  const { data } = await query.order('date', { ascending: false }).limit(1).maybeSingle()
  return (data as { date?: string } | null)?.date ?? null
}

export interface RunOpenPaymentsSyncInput extends TriggerSyncInput {
  trigger?: SyncTrigger
  /** The window to ask for instead of the incremental one (the first import after account selection). */
  window?: SyncWindow
  /** A person is present (IP and user agent): the bank does not count the read against the unattended budget. */
  signer?: BankFeedSignerInput
  /** The cron acts for the connection's owner, not a signed-in member. */
  unattended?: boolean
  ingest?: BankFeedIngestFn
  connect?: BankFeedConnect
  /**
   * Absolute deadline (epoch ms) from the cron's time budget, checked before
   * each account is read: one read can wait AIS_SYNC_TIMEOUT_MS at Connect,
   * and a connection has as many reads as it has accounts.
   */
  deadlineMs?: number
}

type FailureClass = 'session_expired' | 'consent_refused' | 'rate_limited' | 'throttled' | 'bank_unavailable' | 'unknown'

function classify(
  error: unknown,
  connection: Pick<FeedConnection, 'status' | 'error_message' | 'sync_result_started_at'>,
  now: number,
): { status: 'expired' | 'error' | null; code: 'BANK_SESSION_EXPIRED' | 'BANK_RATE_LIMITED' | 'BANK_THROTTLED' | 'BANK_SYNC_FAILED'; errorClass: FailureClass } {
  if (error instanceof ConsentOverError) return { status: 'expired', code: 'BANK_SESSION_EXPIRED', errorClass: 'session_expired' }
  // The bank refuses the consent with a code the person resolves in the
  // online bank (an agreement, a right, KYC, crm#1355): it answers the same
  // on every read until someone renews, so the row needs a renewal exactly
  // like a consent that is over, never an endless retry.
  if (error instanceof BankFeedRefusedError
    && (isPermanentConsentFailure(error.providerCode) || isReadAuthenticationRefusal(error.providerCode))) {
    return { status: 'expired', code: 'BANK_SESSION_EXPIRED', errorClass: 'consent_refused' }
  }
  // The bank does not know the consent or an account the read named ("Invalid
  // account id"), or refuses the read without saying why. The first answer
  // parks the row in 'error' with the renewal sentence, and the cron reads it
  // again after its hold. The same answer once it has lasted (lastingRefusal)
  // means only a new consent helps: the row needs a renewal, not a read every
  // six hours. The same answer sooner (a person's Synka nu, an agent) changes
  // nothing on the row, so a passing answer and quick retries never end a
  // connection.
  const lasting = lastingRefusal(error)
  if (lasting) {
    const since = refusedSince(connection, lasting.message)
    if (since === null) return { status: 'error', code: 'BANK_SYNC_FAILED', errorClass: 'unknown' }
    return now - since >= lasting.lastsMs
      ? { status: 'expired', code: 'BANK_SESSION_EXPIRED', errorClass: 'session_expired' }
      : { status: null, code: 'BANK_SYNC_FAILED', errorClass: 'unknown' }
  }
  if (error instanceof RateLimitedError) return { status: null, code: 'BANK_RATE_LIMITED', errorClass: 'rate_limited' }
  if (error instanceof BankThrottledError) return { status: null, code: 'BANK_THROTTLED', errorClass: 'throttled' }
  if (error instanceof ProviderUnavailableError) return { status: null, code: 'BANK_SYNC_FAILED', errorClass: 'bank_unavailable' }
  return { status: 'error', code: 'BANK_SYNC_FAILED', errorClass: 'unknown' }
}

/** A bank that takes longer than this to refuse one account is not answering: the next account would wait the same. */
const ONE_ACCOUNT_REFUSED_WITHIN_MS = 30_000

/**
 * Whether a failed read says something about its own account only: the bank
 * answered, soon, with a failure that is neither the consent's nor its read
 * budget's. The connection's other accounts are then still worth asking for.
 * A failure of our own (a row not stored) is not the bank's, and stops the
 * sync as before.
 */
function failedForOneAccount(error: unknown, tookMs: number, connection: FeedConnection, now: number): boolean {
  if (!(error instanceof BankFeedError) || tookMs >= ONE_ACCOUNT_REFUSED_WITHIN_MS) return false
  const { errorClass } = classify(error, connection, now)
  return errorClass === 'bank_unavailable' || errorClass === 'unknown'
}

/**
 * The live Open Payments connection holding every account this one reads,
 * if one does (takenOverBy); null when none does, or the company's rows
 * cannot be read.
 */
async function connectionHoldingEveryAccount(supabase: SupabaseClient, connection: FeedConnection): Promise<string | null> {
  const { data: liveRows, error } = await supabase
    .from('bank_connections')
    .select('id, aggregator, status, accounts_data')
    .eq('company_id', connection.company_id)
    .eq('status', 'active')
    .is('superseded_by', null)
    .neq('id', connection.id)
  const live = Array.isArray(liveRows) ? (liveRows as Array<HandoverCandidate & { status: string }>) : []
  if (error || live.length === 0) return null
  const { data: bound, error: boundError } = await supabase
    .from('cash_accounts')
    .select('bank_connection_id, iban, currency, enabled')
    .eq('company_id', connection.company_id)
    .in('bank_connection_id', live.map((row) => row.id))
  if (boundError || !Array.isArray(bound)) return null
  return takenOverBy({ row: { ...connection, aggregator: OPEN_PAYMENTS_AGGREGATOR }, live, bound: bound as BoundAccount[] })
}

/** The sync's logger as an operation takes it (it has no child loggers to give). */
function asOperationLog(log: TriggerSyncLogger): Logger {
  const meta = (args: unknown[]) => args[0] as Record<string, unknown> | undefined
  const operationLog: Logger = {
    info: (message, ...args) => log.info(message, meta(args)),
    warn: (message, ...args) => log.warn(message, meta(args)),
    error: (message, ...args) => log.error(message, meta(args)),
    child: () => operationLog,
  }
  return operationLog
}

/**
 * Ends a connection another one has taken every account of, the way a person
 * removes one (disconnectBankFeedConnection: its consents are ended, its
 * history stays, the event names the connection that replaced it). It is
 * decided on the connection as the bank configuration reads it, not as the
 * sync began, and the removal is refused when that configuration has changed
 * since (a save of either connection's choice, a removal), so a choice saved
 * meanwhile is never lost and two connections never end each other. True
 * when it is ended. Never throws: a sync answers with a code.
 */
async function endTakenOverConnection(
  supabase: SupabaseClient,
  input: { companyId: string; userId: string; connectionId: string; log: TriggerSyncLogger },
  connection: FeedConnection,
): Promise<boolean> {
  try {
    // The connection and the token come from one snapshot (read_bank_configuration).
    const snapshot = await readBankConfiguration(supabase, input.companyId, input.connectionId)
    const current = snapshot.connection
    if (current.status !== 'active' && current.status !== 'error') return false
    const accounts = Array.isArray(current.accounts_data) ? (current.accounts_data as BankFeedAccount[]) : []
    const holder = await connectionHoldingEveryAccount(supabase, { ...connection, status: current.status, accounts_data: accounts })
    if (!holder) return false
    const ended = await disconnectBankFeedConnection({ supabase, companyId: input.companyId, userId: input.userId, log: asOperationLog(input.log) }, input.connectionId, holder, snapshot.token)
    if (ended.ok) {
      input.log.info('open payments sync: every account is read by another connection, which replaces this one', { connectionId: input.connectionId, supersededById: holder })
      return true
    }
    input.log.warn('open payments sync: a connection another one replaces was not ended', { connectionId: input.connectionId, supersededById: holder, code: ended.code })
  } catch (error) {
    input.log.warn('open payments sync: a connection another one replaces was not ended', { connectionId: input.connectionId, message: error instanceof Error ? error.message : String(error) })
  }
  return false
}

export async function runOpenPaymentsSync(supabase: SupabaseClient, input: RunOpenPaymentsSyncInput): Promise<TriggerSyncResult> {
  const { companyId, userId, connectionId, log } = input
  const now = input.now ?? Date.now()
  const trigger: SyncTrigger = input.trigger ?? 'agent'

  const { data: row, error: rowError } = await supabase
    .from('bank_connections')
    .select(FEED_CONNECTION_COLUMNS)
    .eq('id', connectionId)
    .eq('company_id', companyId)
    .eq('aggregator', OPEN_PAYMENTS_AGGREGATOR)
    .maybeSingle()
  if (rowError) throw rowError
  if (!row) return { ok: false, code: 'NOT_FOUND', connection_id: connectionId }
  const connection = row as unknown as FeedConnection
  const connect = input.connect ?? getBankFeedConnect()
  if (!connect) {
    log.error('open payments sync without a connector key', { connectionId })
    return { ok: false, code: 'BANK_SYNC_FAILED', connection_id: connectionId }
  }
  if (connection.status !== 'active' && connection.status !== 'error') {
    return { ok: false, code: 'BANK_SYNC_NOT_ACTIVE', connection_id: connectionId, status: connection.status }
  }
  const accounts = (connection.accounts_data ?? []).map((a) => ({ ...a })).filter((a) => isSyncedAccount(a))
  if (accounts.length === 0 || !connection.session_id || !connection.bic) {
    return { ok: false, code: 'BANK_SYNC_NO_ACCOUNTS', connection_id: connectionId }
  }

  // A person or an agent writes as themselves: viewers get raw inserts only.
  let rawInsertOnly = false
  if (!input.unattended) {
    const { data: membership, error: membershipError } = await supabase
      .from('company_members')
      .select('role')
      .eq('company_id', companyId)
      .eq('user_id', userId)
      .maybeSingle()
    if (membershipError) throw membershipError
    if (!membership) return { ok: false, code: 'NOT_FOUND', connection_id: connectionId }
    rawInsertOnly = (membership as { role?: string }).role === 'viewer'
  }

  // A lease held for hours is a spent daily budget or a failed unattended
  // read: say so, do not spend another read. A person at the screen (their IP
  // address forwarded) reads outside that budget, since Connect does not count
  // the read and the bank lifts its four-a-day limit (Open Payments support,
  // 2026-10-14), so the hold does not keep them away; a sync in progress
  // still does.
  const rateLimitedUntil = rateLimitHoldUntil(connection, now)
  const personPresent = !input.unattended && Boolean(input.signer?.ipAddress?.trim())
  const passHold = personPresent && rateLimitedUntil !== null && Boolean(connection.sync_lease_until)
  if (rateLimitedUntil !== null && !passHold) {
    return {
      ok: false, code: 'BANK_RATE_LIMITED', connection_id: connectionId, status: connection.status,
      next_allowed_at: new Date(rateLimitedUntil).toISOString(), retry_after_seconds: Math.max(1, Math.ceil((rateLimitedUntil - now) / 1000)),
    }
  }
  const cooldown = (until: number): TriggerSyncResult => ({
    ok: false, code: 'BANK_SYNC_COOLDOWN', connection_id: connectionId,
    next_allowed_at: new Date(until).toISOString(), retry_after_seconds: Math.max(1, Math.ceil((until - now) / 1000)),
  })
  // A successful sync within the window: the data is fresh. The first import
  // (a connection that has never completed one) is never fresh, whatever asks.
  const initial = !connection.initial_sync_completed_at
  const lastSynced = connection.last_synced_at ? new Date(connection.last_synced_at).getTime() : null
  if (!initial && lastSynced !== null && now - lastSynced < SYNC_COOLDOWN_MS) return cooldown(lastSynced + SYNC_COOLDOWN_MS)
  const heldLease = connection.sync_lease_until ? new Date(connection.sync_lease_until).getTime() : null
  if (heldLease !== null && heldLease > now && !passHold) return cooldown(heldLease)
  const claimed = passHold
    ? await takeOverBankFeedHold(supabase, connectionId, connection.sync_lease_until as string, now)
    : await claimBankFeedLease(supabase, connectionId, now)
  if (!claimed) {
    log.info('open payments sync: lease held by a concurrent caller', { connectionId })
    return cooldown(now + SYNC_COOLDOWN_MS)
  }

  // PSU-ID on every read, attended or not: the one the consent was created
  // with (several banks require the same PSU-ID on every later call to it),
  // else the connection owner's number on file. An unattended read sends no
  // IP or user agent: that would claim a person is present.
  const party = await buildBankFeedParty(supabase, {
    companyId,
    bic: connection.bic,
    affiliatedAspspId: connection.affiliated_aspsp_id,
    psuType: connection.psu_type,
    signer: input.signer ?? UNATTENDED_SIGNER,
    userId: connection.user_id,
    connectionId: connection.id,
  })
  if (!party.ok) {
    log.error('open payments sync has no organisationsnummer', { connectionId, code: party.outcome.code })
    return { ok: false, code: 'BANK_SYNC_FAILED', connection_id: connectionId }
  }

  let window: SyncWindow
  /** The window's start per account uid (a first import's by ownLastBookedDay); `window` has the earliest. Empty for a caller's own window. */
  const accountFrom = new Map<string, string>()
  /** The order the accounts are read in; see the first import below. */
  let readOrder: BankFeedAccount[] = accounts
  let historyWindow: 'extended' | 'ordinary' | undefined
  let booksStart: string | null = null
  if (input.window) {
    window = input.window
  } else if (initial) {
    const limits = await bankHistoryLimits(connect, companyId, connection.bic)
    // The extended range only with the person present and while the bank
    // still serves it. A first import the cron or an agent retries would
    // otherwise ask for two years without anyone there: Swedbank refuses that
    // ("Mandatory header is missing: PSU-User-Agent", 2026-10-26) and PSD2
    // guarantees 90 days only (UNATTENDED_MAX_LOOKBACK_DAYS), so it asks for
    // the ordinary window and says so. A period the bank refuses with the
    // person present is stepped later by Connect (effective_date_from).
    const extended = personPresent && extendedHistoryWindowOpen(connection, limits.extendedWindowMinutes, now)
    historyWindow = extended ? 'extended' : 'ordinary'
    const listedExtended = connection.consent_attempt?.selection?.extended_history_days ?? connection.consent_attempt?.extended_history_days ?? null
    const extendedHistoryDays = extended
      ? listedExtended && listedExtended > EXTENDED_HISTORY_MARGIN_DAYS ? listedExtended - EXTENDED_HISTORY_MARGIN_DAYS : null
      : limits.maxDays
    // Bank history starts where the books start (lib/bank-sync/books-start.ts):
    // rows from before it have no verifikat to land in here. Only the extended
    // history is cut; the ordinary window always comes, and a company without
    // a fiscal period (or an unanswered read) gets the whole range as before.
    booksStart = await resolveBooksStart(supabase, companyId, { now, log })
    const takenOver = await takenOverLastBookedDay(supabase, connection)
    const storedNothing: BankFeedAccount[] = []
    const storedSome: BankFeedAccount[] = []
    for (const account of accounts) {
      const own = await ownLastBookedDay(supabase, connection, account)
      ;(own ? storedSome : storedNothing).push(account)
      const lastBookedDate = own && (!takenOver || own > takenOver) ? own : takenOver
      const asked = initialWindow({ extendedHistoryDays, lastBookedDate }, now)
      accountFrom.set(account.uid, clampToBooksStart(asked.fromDate, booksStart, isoDay(now - limits.maxDays * DAY_MS)))
    }
    window = { fromDate: [...accountFrom.values()].sort()[0]!, toDate: isoDay(now) }
    // The accounts that have stored nothing yet are read first. A first
    // import the run's deadline cut short read the first accounts; its retry
    // read them again before the rest, each read one of the four unattended
    // reads a day the bank allows an account, so a connection that kept
    // landing late in its bank's turn could spend the first account's budget
    // while the next one was never read.
    readOrder = [...storedNothing, ...storedSome]
  } else {
    const limits = await bankHistoryLimits(connect, companyId, connection.bic)
    for (const account of accounts) {
      accountFrom.set(account.uid, accountIncrementalWindow(connection, account.balance_updated_at, now, limits.maxDays).fromDate)
    }
    window = { fromDate: [...accountFrom.values()].sort()[0]!, toDate: isoDay(now) }
  }
  const lookbackDays = Math.max(1, Math.round((new Date(`${window.toDate}T00:00:00Z`).getTime() - new Date(`${window.fromDate}T00:00:00Z`).getTime()) / DAY_MS))
  const { data: sieImport, error: sieOverlapError } = await whereMigrationImportInPlace(
    supabase
      .from('sie_imports')
      .select('id')
      .eq('company_id', companyId),
  )
    .gte('fiscal_year_end', window.fromDate)
    // The newest first: its sweep retries a bank sweep that did not finish.
    .order('imported_at', { ascending: false })
    .limit(1)
    .maybeSingle()
  // An unanswered check counts as an overlap: auto-categorizing rows an
  // import already booked, or skipping the sweep that links them, is what
  // books them twice (crm#1282); suppressing and sweeping costs nothing.
  if (sieOverlapError) {
    log.error('SIE overlap check failed: treating the window as covered by an import', {
      connectionId,
      companyId,
      code: sieOverlapError.code,
      message: sieOverlapError.message,
    })
  }
  const sieOverlap = Boolean(sieImport) || Boolean(sieOverlapError)

  const startedAt = new Date(now).toISOString()
  // Outside the try: rows an account stored before a later one failed are in
  // the inbox all the same, and the failure path announces them too. So are
  // the rows the failing account itself stored before it failed (rows ingest
  // rejected beside them, a consent that ended on the balance read after
  // them): its account sync reports them as soon as they are stored.
  const transactionIds: string[] = []
  let storedByFailingAccount: readonly string[] = []
  // The first account the bank failed while the others were still read. The
  // sync ends with it once they are: the connection stays due, held and told
  // about exactly as when it stopped there, but one account the bank cannot
  // read no longer keeps the rows of the accounts after it away.
  let accountFailure: { error: unknown; accountUid: string } | null = null
  let readingAccountUid: string | undefined
  let announced = false
  const announce = async () => {
    if (announced || rawInsertOnly) return
    announced = true
    await announceSyncedTransactions(supabase, { companyId, userId, transactionIds, log, context: { connectionId } })
  }
  try {
    let imported = 0
    let duplicates = 0
    let enrichedUpdated = 0
    // The bank's enrichment time is per account (Get Account Details): the
    // connection keeps the latest, and the window counts as enriched only
    // when every account that reports says so. Null when none reports.
    let lastEnrichedAt: string | null = null
    let windowEnriched: boolean | null = null
    let returnedMin: string | null = null
    let returnedMax: string | null = null
    let truncated = false
    const ledgerAccounts: string[] = []
    // The accounts whose window a mailed SIE file booked (imported-entries.ts):
    // no migration, but its verifikat may book the rows read now.
    const mailedLedgers: string[] = []
    const includeEnrichment = shouldAskForEnrichment(connection, input.unattended === true, now)
    let deadlineReached = false
    for (const account of readOrder) {
      if (input.deadlineMs !== undefined && Date.now() >= input.deadlineMs) {
        deadlineReached = true
        break
      }
      readingAccountUid = account.uid
      const bankRoute = await resolveBankIngestRoute(supabase, companyId, connectionId, account.uid, account.currency)
      ledgerAccounts.push(bankRoute.ledgerAccount)
      if (account.ledger_account && account.ledger_account !== bankRoute.ledgerAccount) {
        throw Object.assign(new Error('Bank account configuration changed before sync; reload the connection'), { code: 'PT409' })
      }
      const accountFromDate = accountFrom.get(account.uid) ?? window.fromDate
      const mailedOverlap = !sieOverlap && await mailedFileSyncOverlap(
        supabase, companyId, [bankRoute.ledgerAccount], { fromDate: accountFromDate, toDate: window.toDate }, log)
      if (mailedOverlap) mailedLedgers.push(bankRoute.ledgerAccount)
      const readStartedAt = Date.now()
      let result: Awaited<ReturnType<typeof syncOpenPaymentsAccount>>
      try {
        result = await syncOpenPaymentsAccount(supabase, {
          companyId, userId, connectionId, account, bankRoute, party: party.party as AisParty, bankName: connection.bank_name,
          fromDate: accountFromDate, toDate: window.toDate, ingest: input.ingest, connect, now,
          options: {
            ...(rawInsertOnly ? { rawInsertOnly: true } : {}),
            ...(sieOverlap || mailedOverlap ? { skipAutoCategorization: true } : {}),
          },
          ...(includeEnrichment ? { includeEnrichment: true } : {}),
          onStored: (ids) => { storedByFailingAccount = ids },
        })
      } catch (error) {
        // A second account that fails is the bank, not the account.
        if (accountFailure || !failedForOneAccount(error, Date.now() - readStartedAt, connection, now)) throw error
        accountFailure = { error, accountUid: account.uid }
        transactionIds.push(...storedByFailingAccount)
        storedByFailingAccount = []
        continue
      }
      storedByFailingAccount = []
      imported += result.imported
      duplicates += result.duplicates
      enrichedUpdated += result.enrichedUpdated ?? 0
      if (result.enrichment) {
        windowEnriched = (windowEnriched ?? true) && result.enrichment.windowEnriched
        if (result.enrichment.lastEnrichedAt && (!lastEnrichedAt || result.enrichment.lastEnrichedAt > lastEnrichedAt)) {
          lastEnrichedAt = result.enrichment.lastEnrichedAt
        }
      }
      transactionIds.push(...result.transactionIds)
      if (result.returnedMinBookingDate && (!returnedMin || result.returnedMinBookingDate < returnedMin)) returnedMin = result.returnedMinBookingDate
      if (result.returnedMaxBookingDate && (!returnedMax || result.returnedMaxBookingDate > returnedMax)) returnedMax = result.returnedMaxBookingDate
      if (result.truncated) {
        truncated = true
        log.warn('open payments sync: the bank had more pages than the service read', { connectionId, accountUid: account.uid })
      }
    }
    // History the books already hold (a completed SIE import over the window,
    // or a mailed SIE file's verifikat on an account read) is linked to its
    // verifikat, never left as unhandled rows. A viewer cannot update
    // transactions, so a viewer's sync never sweeps.
    if ((sieOverlap || mailedLedgers.length > 0) && imported > 0 && !rawInsertOnly) {
      await sweepAfterOverlappingSync(supabase, {
        companyId, userId, connectionId, ledgerAccounts: sieOverlap ? ledgerAccounts : mailedLedgers,
        fromDate: window.fromDate, toDate: window.toDate, returnedMin, sieImportId: sieImport?.id ?? null, log,
      })
    }
    if (accountFailure) {
      readingAccountUid = accountFailure.accountUid
      throw accountFailure.error
    }
    if (deadlineReached) {
      // Not stamped as synced: an account was left unread, and last_synced_at
      // decides both when the connection is due and how far back the next
      // read asks, so moving it would hide the unread account's days. On a
      // first import the window is per account (ownLastBookedDay), so
      // the unread account still gets its whole history next time. The rows
      // of the accounts that were read are stored and announced here; the
      // next read of them finds duplicates. The claim is given back, so a
      // person's Synka nu is not answered with a cooldown meanwhile.
      await announce()
      await releaseBankFeedLease(supabase, connectionId, new Date(now + SYNC_COOLDOWN_MS).toISOString(), now).catch((releaseError: unknown) => {
        // The claim then runs out by itself (SYNC_COOLDOWN_MS).
        log.warn('open payments sync: the lease was not given back', { connectionId, message: releaseError instanceof Error ? releaseError.message : String(releaseError) })
      })
      log.info('open payments sync stopped on the run deadline; the connection stays due', {
        connectionId, trigger, accounts: accounts.length, accountsRead: ledgerAccounts.length, imported, duplicates,
      })
      return {
        ok: false, code: 'BANK_SYNC_COOLDOWN', connection_id: connectionId, status: connection.status,
        next_allowed_at: new Date(now + SYNC_COOLDOWN_MS).toISOString(), retry_after_seconds: Math.ceil(SYNC_COOLDOWN_MS / 1000),
        deadline_reached: true,
      }
    }
    const completedAt = new Date().toISOString()
    await persistBankSyncResult(supabase, {
      companyId,
      connectionId,
      sessionId: connection.session_id,
      startedAt,
      completedAt,
      // Provider results only: balances and the dedup scope the first import stamped.
      accounts: accounts.map((a) => ({
        uid: a.uid,
        ...(a.balance !== undefined ? { balance: a.balance } : {}),
        ...(a.available_balance !== undefined ? { available_balance: a.available_balance } : {}),
        ...(a.balance_updated_at !== undefined ? { balance_updated_at: a.balance_updated_at } : {}),
        ...(a.balance_reference !== undefined ? { balance_reference: a.balance_reference } : {}),
        ...(a.dedup_scope ? { dedup_scope: a.dedup_scope } : {}),
      })),
      // A first import the bank had not finished stays owed: the rows that
      // came are stored and the next sync asks for the first import again (PH 195).
      initialSync: initial && !truncated ? { requestedFrom: window.fromDate, returnedMin, returnedMax, lookbackDays } : undefined,
    })
    // An observation, not configuration: the writer guard lets it through
    // like error_message (persistBankRouteNeedsConfiguration), and a failed
    // stamp never fails a sync whose rows are already stored.
    if (lastEnrichedAt) {
      const { error: enrichedError } = await supabase
        .from('bank_connections')
        .update({ last_enriched_at: lastEnrichedAt })
        .eq('id', connectionId)
        .eq('company_id', companyId)
      if (enrichedError) log.warn('open payments sync: last_enriched_at not stored', { connectionId, message: enrichedError.message })
    }
    await announce()
    log.info('open payments sync completed', {
      connectionId, trigger, imported, duplicates, enrichedUpdated, windowEnriched, lastEnrichedAt,
      from: window.fromDate, to: window.toDate, ...(historyWindow ? { historyWindow } : {}), ...(booksStart ? { booksStart } : {}),
    })
    return {
      ok: true,
      connection_id: connectionId,
      bank: connection.bank_name,
      imported,
      duplicates,
      from_date: window.fromDate,
      to_date: window.toDate,
      last_synced_at: completedAt,
      ...(historyWindow ? { history_window: historyWindow } : {}),
      enriched_updated: enrichedUpdated,
      window_enriched: windowEnriched,
    }
  } catch (error) {
    const errorText = (value: unknown) => (value instanceof Error ? value.message : String(value))
    // A hold not written only lets the next window read sooner: the sync has
    // already failed and answers so.
    const logHoldNotSet = (holdError: unknown, until: number) =>
      log.warn('open payments sync: the hold after a failed read was not set', { connectionId, until: new Date(until).toISOString(), message: errorText(holdError) })
    // Rows stored before the failure are in the inbox: without the event,
    // matching and the forecast never see them, and the next read only finds
    // them as duplicates. announceSyncedTransactions never throws.
    transactionIds.push(...storedByFailingAccount)
    await announce()
    if (error instanceof BankSyncResultObsoleteError) {
      log.warn('open payments sync result not persisted: the connection changed meanwhile', { connectionId })
      return { ok: false, code: 'BANK_SYNC_FAILED', connection_id: connectionId }
    }
    if (isBankRoutingConflict(error)) {
      if (isBankRouteUnresolved(error)) {
        // Every account this connection reads bound to another active
        // connection that reads it too: the same bank connected again under
        // another name left this one behind. Saving its choice again, as the
        // advice says, would move the accounts back, so the scheduled sync
        // ends it instead, as the connection's owner, as the newer one's save
        // would have (openPaymentsRowsTakenOver). A read a person or an agent
        // asked for leaves that to it.
        if (input.unattended === true && await endTakenOverConnection(supabase, { companyId, userId, connectionId, log }, connection)) {
          return { ok: false, code: 'BANK_SYNC_NOT_ACTIVE', connection_id: connectionId, status: 'revoked' }
        }
        await persistBankRouteNeedsConfiguration(supabase, { companyId, connectionId }).catch((persistError: unknown) => {
          log.warn('open payments sync: the routing conflict was not recorded on the connection', { connectionId, message: errorText(persistError) })
        })
      }
      log.warn('open payments sync stopped on a routing change', { connectionId })
      return { ok: false, code: 'BANK_SYNC_FAILED', connection_id: connectionId }
    }
    const failure = classify(error, connection, now)
    let status = connection.status
    // A person's read that took a hold over and failed puts the hold back:
    // the unattended budget it guards is still spent or still failing.
    if (passHold && rateLimitedUntil !== null) await holdBankFeedLease(supabase, connectionId, rateLimitedUntil).catch((holdError: unknown) => logHoldNotSet(holdError, rateLimitedUntil))
    if (failure.errorClass === 'rate_limited') {
      const cooldownMs = rateLimitCooldownMs((error as RateLimitedError).retryAfterSeconds)
      const until = now + cooldownMs
      await holdBankFeedLease(supabase, connectionId, until).catch((holdError: unknown) => logHoldNotSet(holdError, until))
      await emitSyncFailed(connection, trigger, failure.errorClass, status, error, Math.round(cooldownMs / 1000))
      log.warn('open payments sync: the consent\'s daily read budget is spent', { connectionId, cooldownMs })
      return {
        ok: false, code: 'BANK_RATE_LIMITED', connection_id: connectionId, status,
        next_allowed_at: new Date(until).toISOString(), retry_after_seconds: Math.round(cooldownMs / 1000),
      }
    }
    // The bank's short throttle: a short hold, the row untouched, the next
    // cron window or Synka nu reads again. Not the hour-long budget hold.
    if (failure.errorClass === 'throttled') {
      const cooldownMs = throttleCooldownMs((error as BankThrottledError).retryAfterSeconds)
      const until = now + cooldownMs
      await holdBankFeedLease(supabase, connectionId, until).catch((holdError: unknown) => logHoldNotSet(holdError, until))
      await emitSyncFailed(connection, trigger, failure.errorClass, status, error, Math.round(cooldownMs / 1000))
      log.info('open payments sync: the bank is busy, trying again shortly', { connectionId, cooldownMs })
      return {
        ok: false, code: 'BANK_THROTTLED', connection_id: connectionId, status,
        next_allowed_at: new Date(until).toISOString(), retry_after_seconds: Math.round(cooldownMs / 1000),
      }
    }
    if (failure.status) {
      const persisted = await persistBankSyncFailure(supabase, {
        companyId, connectionId, sessionId: connection.session_id, startedAt,
        status: failure.status,
        message: failure.errorClass === 'consent_refused'
          ? consentRefusedMessage(error instanceof BankFeedError ? error.providerCode : null)
          : lastingRefusal(error)?.message
            ?? (failure.status === 'expired' ? CONSENT_EXPIRED_MESSAGE : SYNC_FAILED_MESSAGE),
      }).catch((persistError: unknown) => {
        // The connection keeps its status and the answer says so (status
        // below); the next sync meets the same failure and records it then.
        log.warn('open payments sync: the failure was not recorded on the connection', { connectionId, status: failure.status, message: errorText(persistError) })
        return false
      })
      if (persisted) status = failure.status
    }
    const logMeta = {
      connectionId,
      trigger,
      accountUid: readingAccountUid,
      code: error instanceof BankFeedError ? error.code : undefined,
      providerCode: error instanceof BankFeedError ? error.providerCode : undefined,
      httpStatus: error instanceof BankFeedError ? error.status : undefined,
      message: error instanceof Error ? error.message : String(error),
    }
    if (failure.errorClass === 'unknown') log.error('open payments sync failed', logMeta)
    else log.warn('open payments sync failed', logMeta)
    // A failed unattended read (a timeout in the bank's night window, a
    // refusal) is not tried again in the next cron window: every attempt
    // counts against the consent's four reads a day (UNATTENDED_FAILURE_HOLD_MS).
    if (trigger === 'cron' && (failure.errorClass === 'bank_unavailable' || failure.errorClass === 'unknown')) {
      await holdBankFeedLease(supabase, connectionId, now + UNATTENDED_FAILURE_HOLD_MS).catch((holdError: unknown) => logHoldNotSet(holdError, now + UNATTENDED_FAILURE_HOLD_MS))
    }
    await emitSyncFailed(connection, trigger, failure.errorClass, status, error)
    return { ok: false, code: failure.code, connection_id: connectionId, status }
  }
}

async function emitSyncFailed(
  connection: FeedConnection,
  trigger: SyncTrigger,
  errorClass: FailureClass,
  status: string,
  error: unknown,
  cooldownSeconds?: number,
): Promise<void> {
  try {
    await eventBus.emit({
      type: 'bank_connection.sync_failed',
      payload: {
        connectionId: connection.id,
        bankName: connection.bank_name,
        provider: 'open_payments',
        trigger: trigger === 'initial' ? 'manual' : trigger,
        errorClass,
        status,
        // Our own code and status only: never a provider body.
        diagnostic: error instanceof BankFeedError
          ? `${error.name} ${error.status ?? 'no-status'} ${error.code}${error.providerCode ? ` ${error.providerCode}` : ''}`.slice(0, 160)
          : error instanceof Error ? error.name : 'unknown',
        ...(error instanceof BankFeedError && error.status !== null ? { httpStatus: error.status } : {}),
        ...(error instanceof BankFeedError && error.providerCode ? { ebCode: error.providerCode } : {}),
        ...(cooldownSeconds !== undefined ? { cooldownSeconds } : {}),
        userId: connection.user_id,
        companyId: connection.company_id,
      },
    })
  } catch {
    // The failure is already stored on the row and in the server log.
  }
}
