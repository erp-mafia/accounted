import type { SupabaseClient } from '@supabase/supabase-js'
import { PAYMENT_FEEDS_MAX_WINDOW_DAYS, type PaymentFeedKind, type PaymentFeedPayout } from '@accounted/connect-contract'
import { lockDateFloorOf } from '@/lib/bookkeeping/accruals/service'
import { connectionFailureHealth, type ConnectionFailure } from '@/lib/connect/instance/failure-health'
import { addDaysIso, todayIsoStockholm } from '@/lib/dates/iso'
import { isSaneDateString } from '@/lib/invariants'
import type { Logger } from '@/lib/logger'
import { readRejectedSupplierInvoices } from '@/lib/reconciliation/rejected-pairs'
import { fetchStoredExternalIds, ingestTransactions } from '@/lib/transactions/ingest'
import type { IngestOptions, IngestResult, PaymentFeedPayoutPlatform, RawTransaction } from '@/types'
import type { KustomSettlementRefusal } from '../kustom-settlement'
import {
  KUSTOM_SETTLEMENT_IMPORT_FAILED,
  companyHasShopFeedOrders,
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
import { markBookedRows, resolveBookedCursor, type BookedCursor } from './booked-marks'
import { invoicesSettledByRows, pushHandoffs } from './handoffs'
import { mapPaymentFeedPayout, mapPaymentFeedTransaction, paymentFeedTransactionExternalId, type PaymentFeedPayoutSkipReason } from './mapping'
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
 *      the same import as the upload, whether or not the payout itself is
 *      one the feed stores.
 *
 * Each feed is read in windows of at most PAYMENT_FEEDS_MAX_WINDOW_DAYS days
 * from its first day through today. The first day is the one a person chose
 * (else the day the connection was made), and never a day on or before the
 * company's lock date: nothing dated there can be booked, so it is not read,
 * as the Stripe feed does not read it either. What has been read is kept per feed as
 * the first day it started from and the last day read through; the next run
 * starts some days before that day, because providers report late (three for
 * a balance, fourteen for payouts). A row
 * read again is found by its stored key and skipped, a payout read again is
 * the same row. A window counts as read only once every row of it is stored.
 *
 * A run makes at most MAX_CALLS reads through Connect. A window it cannot
 * finish within that is kept as it stands, with the cursor Connect named for
 * its next page, and the next run goes on from there instead of from page
 * one. A run that stopped on its budget is followed by one that reads the
 * other balances and the payouts first, so one long reading never keeps the
 * rest waiting. A window that is still unfinished after
 * MAX_RESUMED_RUNS runs have gone on with it shows on the connection as
 * degraded: a service that keeps answering "more" is seen, not waited on.
 *
 * A provider can hold a row unbooked for longer than the overlap and then
 * book it under its own day; Connect leaves such rows out and says how many.
 * When a window of a balance says so, its first day is remembered, and the
 * next runs read that balance from that day again, in a read of its own
 * before the usual one, until that read comes back with nothing waiting or
 * PENDING_MEMORY_DAYS have passed (then it is dropped, with a warning).
 *
 * A settlement report the reader refuses is not an error of the run: its
 * payout is stored all the same. But it is not counted as read either. It
 * is remembered as refused, the connection shows degraded for as long, and
 * once every REPORT_RETRY_MS the payouts are read again from that payout's
 * day so the report is tried anew, until it reads or REPORT_MEMORY_DAYS have
 * passed since its payout.
 *
 * One refusal is not waited on: a report without VAT per sale is the same
 * file on every later day. It is remembered like a read report, marked, and
 * never tried again unless the provider issues another file for the payout.
 * While the newest report remembered is such a one, a company that holds no
 * order from a shop feed sees it on the connection as degraded, with what to
 * switch on at the provider; a company that holds such orders sees nothing,
 * and the count is in the run's closing log line.
 *
 * A provider that takes supplier invoices (`accepts`) is first told what is
 * owed on the hand-overs (handoffs.ts), and a row it says pays one of them is
 * given that invoice as its suggestion. One that takes booked marks is told,
 * after the reading, which of its rows have been booked (booked-marks.ts).
 *
 * Nothing here books anything. Writes use the service role: members only
 * read these tables.
 */

/**
 * The row as the server reads it: every column, the handle included. A
 * constant of this file so the schema guard checks each name.
 */
const SERVER_COLUMNS =
  'id, company_id, provider, provider_name, route, merchant_ref, merchant_name, feeds, accepts, accounts, status, health, health_code, next_run_at, lease_until, last_success_at, last_error_code, last_error_at, failures_in_row, settings, cursors, created_by, created_at, ended_by, ended_at, updated_at, connection_handle'

const LEASE_MS = 5 * 60 * 1000
/** The trailing days of a balance every run reads again. */
export const PAYMENT_FEED_OVERLAP_DAYS = 3
/**
 * The trailing days of payouts every run reads again. A payout is dated the
 * day the money was sent but can be listed days later (a settlement file the
 * provider imports after a weekend or a holiday), and nothing says that one
 * is still to come, so payouts are read again further back than a balance.
 */
export const PAYMENT_FEED_PAYOUT_OVERLAP_DAYS = 14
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
/**
 * Runs that may go on with one unfinished window before the connection says
 * so. Twelve runs of MAX_CALLS pages are 480 pages of one window, two hours
 * of the cron's ticks: more than a window of 31 days holds at any provider
 * this reads, so past it the service is more likely repeating itself.
 */
export const MAX_RESUMED_RUNS = 12
/** How long a read settlement report is remembered, so the overlap does not import it again. */
const REPORT_MEMORY_DAYS = 45
/** How long a refused settlement report waits before it is tried again: once a day, so a reader that has learnt to read it brings it in without every run trying. */
export const REPORT_RETRY_MS = 24 * 60 * 60 * 1000
/** How long a balance is read again from a day whose rows the provider had not booked, before the wait is given up. */
export const PENDING_MEMORY_DAYS = 45

/** The one provider whose settlement report this ledger reads onto the Orders page. */
const SETTLEMENT_REPORT_PLATFORM: PaymentFeedPayoutPlatform = 'kustom'

/** A failure of this ledger's own writes: nothing is known to be complete, and the next run reads the window again. */
export const PAYMENT_FEED_STORE_FAILED = 'PAYMENT_FEED_STORE_FAILED'
/** No member of the company is left to own the rows the feed stores. */
export const PAYMENT_FEED_NO_OWNER = 'PAYMENT_FEED_NO_OWNER'
/**
 * A balance has a cash account chosen that can no longer take its rows (gone,
 * or one the settings would refuse today). That balance is not read until a
 * person picks another; everything else is.
 */
export const PAYMENT_FEED_CASH_ACCOUNT_UNUSABLE = 'PAYMENT_FEED_CASH_ACCOUNT_UNUSABLE'
/** The reader refused a settlement report. Its payout is stored; the report is tried again once a day. */
export const PAYMENT_FEED_REPORT_REFUSED = 'PAYMENT_FEED_REPORT_REFUSED'
/**
 * The newest settlement report has no VAT per sale, and the company holds no
 * order from a shop feed: its sales reach the Orders page from nowhere until
 * a person switches the VAT on in the provider's report settings.
 */
export const PAYMENT_FEED_REPORT_NO_CONSUMER_VAT = 'PAYMENT_FEED_REPORT_NO_CONSUMER_VAT'
/** The reader's refusal of a report without VAT per sale: how the provider lays the report out, nothing a later read of the same file changes. */
const REPORT_WITHOUT_CONSUMER_VAT: KustomSettlementRefusal = 'KUSTOM_SETTLEMENT_NO_CONSUMER_VAT'
/** A window is still unfinished after MAX_RESUMED_RUNS runs went on with it. The reading goes on; the connection shows it. */
export const PAYMENT_FEED_WINDOW_UNFINISHED = 'PAYMENT_FEED_WINDOW_UNFINISHED'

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

/** One thing a run reads: a balance's rows, or the payouts. */
export interface PaymentFeedUnit {
  feed: PaymentFeedKind
  /** The balance; null for the payouts. */
  ref: string | null
}

/**
 * A window a run began and could not finish within its budget: where it
 * stands, so the next run goes on with it instead of reading it from page
 * one.
 */
export interface PaymentFeedOpenWindow extends PaymentFeedUnit {
  /** The feed's first day when the window was begun. */
  from: string
  dateFrom: string
  dateTo: string
  /** Connect's nextCursor after the last page that was stored. */
  cursor: string
  /** Runs that went on with the window and still did not finish it. */
  resumed: number
  /** Rows the provider had not booked, on the pages read so far. */
  pending: number
}

/** payment_feed_connections.cursors: machine state, written by the run that holds the lease. */
export interface PaymentFeedCursors {
  transactions: Array<PaymentFeedCursor & { ref: string }>
  payouts: PaymentFeedCursor | null
  /** The settlement reports read lately, by payout reference. */
  reports: PaymentFeedReadReport[]
  /** The unfinished windows, at most one per balance and one for the payouts. */
  open: PaymentFeedOpenWindow[]
  /** Where the last run stopped on its budget; null after a run that read all it set out to. The next run reads the others first. */
  stopped_in: PaymentFeedUnit | null
  /** Per balance, the first day of the earliest window that held rows the provider had not booked yet. */
  pending: Array<{ ref: string; day: string }>
  /** The settlement reports the reader refused, each with the refusal and when it is tried again. */
  refused_reports: PaymentFeedRefusedReport[]
  /** How far the provider has been told which rows are booked; null before the first time. */
  booked: BookedCursor | null
}

/** A settlement report that is not read again while the provider issues the same file for its payout. */
export interface PaymentFeedReadReport {
  reference: string
  sha256: string
  payout_date: string
  /** Set when the report had no VAT per sale: none of its sales reached the Orders page. */
  no_consumer_vat?: true
}

/** A settlement report the reader refused: not read, and tried again from `retry_at`. */
export interface PaymentFeedRefusedReport {
  reference: string
  sha256: string
  payout_date: string
  /** The reader's refusal. */
  code: string
  /** The moment (ISO) from which a run tries it again. */
  retry_at: string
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

function unitOf(value: unknown): PaymentFeedUnit | null {
  if (!isRecord(value)) return null
  const { feed, ref } = value
  if (feed === 'transactions' && typeof ref === 'string') return { feed, ref }
  if (feed === 'payouts' && (ref === null || ref === undefined)) return { feed, ref: null }
  return null
}

function openWindowOf(value: unknown): PaymentFeedOpenWindow | null {
  const unit = unitOf(value)
  if (!unit || !isRecord(value)) return null
  const { from, dateFrom, dateTo, cursor, resumed, pending } = value
  if (typeof from !== 'string' || typeof dateFrom !== 'string' || typeof dateTo !== 'string') return null
  if (!isSaneDateString(from) || !isSaneDateString(dateFrom) || !isSaneDateString(dateTo)) return null
  if (typeof cursor !== 'string' || cursor === '') return null
  return { ...unit, from, dateFrom, dateTo, cursor, resumed: countOf(resumed), pending: countOf(pending) }
}

/** A stored count: a whole number from zero up, else zero. */
function countOf(value: unknown): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : 0
}

const sameUnit = (a: PaymentFeedUnit, b: PaymentFeedUnit): boolean => a.feed === b.feed && a.ref === b.ref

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
      const read: PaymentFeedReadReport = { reference: entry.reference, sha256: entry.sha256, payout_date: entry.payout_date }
      if (entry.no_consumer_vat === true) read.no_consumer_vat = true
      reports.push(read)
    }
  }
  const open: PaymentFeedOpenWindow[] = []
  for (const entry of Array.isArray(source.open) ? source.open : []) {
    const window = openWindowOf(entry)
    // One per unit: a second entry for the same balance is not a state the run writes.
    if (window && !open.some((kept) => sameUnit(kept, window))) open.push(window)
  }
  const pending: PaymentFeedCursors['pending'] = []
  for (const entry of Array.isArray(source.pending) ? source.pending : []) {
    if (!isRecord(entry)) continue
    const { ref, day } = entry
    if (typeof ref !== 'string' || typeof day !== 'string' || !isSaneDateString(day)) continue
    if (!pending.some((kept) => kept.ref === ref)) pending.push({ ref, day })
  }
  const refused: PaymentFeedRefusedReport[] = []
  for (const entry of Array.isArray(source.refused_reports) ? source.refused_reports : []) {
    if (!isRecord(entry)) continue
    const { reference, sha256, payout_date: payoutDate, code, retry_at: retryAt } = entry
    if (typeof reference !== 'string' || typeof sha256 !== 'string' || typeof code !== 'string') continue
    if (typeof payoutDate !== 'string' || !isSaneDateString(payoutDate)) continue
    if (typeof retryAt !== 'string' || !Number.isFinite(Date.parse(retryAt))) continue
    if (!refused.some((kept) => kept.reference === reference)) refused.push({ reference, sha256, payout_date: payoutDate, code, retry_at: retryAt })
  }
  return {
    transactions,
    payouts: cursorOf(source.payouts),
    reports,
    open,
    stopped_in: unitOf(source.stopped_in),
    pending,
    refused_reports: refused,
    booked: resolveBookedCursor(source.booked),
  }
}

