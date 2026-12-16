import type { SupabaseClient } from '@supabase/supabase-js'
import { connectionStartMs, resolveWindowStartMs } from '@/lib/feed-sync/cursor-window'
import { createLogger, type Logger } from '@/lib/logger'
import { upsertWebshopOrders } from '@/lib/webshop-orders/ingest'
import type { WebshopOrderUpsert, WebshopOrderUpsertResult } from '@/lib/webshop-orders/types'
import type { NyehandelConnection, NyehandelOrder, NyehandelPaymentMethod, NyehandelSyncResume } from '../types'
import {
  isoSecond,
  listOrdersPage,
  listPaymentMethods,
  openSession,
  placedAfter,
  updatedWithin,
  type NyehandelSession,
} from './api-client'
import { isRateLimitedError, isRevokedCredentialsError, NyehandelApiError } from './api-error'
import { credentialsOf } from './credentials'
import { mapOrder } from './order-map'
import { hasLateEvent } from './payment-state'

const defaultLog = createLogger('nyehandel/order-sync')

/**
 * Nyehandel order sync: the store's orders and refunds as rows on the Orders
 * page (webshop_orders). Feed only: nothing here books anything. Every run
 * makes two passes.
 *
 * 1. CHANGED ORDERS, by updated_at, with the cursor.
 *
 * The API lists orders by id, never by when they changed, so the last order of
 * a page says nothing about how far the window has been read, and a cursor
 * moved along inside a list would skip orders. The window (the cursor less a
 * 24 h overlap, to now) is therefore read in slices of updated_at, each with a
 * fixed start and end, and last_order_synced_at moves only to the end of a
 * slice that was read to its end with every row written. An order that changes
 * while it is read gets an updated_at after the run's start and is read again
 * by the next run.
 *
 * A slice larger than one run: a run that has to stop inside a slice (the
 * caller's deadline, checked between pages; a rate limit it cannot wait out; a
 * failed request or write) leaves the cursor where the slice began and stores
 * how far it came in sync_resume: the slice's bounds and the last order id
 * with everything before it written. The next run reads the same slice from
 * that id on, so any number of orders gets through, a run at a time. That is
 * also why a slice can be a week: its length costs no rework, while a day each
 * would spend a three-year backfill of a small store on a thousand empty
 * lists.
 *
 * 2. LATE REFUNDS AND PAYMENTS, by the day the order was placed.
 *
 * A refund does not change the order's updated_at, and the API has no list of
 * a store's returns, so the first pass never sees one made after the order
 * last changed. Every run therefore also reads the orders placed in the last
 * LATE_EVENT_WINDOW_MS and stores those where money has moved since
 * (hasLateEvent). The pass neither reads nor moves the cursor. It comes last,
 * with a time limit of its own, so it holds up neither the first pass nor the
 * next company in the nightly run; when it does not reach the end,
 * late_pass_after_id keeps its place and the next run goes on from there.
 *
 * LIMITATION: a refund made more than 120 days after its order was placed, on
 * an order the store has not changed since, is not found by the nightly sync.
 * Hämta äldre ordrar finds it when the chosen day is before the order's last
 * change: a backfill is the first pass from that day, and every order it reads
 * carries its returns.
 *
 * Re-reading changes nothing that has not changed: upsertWebshopOrders() keys
 * on the external id. It also owns the exchange rates and what a booked row
 * may still take in.
 */
const DAY_MS = 24 * 60 * 60 * 1000
const CURSOR_OVERLAP_MS = DAY_MS
const SLICE_MS = 7 * DAY_MS
/** How far back in placed orders late refunds and payments are looked for. */
export const LATE_EVENT_WINDOW_MS = 120 * DAY_MS
/** What the second pass may take of one run. */
const LATE_PASS_BUDGET_MS = 60_000

const REVOKED_NOTE = 'Nyehandel godtar inte längre integrationens klient-ID och klienthemlighet. Anslut butiken igen.'

