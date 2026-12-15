import type { SupabaseClient } from '@supabase/supabase-js'
import { PAYMENT_FEEDS_MAX_WINDOW_DAYS, type PaymentFeedPayout } from '@accounted/connect-contract'
import { lockDateFloorOf } from '@/lib/bookkeeping/accruals/service'
import { connectionFailureHealth, type ConnectionFailure } from '@/lib/connect/instance/failure-health'
import { addDaysIso, todayIsoStockholm } from '@/lib/dates/iso'
import { isSaneDateString } from '@/lib/invariants'
import type { Logger } from '@/lib/logger'
import { ingestTransactions } from '@/lib/transactions/ingest'
import type { IngestOptions, IngestResult, PaymentFeedPayoutPlatform, RawTransaction } from '@/types'
import {
  KUSTOM_SETTLEMENT_IMPORT_FAILED,
  importKustomSettlementReport,
  type KustomSettlementImportContext,
  type KustomSettlementImportOutcome,
} from '../kustom-settlement-import'
import { storeWebshopPayouts, type WebshopPayoutRecord } from '../payout-store'
import { feedCashAccountRefusal, type FeedCashAccount } from './cash-account-choice'
import {
  PAYMENT_FEEDS_ACTION_REQUIRED_CODES,
  PAYMENT_FEEDS_CONNECT_PROTOCOL_ERROR,
  PAYMENT_FEEDS_RATE_LIMITED_CODES,
  PAYMENT_FEEDS_RECONNECT_REQUIRED_CODE,
  PaymentFeedsConnectError,
  fetchPaymentFeedPayouts,
  fetchPaymentFeedTransactions,
  type PaymentFeedsConnectDeps,
} from './connect-client'
import { mapPaymentFeedPayout, mapPaymentFeedTransaction, type PaymentFeedPayoutSkipReason } from './mapping'
import { resolvePaymentFeedSettings } from './settings'
import { connectionAccounts, connectionFeeds, type PaymentFeedAccountRow, type PaymentFeedConnectionServerRow } from './types'

/**
 * Read a connection's payment feeds from Connect and store what they hold.
 *
 * A run holds the connection's lease, so the cron and a person pressing
 * "Hämta nu" never read the same connection at once. It reads, in this
 * order:
 *
 *   1. per balance that has a cash account: its booked rows, which land in
 *      transactions bound to that cash account and its ledger account, like
 *      the rows of a bank feed. A row in another currency than the cash
 *      account is never inserted there;
 *   2. the payouts: each one a feed may store goes to webshop_payouts, where
 *      its bank row is proposed as one verifikat. A Kustom payout that
 *      carries its settlement report is also read onto the Orders page, by
 *      the same import as the upload.
 *
 * Each feed is read in windows of at most PAYMENT_FEEDS_MAX_WINDOW_DAYS days
 * from its first day through today. The first day is the one a person chose
 * (else the day the connection was made), and never a day on or before the
 * company's lock date: nothing dated there can be booked, so it is not read,
 * as the Stripe feed does not read it either. What has been read is kept per feed as
 * the first day it started from and the last day read through; the next run
 * starts OVERLAP_DAYS before that day, because providers report late. A row
 * read again is found by its stored key and skipped, a payout read again is
 * the same row. A window counts as read only once every row of it is stored.
 *
 * Nothing here books anything. Writes use the service role: members only
 * read these tables.
 */

/**
 * The row as the server reads it: every column, the handle included. A
 * constant of this file so the schema guard checks each name.
 */
const SERVER_COLUMNS =
  'id, company_id, provider, provider_name, route, merchant_ref, merchant_name, feeds, accounts, status, health, health_code, next_run_at, lease_until, last_success_at, last_error_code, last_error_at, failures_in_row, settings, cursors, created_by, created_at, ended_by, ended_at, updated_at, connection_handle'