/**
 * The cursor after a window is read to its end. A window of days already
 * read (a balance read again from a day whose rows were not booked yet)
 * leaves the cursor where it stands: it never moves back while the feed's
 * first day is the same.
 */
export function cursorAfterWindow(cursor: PaymentFeedCursor | null, firstDay: string, window: FeedWindow): PaymentFeedCursor {
  if (cursor && cursor.from === firstDay && cursor.through >= window.dateTo) return cursor
  return { from: firstDay, through: window.dateTo }
}

/**
 * The order a run reads its units in: as given, or, after a run that stopped
 * on its budget, starting with the unit after the one it stopped in, which
 * then comes last. Every unit gets its turn at the head of a run.
 */
export function unitsInTurn<U extends PaymentFeedUnit>(units: readonly U[], stoppedIn: PaymentFeedUnit | null): U[] {
  const at = stoppedIn ? units.findIndex((unit) => sameUnit(unit, stoppedIn)) : -1
  return at < 0 ? [...units] : [...units.slice(at + 1), ...units.slice(0, at + 1)]
}

/**
 * The first day a run reads of a feed. Nothing read yet, or a first day
 * moved earlier than where the reading began: the first day itself.
 * Otherwise `overlapDays` before the day after the last day read, never
 * before the first day.
 */