export interface NyehandelSyncSummary {
  /**
   * Orders read by the first pass, and the rows the second one added or
   * changed. What the second pass only looked at is not counted: it reads
   * months of orders every night, and a run that found nothing must say so.
   */
  fetched: number
  /** Refund rows among them. */
  refundsFetched: number
  inserted: number
  updated: number
  unchanged: number
  /** Booked rows whose figures changed in the store (flagged, not touched). */
  frozenFlagged: number
  crossMarked: number
  /**
   * Rows stored without a VAT split because the store's own figures do not add
   * up. Apart from `errors`: they are on the Orders page, and reading them
   * again gives the same answer.
   */
  vatUnclear: number
  /** Rows that were not stored: unreadable, or a failed write. */
  errors: number
  /** The first pass stopped before it had read everything; the next run goes on. */
  deadlineReached?: boolean
  /** The second pass did not read its whole window; the next run goes on. */
  latePassUnfinished?: boolean
  /** Nyehandel no longer accepts the credentials; the connection is closed. */
  revoked?: boolean
}

/** The stored position, or null when the column holds none that can be read. */
function parseResume(value: unknown): NyehandelSyncResume | null {
  if (typeof value !== 'object' || value === null) return null
  const { from, through, after_id: afterId } = value as Partial<NyehandelSyncResume>
  if (typeof from !== 'string' || typeof through !== 'string' || typeof afterId !== 'number') return null
  if (!(Date.parse(from) < Date.parse(through)) || !(afterId > 0)) return null
  return { from, through, after_id: afterId }
}

/** Orders updated after fromMs, up to and including throughMs, with an id above afterId. */
export interface OrderSlice {
  fromMs: number
  throughMs: number
  afterId: number
}

/**
 * The slice that starts at `fromMs`. Where an earlier run stopped inside a
 * slice, that slice is read again with its own bounds, from the id it stopped
 * at; the slice before it ends where it starts, since the window's overlap
 * starts the next run a day earlier. Every other slice is a week, or what is
 * left until the run's start.
 */
export function sliceFrom(fromMs: number, runStartMs: number, resume: NyehandelSyncResume | null): OrderSlice {
  const resumeFromMs = resume ? Date.parse(resume.from) : Number.NaN
  if (resume && resumeFromMs === fromMs && Date.parse(resume.through) <= runStartMs) {
    return { fromMs, throughMs: Date.parse(resume.through), afterId: resume.after_id }
  }
  const ends = [fromMs + SLICE_MS, runStartMs, ...(resumeFromMs > fromMs ? [resumeFromMs] : [])]
  return { fromMs, throughMs: Math.min(...ends), afterId: 0 }
}

function wholeSecond(ms: number): number {
  return Math.floor(ms / 1000) * 1000
}

interface Run {
  supabase: SupabaseClient
  connection: NyehandelConnection
  session: NyehandelSession
  methods: ReadonlyMap<number, NyehandelPaymentMethod>
  summary: NyehandelSyncSummary
  log: Logger
  deadlineMs: number
  /** The orders this run has stored, so the second pass leaves them alone. */
  stored: Set<number>
}

/** The rows of some orders. Only ids and codes are logged: an order names a customer. */
function rowsOf(run: Run, orders: NyehandelOrder[]): WebshopOrderUpsert[] {
  const rows: WebshopOrderUpsert[] = []
  for (const order of orders) {
    const mapped = mapOrder(run.connection, order, run.methods)
    rows.push(...mapped.rows)
    run.stored.add(order.id)
    // Neither kind holds the cursor: the same figures come back every night,
    // and the feed would stop there for good.
    for (const problem of mapped.problems) {
      if (problem.stored) run.summary.vatUnclear += 1
      else run.summary.errors += 1
      run.log.warn(problem.stored ? 'order stored without a VAT split' : 'order row skipped', {
        connectionId: run.connection.id,
        orderId: order.id,
        refundId: problem.refundId,
        reason: problem.code,
      })
    }
  }
  return rows
}

/** Map and store some orders; null when they gave no rows. */
async function storeOrders(run: Run, orders: NyehandelOrder[]): Promise<WebshopOrderUpsertResult | null> {
  const { supabase, connection, summary } = run
  const rows = rowsOf(run, orders)
  if (rows.length === 0) return null
  const result = await upsertWebshopOrders(supabase, connection.company_id, connection.user_id, rows)
  summary.refundsFetched += rows.filter((row) => row.row_type === 'refund').length
  summary.inserted += result.inserted
  summary.updated += result.updated
  summary.unchanged += result.unchanged
  summary.frozenFlagged += result.frozenFlagged
  summary.crossMarked += result.crossMarked
  summary.errors += result.errors
  return result
}