const LEASE_MS = 5 * 60 * 1000
/** The trailing days every run reads again. */
export const PAYMENT_FEED_OVERLAP_DAYS = 3
/** How long a connection that is read through today waits for its next run. */
const REGULAR_INTERVAL_MS = 6 * 60 * 60 * 1000
/** How long a connection with days left to read waits: the cron's next tick. */
const CATCH_UP_DELAY_MS = 10 * 60 * 1000
const BACKOFF_BASE_MS = 15 * 60 * 1000
const BACKOFF_MAX_MS = 6 * 60 * 60 * 1000
const ACTION_REQUIRED_RETRY_MS = 6 * 60 * 60 * 1000
/** Failures in a row after which a transient problem needs a person. */
const FAILURES_UNTIL_ACTION = 6
/** Reads through Connect one run makes at most; the next run takes the rest. */
const MAX_CALLS = 40
/** How long a read settlement report is remembered, so the overlap does not import it again. */
const REPORT_MEMORY_DAYS = 45

/** The one provider whose settlement report this ledger reads onto the Orders page. */
const SETTLEMENT_REPORT_PLATFORM: PaymentFeedPayoutPlatform = 'kustom'

/** A failure of this ledger's own writes: nothing is known to be complete, and the next run reads the window again. */
export const PAYMENT_FEED_STORE_FAILED = 'PAYMENT_FEED_STORE_FAILED'
/** No member of the company is left to own the rows the feed stores. */
export const PAYMENT_FEED_NO_OWNER = 'PAYMENT_FEED_NO_OWNER'

/**
 * Refusals that concern one balance or one feed, never the connection: the
 * run notes the first and goes on with what else there is to read.
 */
const UNIT_REFUSAL_CODES = new Set([
  'CONNECTOR_PAYMENT_FEEDS_ACCOUNT_UNKNOWN',
  'CONNECTOR_PAYMENT_FEEDS_FEED_UNSUPPORTED',
  'CONNECTOR_PAYMENT_FEEDS_WINDOW_INVALID',
])

/** How far one feed has been read: the first day it started from, and the last day read through. */
export interface PaymentFeedCursor {
  from: string
  through: string
}