export function feedStartDay(firstDay: string, cursor: PaymentFeedCursor | null, overlapDays: number = PAYMENT_FEED_OVERLAP_DAYS): string {
  if (!cursor || firstDay < cursor.from) return firstDay
  const overlapStart = addDaysIso(cursor.through, 1 - overlapDays)
  return overlapStart > firstDay ? overlapStart : firstDay
}

/** The days one read through Connect asks for, both included. */
export interface FeedWindow {
  dateFrom: string
  dateTo: string
}

/** The windows from `start` through `today`, oldest first, each at most the contract's longest window. */
export function feedWindows(start: string, today: string): FeedWindow[] {
  const windows: FeedWindow[] = []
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
    /** Balances whose cash account is gone, another company's, or one the settings would refuse today: not read, and the run ends needing a person. */
    unreadable: number
    imported: number
    duplicates: number
    /** Rows in another currency than their balance's cash account: never inserted. */
    otherCurrency: number
    /** Rows the provider has not booked yet: read again once booked. */
    skippedPending: number
    /** Rows ingest could not store; their window is read again. */
    errors: number
    /** Rows given the supplier invoice the provider says they pay. */
    suggested: number
  }
  payouts: {
    stored: number
    /** Payouts not stored, by reason. */
    skipped: Partial<Record<PaymentFeedPayoutSkipReason, number>>
    /** The issue codes Connect put on stored payouts, for a person to check. */
    issues: string[]
    reports: {
      imported: number
      /** Reports without VAT per sale met in this run: not read onto the Orders page, and not tried again. */
      withoutConsumerVat: number
      /** Reports the reader refused in this run for any other reason; a payout that is one the feed stores is stored all the same. */
      refused: Array<{ reference: string; code: string }>
    }
  }
  errorCode?: string
  retryable?: boolean
  /** The time budget or the call budget stopped the run; the next run takes the rest. */
  stoppedEarly?: boolean
  /** What a run that did not fail still leaves for a person to see: the health it sets and the code behind it. */
  attention?: { health: 'degraded' | 'action_required'; code: string }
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
  hasShopFeedOrders?: (supabase: SupabaseClient, companyId: string, log: Logger) => Promise<boolean | null>
  archive?: ArchivePaymentFeedPages
}