/**
 * The three things a run writes on its connection, each on its own so that it
 * never carries an old value of another back over what a person did meanwhile.
 * A failed write costs a re-read, never an order, so it is logged and no more.
 */
function logFailedWrite(run: Run, error: { message: string } | null): void {
  if (error) run.log.warn('could not store the sync position', { connectionId: run.connection.id, message: error.message })
}

async function moveCursor(run: Run, throughMs: number): Promise<void> {
  const { error } = await run.supabase
    .from('nyehandel_connections')
    .update({ last_order_synced_at: new Date(throughMs).toISOString(), sync_resume: null, error_message: null })
    .eq('id', run.connection.id)
  logFailedWrite(run, error)
}

async function keepSlicePlace(run: Run, resume: NyehandelSyncResume): Promise<void> {
  const { error } = await run.supabase
    .from('nyehandel_connections')
    .update({ sync_resume: resume })
    .eq('id', run.connection.id)
  logFailedWrite(run, error)
}

async function keepLatePassPlace(run: Run, afterId: number | null): Promise<void> {
  const { error } = await run.supabase
    .from('nyehandel_connections')
    .update({ late_pass_after_id: afterId })
    .eq('id', run.connection.id)
  logFailedWrite(run, error)
}

interface SliceOutcome {
  /** Read to its end. */
  finished: boolean
  /** Every row of it written. Finished and written is what moves the cursor. */
  written: boolean
  /** The last order id with nothing before it missing. */
  writtenThroughId: number
  /** A failure that ends the run, after the position is stored. */
  error?: unknown
}

async function readSlice(run: Run, slice: OrderSlice): Promise<SliceOutcome> {
  const outcome: SliceOutcome = { finished: false, written: true, writtenThroughId: slice.afterId }
  let afterId = slice.afterId
  for (;;) {
    if (Date.now() >= run.deadlineMs) return outcome
    let page: Awaited<ReturnType<typeof listOrdersPage>>
    try {
      page = await listOrdersPage(run.session, updatedWithin(slice.fromMs, slice.throughMs), afterId)
    } catch (error) {
      return isRateLimitedError(error) ? outcome : { ...outcome, error }
    }
    if (page.orders.length > 0) {
      run.summary.fetched += page.orders.length
      afterId = page.orders[page.orders.length - 1].id
      const result = await storeOrders(run, page.orders)
      // The rest of the slice is still read, so one bad write does not hold
      // back newer orders; the next run starts again at this page.
      if (result && result.errors > 0) outcome.written = false
      if (outcome.written) outcome.writtenThroughId = afterId
    }
    if (!page.hasMore) return { ...outcome, finished: true }
  }
}

/** The first pass; see CHANGED ORDERS above. False when it stopped before its end. */
async function readChangedOrders(run: Run): Promise<boolean> {
  const { connection } = run
  const runStartMs = wholeSecond(Date.now())
  const windowStartMs = resolveWindowStartMs(
    { cursor: connection.last_order_synced_at, connectedAt: connection.connected_at, createdAt: connection.created_at },
    CURSOR_OVERLAP_MS,
  )
  const cursorMs = connection.last_order_synced_at ? Date.parse(connection.last_order_synced_at) : 0
  const resume = parseResume(connection.sync_resume)
  // The first slice that is not done holds the cursor for the rest of the run.
  let held = false
  let unfinished: NyehandelSyncResume | null = null

  for (let fromMs = wholeSecond(windowStartMs); fromMs < runStartMs; ) {
    const slice = sliceFrom(fromMs, runStartMs, resume)
    const outcome = await readSlice(run, slice)
    if (!held && !(outcome.finished && outcome.written)) {
      held = true
      if (outcome.writtenThroughId > 0) {
        unfinished = { from: isoSecond(slice.fromMs), through: isoSecond(slice.throughMs), after_id: outcome.writtenThroughId }
      }
    }
    if (!held && slice.throughMs > cursorMs) await moveCursor(run, slice.throughMs)
    if (!outcome.finished) {
      if (unfinished) await keepSlicePlace(run, unfinished)
      if (outcome.error) throw outcome.error
      return false
    }
    fromMs = slice.throughMs
  }
  if (unfinished) await keepSlicePlace(run, unfinished)
  return true
}