/** payment_feed_connections.cursors: machine state, written by the run that holds the lease. */
export interface PaymentFeedCursors {
  transactions: Array<PaymentFeedCursor & { ref: string }>
  payouts: PaymentFeedCursor | null
  /** The settlement reports read lately, by payout reference. */
  reports: Array<{ reference: string; sha256: string; payout_date: string }>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function cursorOf(value: unknown): PaymentFeedCursor | null {
  if (!isRecord(value)) return null
  const { from, through } = value
  if (typeof from !== 'string' || typeof through !== 'string' || !isSaneDateString(from) || !isSaneDateString(through)) return null
  return { from, through }
}

/** The stored cursors; anything that does not read as a cursor is as if nothing was read. */
export function resolvePaymentFeedCursors(stored: unknown): PaymentFeedCursors {
  const source = isRecord(stored) ? stored : {}
  const transactions: PaymentFeedCursors['transactions'] = []
  for (const entry of Array.isArray(source.transactions) ? source.transactions : []) {
    const cursor = cursorOf(entry)
    if (cursor && isRecord(entry) && typeof entry.ref === 'string') transactions.push({ ref: entry.ref, ...cursor })
  }
  const reports: PaymentFeedCursors['reports'] = []
  for (const entry of Array.isArray(source.reports) ? source.reports : []) {
    if (
      isRecord(entry) &&
      typeof entry.reference === 'string' &&
      typeof entry.sha256 === 'string' &&
      typeof entry.payout_date === 'string' &&
      isSaneDateString(entry.payout_date)
    ) {
      reports.push({ reference: entry.reference, sha256: entry.sha256, payout_date: entry.payout_date })
    }
  }
  return { transactions, payouts: cursorOf(source.payouts), reports }
}

/**
 * The first day a run reads of a feed. Nothing read yet, or a first day
 * moved earlier than where the reading began: the first day itself.
 * Otherwise PAYMENT_FEED_OVERLAP_DAYS before the day after the last day
 * read, never before the first day.
 */
export function feedStartDay(firstDay: string, cursor: PaymentFeedCursor | null): string {
  if (!cursor || firstDay < cursor.from) return firstDay
  const overlapStart = addDaysIso(cursor.through, 1 - PAYMENT_FEED_OVERLAP_DAYS)
  return overlapStart > firstDay ? overlapStart : firstDay
}

/** The windows from `start` through `today`, oldest first, each at most the contract's longest window. */
export function feedWindows(start: string, today: string): Array<{ dateFrom: string; dateTo: string }> {
  const windows: Array<{ dateFrom: string; dateTo: string }> = []
  for (let dateFrom = start; dateFrom <= today; ) {
    const last = addDaysIso(dateFrom, PAYMENT_FEEDS_MAX_WINDOW_DAYS - 1)
    const dateTo = last < today ? last : today
    windows.push({ dateFrom, dateTo })
    dateFrom = addDaysIso(dateTo, 1)
  }
  return windows
}

export type PaymentFeedSyncStatus = 'synced' | 'locked' | 'inactive' | 'failed'

export interface PaymentFeedSyncResult {
  connectionId: string
  status: PaymentFeedSyncStatus
  transactions: {
    /** Balances read in this run. */
    accounts: number
    /** Balances left alone: no cash account chosen. */
    unmapped: number
    /** Balances whose cash account is gone, another company's, or one the settings would refuse today. */
    unreadable: number
    imported: number
    duplicates: number
    /** Rows in another currency than their balance's cash account: never inserted. */
    otherCurrency: number
    /** Rows the provider has not booked yet: read again once booked. */
    skippedPending: number
    /** Rows ingest could not store; their window is read again. */
    errors: number
  }
  payouts: {
    stored: number
    /** Payouts not stored, by reason. */
    skipped: Partial<Record<PaymentFeedPayoutSkipReason, number>>
    /** The issue codes Connect put on stored payouts, for a person to check. */
    issues: string[]
    reports: {
      imported: number
      /** Reports the reader refused; their payouts are stored all the same. */
      refused: Array<{ reference: string; code: string }>
    }
  }
  errorCode?: string
  retryable?: boolean
  /** The time budget or the call budget stopped the run; the next run takes the rest. */
  stoppedEarly?: boolean
}

/** Archives the raw pages of one answer; answers with each page's document id, null where a page was not archived. */
export type ArchivePaymentFeedPages = (input: {
  admin: SupabaseClient
  companyId: string
  userId: string
  connectionId: string
  provider: string
  accountRef: string
  pages: readonly string[]
  now: Date
  log: Logger
}) => Promise<Array<string | null>>

export interface PaymentFeedSyncOptions {
  now?: Date
  log: Logger
  maxCalls?: number
  connect?: PaymentFeedsConnectDeps
  /** Absolute deadline (epoch ms) from the caller's time budget, checked before each read through Connect. */
  deadlineMs?: number
  /** Test seams; the defaults are the real writers. */
  ingest?: (supabase: SupabaseClient, companyId: string, userId: string, rows: RawTransaction[], options?: IngestOptions) => Promise<IngestResult>
  storePayouts?: (service: SupabaseClient, companyId: string, userId: string | null, records: readonly WebshopPayoutRecord[]) => Promise<void>
  importReport?: (context: KustomSettlementImportContext, content: string) => Promise<KustomSettlementImportOutcome>
  archive?: ArchivePaymentFeedPages
}

/** A problem that ends the run or is noted on it, in the shape the failure policy reads. */
type RunFailure = ConnectionFailure & { status?: number | null }

class StoreFailure extends Error {
  readonly name = 'PaymentFeedStoreFailure'
}

interface Lease {
  until: string
  renewedAt: number
}

async function claimLease(
  admin: SupabaseClient,
  connectionId: string,
  now: Date,
): Promise<{ connection: PaymentFeedConnectionServerRow; lease: Lease } | null> {
  const until = new Date(now.getTime() + LEASE_MS).toISOString()
  const { data, error } = await admin
    .from('payment_feed_connections')
    .update({ lease_until: until })
    .eq('id', connectionId)
    .eq('status', 'active')
    .lt('lease_until', now.toISOString())
    .select(SERVER_COLUMNS)
  if (error) throw new Error(`payment feed lease claim failed: ${error.message}`)
  const connection = ((data ?? [])[0] as unknown as PaymentFeedConnectionServerRow | undefined) ?? null
  return connection ? { connection, lease: { until, renewedAt: now.getTime() } } : null
}

/**
 * The member the rows a feed stores belong to: whoever connected it while
 * still a member of the company, else the company's first owner.
 */
async function rowOwner(admin: SupabaseClient, connection: Pick<PaymentFeedConnectionServerRow, 'company_id' | 'created_by'>): Promise<string | null> {
  if (connection.created_by) {
    const { data: stillMember, error } = await admin
      .from('company_members')
      .select('user_id')
      .eq('company_id', connection.company_id)
      .eq('user_id', connection.created_by)
      .maybeSingle()
    // A failed read is not "left the company".
    if (error) throw new StoreFailure(`company member read failed: ${error.message}`)
    if (stillMember) return connection.created_by
  }
  const { data: firstOwner, error } = await admin
    .from('company_members')
    .select('user_id')
    .eq('company_id', connection.company_id)
    .eq('role', 'owner')
    .order('created_at', { ascending: true })
    .limit(1)
    .maybeSingle()
  if (error) throw new StoreFailure(`company owner read failed: ${error.message}`)
  return (firstOwner as { user_id: string } | null)?.user_id ?? null
}

/**
 * The first day the company's lock date leaves open (lockDateFloorOf), or
 * null without a lock date. No feed is read before it.
 */
async function firstBookableDay(admin: SupabaseClient, companyId: string): Promise<string | null> {
  const { data, error } = await admin
    .from('company_settings')
    .select('bookkeeping_locked_through')
    .eq('company_id', companyId)
    .maybeSingle()
  // A failed read is not "no lock date".
  if (error) throw new StoreFailure(`company lock date read failed: ${error.message}`)
  const lockedThrough = (data as { bookkeeping_locked_through?: string | null } | null)?.bookkeeping_locked_through
  return typeof lockedThrough === 'string' && isSaneDateString(lockedThrough) ? lockDateFloorOf(lockedThrough) : null
}

interface CashAccountBinding {
  id: string
  currency: string
  ledger_account: string
}

/**
 * The cash account a balance's rows land on, or null when it cannot take
 * them: gone, another company's, or one the settings would refuse today
 * (cash-account-choice.ts), such as an account a bank connection has come to
 * feed since it was chosen.
 */
async function readCashAccount(
  admin: SupabaseClient,
  companyId: string,
  cashAccountId: string,
  account: PaymentFeedAccountRow,
): Promise<CashAccountBinding | null> {
  const { data, error } = await admin
    .from('cash_accounts')
    .select('id, currency, ledger_account, bank_connection_id, kind, payment_provider')
    .eq('id', cashAccountId)
    .eq('company_id', companyId)
    .maybeSingle()
  if (error) throw new StoreFailure(`cash account read failed: ${error.message}`)
  const row = data as (FeedCashAccount & { ledger_account: string }) | null
  if (!row || feedCashAccountRefusal(row, account.currency) !== null) return null
  return { id: row.id, currency: row.currency.toUpperCase(), ledger_account: row.ledger_account }
}

function isCsv(contentType: string): boolean {
  return contentType.split(';')[0].trim().toLowerCase() === 'text/csv'
}

export async function syncPaymentFeedConnection(
  admin: SupabaseClient,
  connectionId: string,
  options: PaymentFeedSyncOptions,
): Promise<PaymentFeedSyncResult> {
  const now = options.now ?? new Date()
  // The time the run is at: a fixed `now` (tests) holds still, otherwise the wall clock.
  const clock = () => (options.now ? options.now.getTime() : Date.now())
  const log = options.log
  const result: PaymentFeedSyncResult = {
    connectionId,
    status: 'synced',
    transactions: { accounts: 0, unmapped: 0, unreadable: 0, imported: 0, duplicates: 0, otherCurrency: 0, skippedPending: 0, errors: 0 },
    payouts: { stored: 0, skipped: {}, issues: [], reports: { imported: 0, refused: [] } },
  }

  const claimed = await claimLease(admin, connectionId, now)
  if (!claimed) {
    const { data } = await admin.from('payment_feed_connections').select('status').eq('id', connectionId).maybeSingle()
    return { ...result, status: (data as { status: string } | null)?.status === 'active' ? 'locked' : 'inactive' }
  }
  const { connection, lease } = claimed
  const companyId = connection.company_id
  const accounts = connectionAccounts(connection.accounts)
  const feeds = connectionFeeds(connection.feeds)
  const settings = resolvePaymentFeedSettings(connection.settings, accounts)
  const cursors = resolvePaymentFeedCursors(connection.cursors)
  const today = todayIsoStockholm(now)
  const connectedDay = todayIsoStockholm(new Date(connection.created_at))
  const ingest = options.ingest ?? ingestTransactions
  const storePayouts = options.storePayouts ?? storeWebshopPayouts
  const importReport = options.importReport ?? importKustomSettlementReport
  const maxCalls = options.maxCalls ?? MAX_CALLS
  let calls = 0

  // Every write of the run below applies only while this run still holds the
  // lease: each one names the lease_until this run wrote.

  /** Before each read through Connect: once half the lease has passed, hold it for another full one. */
  const holdLease = async () => {
    const at = clock()
    if (at - lease.renewedAt < LEASE_MS / 2) return
    const until = new Date(at + LEASE_MS).toISOString()
    const { data, error } = await admin
      .from('payment_feed_connections')
      .update({ lease_until: until })
      .eq('id', connectionId)
      .eq('lease_until', lease.until)
      .select('id')
    if (error) throw new StoreFailure(`payment feed lease renewal failed: ${error.message}`)
    if (!data || data.length === 0) throw new StoreFailure('another run holds the connection')
    lease.until = until
    lease.renewedAt = at
  }

  /** Keeps what has been read, so a run that stops later loses at most the window it was in. */
  const saveProgress = async () => {
    const { data, error } = await admin
      .from('payment_feed_connections')
      .update({ cursors })
      .eq('id', connectionId)
      .eq('lease_until', lease.until)
      .select('id')
    if (error) throw new StoreFailure(`payment feed progress write failed: ${error.message}`)
    if (!data || data.length === 0) throw new StoreFailure('another run holds the connection')
  }

  /** False once the run has no budget left for another read through Connect. */
  const mayRead = (): boolean => {
    if (calls >= maxCalls || (options.deadlineMs !== undefined && Date.now() >= options.deadlineMs)) {
      result.stoppedEarly = true
      return false
    }
    return true
  }

  const run: { failure: RunFailure | null } = { failure: null }
  /** A refusal of one balance or one feed: noted, and the run goes on. Anything else ends the run. */
  const noteOrThrow = (err: unknown): void => {
    if (err instanceof PaymentFeedsConnectError && UNIT_REFUSAL_CODES.has(err.code)) {
      run.failure ??= err
      return
    }
    throw err
  }

  try {
    const handle = connection.connection_handle
    if (!handle) {
      throw new PaymentFeedsConnectError('The connection has no handle', { code: 'CONNECTOR_CONNECTION_NOT_OWNED', retryable: false })
    }
    const userId = await rowOwner(admin, connection)
    if (!userId) throw new PaymentFeedsConnectError('No member owns the rows', { code: PAYMENT_FEED_NO_OWNER, retryable: false })
    const bookableFrom = await firstBookableDay(admin, companyId)
    /** A feed's first day: the chosen one, held to the first day the lock date leaves open. */
    const heldToLock = (day: string): string => (bookableFrom !== null && bookableFrom > day ? bookableFrom : day)

    if (feeds.includes('transactions')) {
      const archive = options.archive ?? (await import('./archive')).archivePaymentFeedPages
      for (const account of accounts) {
        const setting = settings.accounts.find((entry) => entry.ref === account.ref)
        if (!setting?.cash_account_id) {
          result.transactions.unmapped += 1
          continue
        }
        const cash = await readCashAccount(admin, companyId, setting.cash_account_id, account)
        if (!cash) {
          result.transactions.unreadable += 1
          continue
        }
        result.transactions.accounts += 1
        const firstDay = heldToLock(setting.sync_from ?? connectedDay)
        const stored = cursors.transactions.find((entry) => entry.ref === account.ref) ?? null
        try {
          for (const window of feedWindows(feedStartDay(firstDay, stored), today)) {
            let pageCursor: string | null = null
            let complete = false
            while (mayRead()) {
              await holdLease()
              calls += 1
              const answer = await fetchPaymentFeedTransactions(
                companyId,
                handle,
                { accountRef: account.ref, dateFrom: window.dateFrom, dateTo: window.dateTo, ...(pageCursor ? { cursor: pageCursor } : {}) },
                options.connect,
              )
              const archivedPageIds = await archive({
                admin,
                companyId,
                userId,
                connectionId,
                provider: connection.provider,
                accountRef: account.ref,
                pages: answer.rawPages,
                now,
                log,
              })
              const rows = answer.transactions.map((tx) =>
                mapPaymentFeedTransaction(tx, {
                  provider: connection.provider,
                  merchantRef: connection.merchant_ref,
                  accountRef: account.ref,
                  archivedPageIds,
                }),
              )
              // A cash account has one currency: a row in another is never inserted there.
              const inCurrency = rows.filter((row) => row.currency === cash.currency)
              result.transactions.otherCurrency += rows.length - inCurrency.length
              result.transactions.skippedPending += answer.skippedPending
              if (inCurrency.length > 0) {
                const ingested = await ingest(admin, companyId, userId, inCurrency, {
                  settlementAccount: cash.ledger_account,
                  settlementCashAccountId: cash.id,
                  skipAutoCategorization: true,
                  stableExternalIds: true,
                })
                result.transactions.imported += ingested.imported
                result.transactions.duplicates += ingested.duplicates
                result.transactions.errors += ingested.errors
                // A row that was not stored keeps its window unread: the next run reads it again.
                if (ingested.errors > 0) throw new StoreFailure(`${ingested.errors} payment feed rows were not stored`)
              }
              if (!answer.more) {
                complete = true
                break
              }
              if (!answer.nextCursor) {
                throw new PaymentFeedsConnectError('Connect said more rows wait but named no cursor', {
                  code: PAYMENT_FEEDS_CONNECT_PROTOCOL_ERROR,
                  retryable: false,
                })
              }
              pageCursor = answer.nextCursor
            }
            if (!complete) break
            const read = { ref: account.ref, from: firstDay, through: window.dateTo }
            cursors.transactions = [...cursors.transactions.filter((entry) => entry.ref !== account.ref), read]
            await saveProgress()
          }
        } catch (err) {
          noteOrThrow(err)
        }
        if (result.stoppedEarly) break
      }
    }

    if (feeds.includes('payouts') && !result.stoppedEarly) {
      const firstDay = heldToLock(settings.payouts_from ?? connectedDay)
      const context = { provider: connection.provider, merchantRef: connection.merchant_ref }
      const issues = new Set<string>()
      const readReport = async (payout: PaymentFeedPayout): Promise<void> => {
        const report = payout.report
        if (connection.provider !== SETTLEMENT_REPORT_PLATFORM || !report || !isCsv(report.contentType)) return
        if (cursors.reports.some((entry) => entry.reference === payout.reference && entry.sha256 === report.sha256)) return
        const outcome = await importReport(
          { supabase: admin, service: () => admin, companyId, userId, log, expectedMerchantId: connection.merchant_ref },
          report.body,
        )
        if (!outcome.ok && outcome.code === KUSTOM_SETTLEMENT_IMPORT_FAILED) {
          throw new StoreFailure('a settlement report could not be written to the Orders page')
        }
        if (outcome.ok) result.payouts.reports.imported += 1
        else result.payouts.reports.refused.push({ reference: payout.reference, code: outcome.code })
        cursors.reports = [
          ...cursors.reports.filter((entry) => entry.reference !== payout.reference),
          { reference: payout.reference, sha256: report.sha256, payout_date: payout.payoutDate },
        ]
      }
      try {
        for (const window of feedWindows(feedStartDay(firstDay, cursors.payouts), today)) {
          let pageCursor: string | null = null
          let complete = false
          while (mayRead()) {
            await holdLease()
            calls += 1
            const answer = await fetchPaymentFeedPayouts(
              companyId,
              handle,
              { dateFrom: window.dateFrom, dateTo: window.dateTo, ...(pageCursor ? { cursor: pageCursor } : {}) },
              options.connect,
            )
            for (const payout of answer.payouts) {
              const mapped = mapPaymentFeedPayout(payout, context)
              if (!mapped.ok) {
                result.payouts.skipped[mapped.reason] = (result.payouts.skipped[mapped.reason] ?? 0) + 1
                continue
              }
              try {
                await storePayouts(admin, companyId, userId, [mapped.record])
              } catch (err) {
                throw new StoreFailure(err instanceof Error ? err.message : 'a payout was not stored')
              }
              result.payouts.stored += 1
              for (const issue of payout.issues) issues.add(issue.code)
              // After the payout itself: the report is the provider's own
              // statement, read exactly as an uploaded one.
              await readReport(payout)
            }
            if (!answer.more) {
              complete = true
              break
            }
            if (!answer.nextCursor) {
              throw new PaymentFeedsConnectError('Connect said more payouts wait but named no cursor', {
                code: PAYMENT_FEEDS_CONNECT_PROTOCOL_ERROR,
                retryable: false,
              })
            }
            pageCursor = answer.nextCursor
          }
          if (!complete) break
          cursors.payouts = { from: firstDay, through: window.dateTo }
          const keepFrom = addDaysIso(today, -REPORT_MEMORY_DAYS)
          cursors.reports = cursors.reports.filter((entry) => entry.payout_date >= keepFrom)
          await saveProgress()
        }
      } catch (err) {
        noteOrThrow(err)
      } finally {
        result.payouts.issues = [...issues].sort()
      }
    }
  } catch (err) {
    if (err instanceof PaymentFeedsConnectError) {
      run.failure = err
    } else {
      // This ledger's own write or read failed. The message can name a
      // database object, never a row's content.
      log.error('payment feed run failed on a write', err instanceof Error ? err : new Error(String(err)), { connectionId, companyId })
      run.failure = { code: PAYMENT_FEED_STORE_FAILED, retryable: true, retryAfterSec: null }
    }
  }

  const failure = run.failure
  const failed = failure
    ? connectionFailureHealth(connection.failures_in_row, failure, now, {
        backoffBaseMs: BACKOFF_BASE_MS,
        backoffMaxMs: BACKOFF_MAX_MS,
        actionRequiredRetryMs: ACTION_REQUIRED_RETRY_MS,
        failuresUntilAction: FAILURES_UNTIL_ACTION,
        actionRequiredCodes: PAYMENT_FEEDS_ACTION_REQUIRED_CODES,
        rateLimitedCodes: PAYMENT_FEEDS_RATE_LIMITED_CODES,
      })
    : null
  const reconnect = failure?.code === PAYMENT_FEEDS_RECONNECT_REQUIRED_CODE
  if (failure) {
    result.status = 'failed'
    result.errorCode = failure.code
    result.retryable = failure.retryable
    log.warn('payment feed sync failed', { connectionId, code: failure.code, status: failure.status ?? null, retryable: failure.retryable })
    // From here the connection waits for a person: said once, on the turn,
    // not on every retry after it.
    if (failed?.health === 'action_required' && connection.health !== 'action_required') {
      log.error('payment feed connection needs action; it is no longer read', {
        connectionId,
        companyId,
        code: failure.code,
        failuresInRow: failed.failures_in_row,
      })
    }
  }

  const { data: released, error: releaseError } = await admin
    .from('payment_feed_connections')
    .update({
      lease_until: new Date(0).toISOString(),
      cursors,
      // The provider refuses the stored credentials: nothing is read until a
      // person connects again. Otherwise the row stays what the claim found it.
      status: reconnect ? 'reconnect_required' : 'active',
      health: failed ? failed.health : 'ok',
      health_code: failed ? failed.health_code : null,
      failures_in_row: failed ? failed.failures_in_row : 0,
      last_error_code: failed ? failed.last_error_code : connection.last_error_code,
      last_error_at: failed ? failed.last_error_at : connection.last_error_at,
      last_success_at: failed ? connection.last_success_at : now.toISOString(),
      next_run_at: failed
        ? failed.next_run_at
        : new Date(now.getTime() + (result.stoppedEarly ? CATCH_UP_DELAY_MS : REGULAR_INTERVAL_MS)).toISOString(),
    })
    .eq('id', connectionId)
    .eq('lease_until', lease.until)
    .select('id')
  if (releaseError) log.error('payment feed connection release failed', releaseError, { connectionId })
  else if (!released || released.length === 0) log.warn('payment feed connection was taken by another run before this one released it', { connectionId })

  log.info('payment feed sync done', {
    connectionId,
    status: result.status,
    calls,
    imported: result.transactions.imported,
    duplicates: result.transactions.duplicates,
    otherCurrency: result.transactions.otherCurrency,
    payoutsStored: result.payouts.stored,
    stoppedEarly: result.stoppedEarly === true,
  })
  return result
}