/** A problem that ends the run or is noted on it, in the shape the failure policy reads. */
type RunFailure = ConnectionFailure & { status?: number | null }

/** One unit as a run reads it: where it starts, and how one page of a window is read and stored. */
interface UnitPlan extends PaymentFeedUnit {
  /** The feed's first day: the chosen one, held to the lock date. */
  firstDay: string
  /** The windows this run reads, oldest first, when it has no unfinished window to go on with. */
  windows: FeedWindow[]
  /** Reads one page and stores it. `pending`: the rows the provider had not booked, which the page leaves out. */
  readPage: (window: FeedWindow, pageCursor: string | null) => Promise<{ more: boolean; nextCursor: string | null; pending: number }>
  /** The window is read to its end; `pending` is what its pages left out. */
  windowRead: (window: FeedWindow, pending: number) => void
  /** Every window of `windows` is read to its end, in one run. */
  passRead?: () => void
}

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
    .select('id, currency, ledger_account, bank_connection_id, enabled, kind, payment_provider')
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
    transactions: { accounts: 0, unmapped: 0, unreadable: 0, imported: 0, duplicates: 0, otherCurrency: 0, skippedPending: 0, errors: 0, suggested: 0 },
    payouts: { stored: 0, skipped: {}, issues: [], reports: { imported: 0, withoutConsumerVat: 0, refused: [] } },
  }

  const claimed = await claimLease(admin, connectionId, now)
  if (!claimed) {
    // read-error-ignored: another run holds the lease or the connection is not active, so nothing runs either way; the status only names which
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
  const nowIso = now.toISOString()
  const connectedDay = todayIsoStockholm(new Date(connection.created_at))
  const ingest = options.ingest ?? ingestTransactions
  const storePayouts = options.storePayouts ?? storeWebshopPayouts
  const importReport = options.importReport ?? importKustomSettlementReport
  const hasShopFeedOrders = options.hasShopFeedOrders ?? companyHasShopFeedOrders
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

  const run: { failure: RunFailure | null; stoppedIn: PaymentFeedUnit | null } = { failure: null, stoppedIn: null }
  /** What a run that did not fail still leaves for a person to see. */
  const notes: Array<{ health: 'degraded' | 'action_required'; code: string }> = []
  /** A refusal of one balance or one feed: noted, and the run goes on. Anything else ends the run. */
  const noteOrThrow = (err: unknown): void => {
    if (err instanceof PaymentFeedsConnectError && UNIT_REFUSAL_CODES.has(err.code)) {
      run.failure ??= err
      return
    }
    throw err
  }

  /**
   * Reads one unit: first the window an earlier run left unfinished, from
   * the page it stopped before, then the windows from there (or from the
   * unit's start day) through today. Stops where the budget ends, leaving the
   * window it was in as it stands.
   */
  const readUnit = async (unit: UnitPlan): Promise<void> => {
    const isThisUnit = (entry: PaymentFeedUnit): boolean => sameUnit(entry, unit)
    const left = cursors.open.find(isThisUnit) ?? null
    // Gone on with only while this run would still read it: not once the
    // first day has moved past it, nor once the reading starts over from an
    // earlier day than the one it began from.
    const unfinished = left && left.dateTo >= unit.firstDay && unit.firstDay >= left.from ? left : null
    if (left && !unfinished) cursors.open = cursors.open.filter((entry) => !isThisUnit(entry))

    /** True when the window was read to its end; false when the budget stopped it. */
    const readWindow = async (window: FeedWindow, firstCursor: string | null, resumed: number, pendingSoFar: number): Promise<boolean> => {
      let pageCursor = firstCursor
      let pending = pendingSoFar
      for (;;) {
        if (!mayRead()) {
          run.stoppedIn = { feed: unit.feed, ref: unit.ref }
          return false
        }
        await holdLease()
        calls += 1
        const page = await unit.readPage(window, pageCursor)
        pending += page.pending
        if (!page.more) break
        // No cursor, or the one just sent: going on would read the same page for ever.
        if (!page.nextCursor || page.nextCursor === pageCursor) {
          throw new PaymentFeedsConnectError('Connect said more waits but named no new cursor', {
            code: PAYMENT_FEEDS_CONNECT_PROTOCOL_ERROR,
            retryable: false,
          })
        }
        pageCursor = page.nextCursor
        // The page is stored: the window stands here, whatever stops the run next.
        cursors.open = [
          ...cursors.open.filter((entry) => !isThisUnit(entry)),
          { feed: unit.feed, ref: unit.ref, from: unit.firstDay, dateFrom: window.dateFrom, dateTo: window.dateTo, cursor: pageCursor, resumed, pending },
        ]
        await saveProgress()
      }
      cursors.open = cursors.open.filter((entry) => !isThisUnit(entry))
      unit.windowRead(window, pending)
      await saveProgress()
      return true
    }

    if (unfinished) {
      // The unfinished window first, then the days after it through today.
      const begun: FeedWindow = { dateFrom: unfinished.dateFrom, dateTo: unfinished.dateTo }
      if (!(await readWindow(begun, unfinished.cursor, unfinished.resumed + 1, unfinished.pending))) return
      for (const window of feedWindows(addDaysIso(unfinished.dateTo, 1), today)) {
        if (!(await readWindow(window, null, 0, 0))) return
      }
      return
    }
    for (const window of unit.windows) {
      if (!(await readWindow(window, null, 0, 0))) return
    }
    unit.passRead?.()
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

    const accepts = connection.accepts ?? []
    if (accepts.includes('supplier_invoices')) {
      // Before the reading: an invoice paid here meanwhile is closed at the provider as soon as it can be.
      try {
        await pushHandoffs(admin, connection, { connect: options.connect, log })
      } catch (err) {
        noteOrThrow(err)
      }
    }

    const units: UnitPlan[] = []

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
        const read = cursors.transactions.find((entry) => entry.ref === account.ref) ?? null
        const usualStart = feedStartDay(firstDay, read)
        // Rows the provider had not booked when their days were read: the
        // balance is read again from the remembered day, in windows of their
        // own before the usual ones, so each says for itself what still waits.
        const waiting = cursors.pending.find((entry) => entry.ref === account.ref) ?? null
        let readAgainFrom: string | null = null
        if (waiting && waiting.day < addDaysIso(today, -PENDING_MEMORY_DAYS)) {
          cursors.pending = cursors.pending.filter((entry) => entry.ref !== account.ref)
          log.warn('payment feed rows the provider never booked are no longer waited for; the balance may be short of them', {
            connectionId,
            companyId,
            accountRef: account.ref,
            day: waiting.day,
          })
        } else if (waiting) {
          // Never before the feed's first day, which the lock date holds.
          readAgainFrom = waiting.day > firstDay ? waiting.day : firstDay
        }
        const windows =
          readAgainFrom !== null && readAgainFrom < usualStart
            ? [...feedWindows(readAgainFrom, addDaysIso(usualStart, -1)), ...feedWindows(usualStart, today)]
            : feedWindows(usualStart, today)
        /** The first day of the earliest window of this run that left rows out as not booked yet. */
        const stillWaiting: { from: string | null } = { from: null }
        units.push({
          feed: 'transactions',
          ref: account.ref,
          firstDay,
          windows,
          readPage: async (window, pageCursor) => {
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
              // A row that was not stored keeps its page unread: the next run reads it again.
              if (ingested.errors > 0) throw new StoreFailure(`${ingested.errors} payment feed rows were not stored`)
              // After the rows are stored, on a page read again too: the provider can name the invoice later than the row.
              const settled = await invoicesSettledByRows(admin, connection, answer.transactions.filter((tx) => tx.currency.toUpperCase() === cash.currency))
              const invoiceByKey = new Map(
                [...settled].map(([rowId, invoiceId]) => [
                  paymentFeedTransactionExternalId(connection.provider, connection.merchant_ref, account.ref, rowId),
                  invoiceId,
                ]),
              )
              const storedIds = await fetchStoredExternalIds(admin, companyId, [...invoiceByKey.keys()])
              const turnedDown = await readRejectedSupplierInvoices(admin, companyId, [...storedIds.values()].filter((id) => id !== null))
              for (const [key, storedId] of storedIds) {
                const invoiceId = invoiceByKey.get(key)
                // An invoice a person has turned down for the row is not suggested there again.
                if (!storedId || !invoiceId || turnedDown.get(storedId)?.has(invoiceId)) continue
                const { data: suggested, error: suggestError } = await admin
                  .from('transactions')
                  .update({ potential_supplier_invoice_id: invoiceId })
                  .eq('company_id', companyId)
                  .eq('id', storedId)
                  // A row a person has booked or matched is theirs.
                  .is('journal_entry_id', null)
                  .is('supplier_invoice_id', null)
                  .select('id')
                if (suggestError) throw new StoreFailure(`payment feed suggestion write failed: ${suggestError.message}`)
                result.transactions.suggested += (suggested ?? []).length
              }
            }
            return { more: answer.more, nextCursor: answer.nextCursor, pending: answer.skippedPending }
          },
          windowRead: (window, pending) => {
            const before = cursors.transactions.find((entry) => entry.ref === account.ref) ?? null
            const after = cursorAfterWindow(before, firstDay, window)
            cursors.transactions = [...cursors.transactions.filter((entry) => entry.ref !== account.ref), { ref: account.ref, ...after }]
            if (pending === 0) return
            if (stillWaiting.from === null || window.dateFrom < stillWaiting.from) stillWaiting.from = window.dateFrom
            // Remembered at once, so a run that stops before its last window does not forget it.
            const known = cursors.pending.find((entry) => entry.ref === account.ref) ?? null
            if (!known || window.dateFrom < known.day) {
              cursors.pending = [...cursors.pending.filter((entry) => entry.ref !== account.ref), { ref: account.ref, day: window.dateFrom }]
            }
          },
          passRead: () => {
            // Every day from the remembered one through today is read: what
            // still waits begins at the earliest window that said so, and
            // nothing is remembered when none did.
            cursors.pending = cursors.pending.filter((entry) => entry.ref !== account.ref)
            if (stillWaiting.from !== null) cursors.pending.push({ ref: account.ref, day: stillWaiting.from })
          },
        })
      }
    }

    const issues = new Set<string>()
    if (feeds.includes('payouts')) {
      const firstDay = heldToLock(settings.payouts_from ?? connectedDay)
      const context = { provider: connection.provider, merchantRef: connection.merchant_ref }
      const readReport = async (payout: PaymentFeedPayout): Promise<void> => {
        const report = payout.report
        if (connection.provider !== SETTLEMENT_REPORT_PLATFORM || !report || !isCsv(report.contentType)) return
        if (cursors.reports.some((entry) => entry.reference === payout.reference && entry.sha256 === report.sha256)) return
        // Refused before, the same file, and not yet due again: left until then.
        const refusedBefore = cursors.refused_reports.find((entry) => entry.reference === payout.reference) ?? null
        if (refusedBefore && refusedBefore.sha256 === report.sha256 && refusedBefore.retry_at > nowIso) return
        const outcome = await importReport(
          { supabase: admin, service: () => admin, companyId, userId, log, expectedMerchantId: connection.merchant_ref },
          report.body,
        )
        if (!outcome.ok && outcome.code === KUSTOM_SETTLEMENT_IMPORT_FAILED) {
          throw new StoreFailure('a settlement report could not be written to the Orders page')
        }
        cursors.refused_reports = cursors.refused_reports.filter((entry) => entry.reference !== payout.reference)
        if (outcome.ok || outcome.code === REPORT_WITHOUT_CONSUMER_VAT) {
          // A report without VAT per sale is remembered like a read one: the
          // same file is not tried again, another file for the payout is.
          const remembered: PaymentFeedReadReport = { reference: payout.reference, sha256: report.sha256, payout_date: payout.payoutDate }
          if (outcome.ok) {
            result.payouts.reports.imported += 1
          } else {
            result.payouts.reports.withoutConsumerVat += 1
            remembered.no_consumer_vat = true
          }
          cursors.reports = [...cursors.reports.filter((entry) => entry.reference !== payout.reference), remembered]
          return
        }
        // Not read, so not remembered as read: remembered as refused, and tried again in a day.
        result.payouts.reports.refused.push({ reference: payout.reference, code: outcome.code })
        cursors.refused_reports.push({
          reference: payout.reference,
          sha256: report.sha256,
          payout_date: payout.payoutDate,
          code: outcome.code,
          retry_at: new Date(now.getTime() + REPORT_RETRY_MS).toISOString(),
        })
      }
      // A refused report is waited for as long as a read one is remembered,
      // and only while its payout's day is still one the feed reads.
      const keepFrom = addDaysIso(today, -REPORT_MEMORY_DAYS)
      for (const given of cursors.refused_reports.filter((entry) => entry.payout_date < keepFrom)) {
        log.error('payment feed settlement report is given up: the reader refused it for as long as it is remembered', {
          connectionId,
          companyId,
          reference: given.reference,
          payoutDate: given.payout_date,
          code: given.code,
        })
      }
      cursors.refused_reports = cursors.refused_reports.filter((entry) => entry.payout_date >= keepFrom && entry.payout_date >= firstDay)
      // The payouts are read again from the day of the oldest refused report
      // that is due, in windows of their own before the usual ones.
      const usualStart = feedStartDay(firstDay, cursors.payouts, PAYMENT_FEED_PAYOUT_OVERLAP_DAYS)
      const dueDays = cursors.refused_reports.filter((entry) => entry.retry_at <= nowIso).map((entry) => entry.payout_date).sort()
      const retryFrom: string | undefined = dueDays[0]
      const windows =
        retryFrom !== undefined && retryFrom < usualStart
          ? [...feedWindows(retryFrom, addDaysIso(usualStart, -1)), ...feedWindows(usualStart, today)]
          : feedWindows(usualStart, today)
      units.push({
        feed: 'payouts',
        ref: null,
        firstDay,
        windows,
        readPage: async (window, pageCursor) => {
          const answer = await fetchPaymentFeedPayouts(
            companyId,
            handle,
            { dateFrom: window.dateFrom, dateTo: window.dateTo, ...(pageCursor ? { cursor: pageCursor } : {}) },
            options.connect,
          )
          for (const payout of answer.payouts) {
            const mapped = mapPaymentFeedPayout(payout, context)
            if (mapped.ok) {
              try {
                await storePayouts(admin, companyId, userId, [mapped.record])
              } catch (err) {
                throw new StoreFailure(err instanceof Error ? err.message : 'a payout was not stored')
              }
              result.payouts.stored += 1
              for (const issue of payout.issues) issues.add(issue.code)
            } else {
              result.payouts.skipped[mapped.reason] = (result.payouts.skipped[mapped.reason] ?? 0) + 1
            }
            // The report is read whether or not the payout itself is stored,
            // as an uploaded one is: a payout that reached no bank still has
            // sales and returns that belong on the Orders page. After the
            // payout, so the report's own figures are the last word on it.
            await readReport(payout)
          }
          return { more: answer.more, nextCursor: answer.nextCursor, pending: 0 }
        },
        windowRead: (window) => {
          cursors.payouts = cursorAfterWindow(cursors.payouts, firstDay, window)
          cursors.reports = cursors.reports.filter((entry) => entry.payout_date >= keepFrom)
        },
      })
    }

    try {
      // After a run that stopped on its budget, the units it did not reach go first.
      for (const unit of unitsInTurn(units, cursors.stopped_in)) {
        if (result.stoppedEarly) break
        try {
          await readUnit(unit)
        } catch (err) {
          // Connect refuses this balance or this window: what was left of it is not gone on with.
          if (err instanceof PaymentFeedsConnectError && UNIT_REFUSAL_CODES.has(err.code)) {
            cursors.open = cursors.open.filter((entry) => !sameUnit(entry, unit))
          }
          noteOrThrow(err)
        }
      }
    } finally {
      result.payouts.issues = [...issues].sort()
    }
    if (accepts.includes('booked_marks') && run.failure === null) {
      try {
        await markBookedRows(admin, connection, handle, {
          cursors,
          cashAccountIds: settings.accounts.flatMap((account) => (account.cash_account_id ? [account.cash_account_id] : [])),
          connect: options.connect,
          mayCall: () => mayRead() && (calls += 1) > 0,
          save: saveProgress,
          log,
        })
      } catch (err) {
        noteOrThrow(err)
      }
    }
    // A unit the connection no longer has leaves nothing to go on with.
    cursors.open = cursors.open.filter((entry) => units.some((unit) => sameUnit(unit, entry)))
    cursors.pending = cursors.pending.filter((entry) => units.some((unit) => unit.feed === 'transactions' && unit.ref === entry.ref))
    cursors.stopped_in = run.stoppedIn
    // A balance that is silently no longer read is a balance that drifts: said on the connection until a person picks another account.
    if (result.transactions.unreadable > 0) notes.push({ health: 'action_required', code: PAYMENT_FEED_CASH_ACCOUNT_UNUSABLE })
    if (cursors.open.some((entry) => entry.resumed >= MAX_RESUMED_RUNS)) {
      notes.push({ health: 'degraded', code: PAYMENT_FEED_WINDOW_UNFINISHED })
    }
    if (!feeds.includes('payouts')) cursors.refused_reports = []
    if (cursors.refused_reports.length > 0) notes.push({ health: 'degraded', code: PAYMENT_FEED_REPORT_REFUSED })
    // The reports of the newest payout day remembered say how the provider
    // lays its report out today: an older one without VAT per sale says
    // nothing once a later one was read.
    const newestReportDay = cursors.reports.reduce<string | null>(
      (newest, entry) => (newest === null || entry.payout_date > newest ? entry.payout_date : newest),
      null,
    )
    const newestWithoutVat =
      feeds.includes('payouts') && cursors.reports.some((entry) => entry.payout_date === newestReportDay && entry.no_consumer_vat === true)
    if (newestWithoutVat && run.failure === null) {
      const elsewhere = await hasShopFeedOrders(admin, companyId, log)
      // Could not be asked: the connection goes on saying what it said before.
      const nowhereElse = elsewhere === null ? connection.health_code === PAYMENT_FEED_REPORT_NO_CONSUMER_VAT : !elsewhere
      if (nowhereElse) notes.push({ health: 'degraded', code: PAYMENT_FEED_REPORT_NO_CONSUMER_VAT })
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
  // Nothing failed, but something is left for a person to see: the gravest of it.
  const note = failure ? null : (notes.find((entry) => entry.health === 'action_required') ?? notes[0] ?? null)
  if (note) {
    result.attention = note
    // Said once, on the turn, not on every run after it.
    if (connection.health_code !== note.code) {
      const turn = { connectionId, companyId, health: note.health, code: note.code }
      if (note.health === 'action_required') log.error('payment feed connection needs action; part of it is no longer read', turn)
      else log.warn('payment feed connection needs a look', turn)
    }
  }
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

  // The release. It names the lease this run holds, and first also the
  // next_run_at the claim read: a person who saved the settings or connected
  // again while the run was reading has made the connection due at once, and
  // a release that pushed its next run hours ahead would undo that.
  const nextRunAt = failed
    ? failed.next_run_at
    : new Date(now.getTime() + (result.stoppedEarly ? CATCH_UP_DELAY_MS : REGULAR_INTERVAL_MS)).toISOString()
  const release = await admin
    .from('payment_feed_connections')
    .update({
      lease_until: new Date(0).toISOString(),
      cursors,
      // The provider refuses the stored credentials: nothing is read until a
      // person connects again. Otherwise the row stays what the claim found it.
      status: reconnect ? 'reconnect_required' : 'active',
      health: failed ? failed.health : note ? note.health : 'ok',
      health_code: failed ? failed.health_code : note ? note.code : null,
      failures_in_row: failed ? failed.failures_in_row : 0,
      last_error_code: failed ? failed.last_error_code : connection.last_error_code,
      last_error_at: failed ? failed.last_error_at : connection.last_error_at,
      last_success_at: failed ? connection.last_success_at : now.toISOString(),
      next_run_at: nextRunAt,
    })
    .eq('id', connectionId)
    .eq('lease_until', lease.until)
    .eq('next_run_at', connection.next_run_at)
    .select('id')
  let releaseError = release.error
  let released = (release.data ?? []).length > 0
  if (!releaseError && !released) {
    // The row was written since the claim: it keeps the next run and the
    // status that writer gave it (a reconnect has stored a new handle, which
    // a refusal of the old one says nothing about), and is read again at once.
    const releaseKeepingTheirs = await admin
      .from('payment_feed_connections')
      .update({
        lease_until: new Date(0).toISOString(),
        cursors,
        health: failed ? failed.health : note ? note.health : 'ok',
        health_code: failed ? failed.health_code : note ? note.code : null,
        failures_in_row: failed ? failed.failures_in_row : 0,
        last_error_code: failed ? failed.last_error_code : connection.last_error_code,
        last_error_at: failed ? failed.last_error_at : connection.last_error_at,
        last_success_at: failed ? connection.last_success_at : now.toISOString(),
      })
      .eq('id', connectionId)
      .eq('lease_until', lease.until)
      .select('id')
    releaseError = releaseKeepingTheirs.error
    released = (releaseKeepingTheirs.data ?? []).length > 0
  }
  if (releaseError) log.error('payment feed connection release failed', releaseError, { connectionId })
  else if (!released) log.warn('payment feed connection was taken by another run before this one released it', { connectionId })

  // What the run did, and what it left for a person: without this line a run
  // by the cron leaves no trace of a payout it did not store, a report the
  // reader refused or an assumption Connect made. Codes and counts only.
  const refusedCodes: Record<string, number> = {}
  for (const refused of result.payouts.reports.refused) refusedCodes[refused.code] = (refusedCodes[refused.code] ?? 0) + 1
  const summary = {
    connectionId,
    status: result.status,
    calls,
    imported: result.transactions.imported,
    duplicates: result.transactions.duplicates,
    otherCurrency: result.transactions.otherCurrency,
    skippedPending: result.transactions.skippedPending,
    suggested: result.transactions.suggested,
    unmapped: result.transactions.unmapped,
    unreadable: result.transactions.unreadable,
    payoutsStored: result.payouts.stored,
    payoutsSkipped: result.payouts.skipped,
    reportsImported: result.payouts.reports.imported,
    reportsWithoutConsumerVat: result.payouts.reports.withoutConsumerVat,
    reportsRefused: refusedCodes,
    payoutIssues: result.payouts.issues,
    attention: note ? note.code : null,
    stoppedEarly: result.stoppedEarly === true,
  }
  const leftForAPerson =
    Object.keys(result.payouts.skipped).length > 0 || result.payouts.reports.refused.length > 0 || result.payouts.issues.length > 0
  if (leftForAPerson) log.warn('payment feed sync done, with payouts or reports left for a person', summary)
  else log.info('payment feed sync done', summary)
  return result
}