/** The second pass; see LATE REFUNDS AND PAYMENTS above. False when it stopped before its end. */
async function readLateEvents(run: Run): Promise<boolean> {
  const { connection, summary } = run
  const deadlineMs = Math.min(run.deadlineMs, Date.now() + LATE_PASS_BUDGET_MS)
  const filter = placedAfter(Date.now() - LATE_EVENT_WINDOW_MS)
  const sinceMs = connectionStartMs({ connectedAt: connection.connected_at, createdAt: connection.created_at })
  let afterId = connection.late_pass_after_id ?? 0
  let failure: unknown = null
  let finished = false
  while (!finished && Date.now() < deadlineMs) {
    try {
      const page = await listOrdersPage(run.session, filter, afterId)
      const late = page.orders.filter((order) => !run.stored.has(order.id) && hasLateEvent(order, sinceMs))
      const result = late.length > 0 ? await storeOrders(run, late) : null
      if (result) summary.fetched += result.inserted + result.updated
      afterId = page.orders[page.orders.length - 1]?.id ?? afterId
      finished = !page.hasMore
    } catch (error) {
      if (!isRateLimitedError(error)) failure = error
      break
    }
  }
  // Finished: the next run starts over, since any of these orders may be
  // refunded tomorrow.
  const place = finished || afterId === 0 ? null : afterId
  if (place !== connection.late_pass_after_id) await keepLatePassPlace(run, place)
  if (failure) throw failure
  return finished
}

/**
 * One run for one connection.
 *
 * @param deadlineMs Absolute deadline (epoch ms) of the caller's time budget.
 */
export async function syncNyehandelOrders(
  supabase: SupabaseClient,
  connection: NyehandelConnection,
  log: Logger = defaultLog,
  deadlineMs?: number,
): Promise<NyehandelSyncSummary> {
  const summary: NyehandelSyncSummary = {
    fetched: 0,
    refundsFetched: 0,
    inserted: 0,
    updated: 0,
    unchanged: 0,
    frozenFlagged: 0,
    crossMarked: 0,
    vatUnclear: 0,
    errors: 0,
  }
  if (connection.status !== 'active' || !connection.client_id_encrypted || !connection.client_secret_encrypted) {
    return summary
  }

  try {
    const session = await openSession(credentialsOf(connection), { deadlineMs })
    const methods = await listPaymentMethods(session)
    const run: Run = {
      supabase,
      connection,
      session,
      methods,
      summary,
      log,
      deadlineMs: deadlineMs ?? Number.POSITIVE_INFINITY,
      stored: new Set(),
    }
    const complete = await readChangedOrders(run)
    if (!complete) summary.deadlineReached = true
    if (!complete || !(await readLateEvents(run))) summary.latePassUnfinished = true
  } catch (error) {
    if (isRevokedCredentialsError(error)) {
      summary.revoked = true
      await closeRevoked(supabase, connection.id, log)
      return summary
    }
    if (error instanceof NyehandelApiError) {
      log.warn('nyehandel request failed', {
        connectionId: connection.id,
        failure: error.failure,
        status: error.status,
        detail: error.detail,
      })
    }
    throw error
  }

  log.info('nyehandel order sync done', { connectionId: connection.id, ...summary })
  return summary
}

/**
 * Nyehandel refused the credentials themselves: close the connection so the
 * panel asks for new ones instead of the cron trying every night, and wipe our
 * copy of what no longer opens anything.
 */
async function closeRevoked(supabase: SupabaseClient, connectionId: string, log: Logger): Promise<void> {
  const { error } = await supabase
    .from('nyehandel_connections')
    .update({
      status: 'revoked',
      error_message: REVOKED_NOTE,
      client_id_encrypted: null,
      client_secret_encrypted: null,
      sync_resume: null,
      disconnected_at: new Date().toISOString(),
    })
    .eq('id', connectionId)
    .eq('status', 'active')
  if (error) log.error('could not close a connection with revoked credentials', { connectionId, message: error.message })
  else log.warn('credentials refused by Nyehandel; connection closed', { connectionId })
}
