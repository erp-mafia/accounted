import type Stripe from 'stripe'
import type { SupabaseClient } from '@supabase/supabase-js'
import { deleteDocument, uploadDocument } from '@/lib/core/documents/document-service'
import { addDaysIso, stockholmWallTimeToUtc, todayIsoStockholm } from '@/lib/dates/iso'
import { hasCapability } from '@/lib/entitlements/has-capability'
import { CAPABILITY } from '@/lib/entitlements/keys'
import type { Logger } from '@/lib/logger'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { readInSlices } from '@/lib/supabase/read-in-slices'
import {
  lockedJournalEntryIds,
  propagateUnderlagForBookedTransaction,
  resolveVoucherLinkedEntryIds,
} from '@/lib/transactions/inbox-underlag'
import type { OrderUnderlagCompany } from '@/lib/webshop-orders/order-underlag'
import { renderPayoutReportPdf } from '@/lib/webshop-orders/payout-report-underlag'
import type { StripeConnection } from '../types'
import { connectedAccountOptions } from './connect'
import { PAYOUT_REPORT_NAME, buildPayoutReport, payoutReportFilename } from './payout-report'
import {
  STRIPE_IMPORT_SOURCE,
  stripeAmountsInHundredths,
  stripeExternalId,
  type BalanceTxnLike,
} from './transaction-sync'

/**
 * The underlag of a Stripe payout, archived without a person: Stripe's own
 * account of what the payout is made of, as a PDF pinned to the payout's feed
 * row (transactions.document_id) and, once the row is on a verifikat, its
 * underlag.
 *
 * Runs after the nightly sync, in what is left of its time, never during it:
 * a payout can be itemized only once Stripe has reconciled it
 * (reconciliation_status 'completed'), which is later than the payout's row
 * comes in. A row that has no report yet is tried again the next night, for
 * WINDOW_DAYS from its import.
 *
 * Every connection has its turn first, each payout in it a short one. A payout
 * that needs longer waits, with what was read of it, until the turns are over,
 * and then goes on in what is left of the run. Without that it had the same
 * short time every night and never got its report.
 *
 * A row booked or linked by a person takes its pinned report along by itself
 * (propagateUnderlagForBookedTransaction). A row the bank matcher links does
 * not: a document on a verifikat stays there, and that link is a guess on
 * amount and date (manualLink, lib/reconciliation/bank-reconciliation.ts).
 * A payout booked from the bank's own row is linked that way, so
 * carryOntoVerifikat puts the report there when the link is no guess: no
 * other payout of the company near it has its amount.
 *
 * Left without a report, as before:
 * - a payout the company made itself (manual or instant): Stripe cannot say
 *   which transactions are in it;
 * - a payout that has not gone through: on its way, failed or cancelled;
 * - a row whose verifikat already has underlag, or sits in a closed or locked
 *   period;
 * - a row whose report was archived once and taken off it by a person.
 */

/** Days a payout row is tried for, counted from its import. */
const WINDOW_DAYS = 30
/** The longest one connection may take of a run, so one with a long history never holds up the rest. */
const CONNECTION_SHARE_MS = 30_000
/** The longest one payout may take of it: one too large to list in this time goes on after the last connection's turn. */
const PAYOUT_SHARE_MS = 10_000
const PAGE_SIZE = 100
/** The longest one page may take, so a request that hangs never uses up what the other payouts have left. */
const PAGE_SHARE_MS = 20_000
/** Days on either side of a payout in which another of the same amount makes the matcher's link to its verifikat a guess. */
const TWIN_DAYS = 14

type ReportStripe = Pick<Stripe, 'payouts' | 'balanceTransactions'>

/** Of the feed's rows only a payout is a transfer (methodForBalanceTxn). */
const PAYOUT_METHOD = 'transfer'

interface PayoutRow {
  id: string
  external_id: string
  date: string
  journal_entry_id: string | null
}

interface PayoutAmountRow {
  id: string
  date: string
  amount: number
  currency: string
}

/**
 * Every item of a paged Stripe list; null when the deadline came before its
 * end. A page gets the time that is left, at most its own share, and no
 * retry, so a slow answer ends at the deadline too: it throws. What was read stays in `items`, and a later
 * call given the same `items` goes on from there.
 */
async function listAll<T extends { id: string }>(
  fetchPage: (
    startingAfter: string | undefined,
    bounds: Pick<Stripe.RequestOptions, 'timeout' | 'maxNetworkRetries'>,
  ) => Promise<{ data: T[]; has_more: boolean }>,
  deadlineMs: number,
  items: T[] = [],
): Promise<T[] | null> {
  for (let leftMs = deadlineMs - Date.now(); leftMs > 0; leftMs = deadlineMs - Date.now()) {
    const { data, has_more: hasMore } = await fetchPage(items.at(-1)?.id, { timeout: Math.min(leftMs, PAGE_SHARE_MS), maxNetworkRetries: 0 })
    items.push(...data)
    if (!hasMore || data.length === 0) return items
  }
  return null
}

/** Whether a Stripe request ended because the time it was given ran out (the SDK's StripeConnectionError over a timeout). */
function ranOutOfTime(err: unknown): boolean {
  return (err as { detail?: { code?: unknown } } | null)?.detail?.code === 'ETIMEDOUT'
}

/** The verifikat each row is on: the one that books it, or the one it is linked to. */
async function verifikatOf(
  supabase: SupabaseClient,
  companyId: string,
  rows: ReadonlyArray<Pick<PayoutRow, 'id' | 'journal_entry_id'>>,
): Promise<Map<string, string>> {
  const entryOf = await resolveVoucherLinkedEntryIds(
    supabase,
    companyId,
    rows.filter((row) => !row.journal_entry_id).map((row) => row.id),
  )
  for (const row of rows) if (row.journal_entry_id) entryOf.set(row.id, row.journal_entry_id)
  return entryOf
}

/**
 * The verifikat among `entryIds` a report may be put on: posted, in an open
 * period, and without underlag of its own. Other payouts' reports do not
 * count as its own: one verifikat can book several payouts.
 */
async function verifikatWithoutUnderlag(
  supabase: SupabaseClient,
  companyId: string,
  entryIds: Iterable<string>,
): Promise<Set<string>> {
  const ids = [...new Set(entryIds)]
  const [posted, documented, locked] = await Promise.all([
    readInSlices<{ id: string }>(ids, (slice) =>
      supabase.from('journal_entries').select('id').eq('company_id', companyId).eq('status', 'posted').in('id', slice),
    ),
    readInSlices<{ journal_entry_id: string; file_name: string }>(ids, (slice) =>
      supabase
        .from('document_attachments')
        .select('journal_entry_id, file_name')
        .eq('company_id', companyId)
        .in('journal_entry_id', slice),
    ),
    lockedJournalEntryIds(supabase, companyId, ids),
  ])
  const error = posted.error ?? documented.error
  if (error) throw new Error(`verifikat read failed: ${error.message}`)
  const own = documented.data.filter((doc) => !doc.file_name.startsWith(PAYOUT_REPORT_NAME))
  const taken = new Set([...own.map((doc) => doc.journal_entry_id), ...locked])
  return new Set(posted.data.map((entry) => entry.id).filter((id) => !taken.has(id)))
}

/** The connection's payout rows that still need their report. */
async function rowsWithoutReport(supabase: SupabaseClient, connection: StripeConnection): Promise<PayoutRow[]> {
  const companyId = connection.company_id
  const importedSince = new Date(Date.now() - WINDOW_DAYS * 86_400_000).toISOString()
  const ofAccount = stripeExternalId(connection.stripe_account_id!, '')
  const rows = (
    await fetchAllRows<PayoutRow>(({ from, to }) =>
      supabase
        .from('transactions')
        .select('id, external_id, date, journal_entry_id')
        .eq('company_id', companyId)
        .eq('import_source', STRIPE_IMPORT_SOURCE)
        .eq('transaction_method', PAYOUT_METHOD)
        .eq('is_ignored', false)
        .is('document_id', null)
        .gte('created_at', importedSince)
        .order('id', { ascending: true })
        .range(from, to),
    )
  ).filter((row) => row.external_id.startsWith(ofAccount))
  const entryOf = await verifikatOf(supabase, companyId, rows)
  const open = await verifikatWithoutUnderlag(supabase, companyId, entryOf.values())
  return rows.filter((row) => {
    const entryId = entryOf.get(row.id)
    return entryId === undefined || open.has(entryId)
  })
}

/** Whether Stripe can say what the payout is made of, and it went through: one still on its way can fail. */
function hasReport(payout: Stripe.Payout): boolean {
  return (
    payout.automatic
    && payout.reconciliation_status === 'completed'
    && payout.status === 'paid'
    && stripeAmountsInHundredths(payout.currency)
  )
}

/** One payout's report to make, and what has been read of its transactions so far. */
interface ReportJob {
  connection: StripeConnection
  row: PayoutRow
  payout: Stripe.Payout
  company: OrderUnderlagCompany
  txnsRead: BalanceTxnLike[]
}

type ReportOutcome = 'archived' | 'none' | 'out_of_time'

/** The payout's transactions, going on from what was read before; null when the deadline came first. */
async function listTxns(stripe: ReportStripe, job: ReportJob, deadlineMs: number): Promise<BalanceTxnLike[] | null> {
  const options = connectedAccountOptions(job.connection.stripe_account_id!)
  try {
    return await listAll<BalanceTxnLike>(
      (startingAfter, bounds) =>
        stripe.balanceTransactions.list(
          {
            payout: job.payout.id,
            limit: PAGE_SIZE,
            expand: ['data.source'],
            ...(startingAfter ? { starting_after: startingAfter } : {}),
          },
          { ...options, ...bounds },
        ),
      deadlineMs,
      job.txnsRead,
    )
  } catch (err) {
    if (ranOutOfTime(err)) return null
    throw err
  }
}

/** The payout's report onto its row: 'archived' when it was archived and pinned. */
async function archiveReport(
  supabase: SupabaseClient,
  stripe: ReportStripe,
  job: ReportJob,
  deadlineMs: number,
  log: Logger,
): Promise<ReportOutcome> {
  const { connection, row, payout, company } = job
  const companyId = connection.company_id
  const name = payoutReportFilename(payout)
  // Archived before, and the row holds none: a person took it off. Once per
  // payout, so it never comes back on its own.
  const { data: archived, error } = await supabase
    .from('document_attachments')
    .select('id')
    .eq('company_id', companyId)
    .eq('file_name', name)
    .limit(1)
  if (error) throw new Error(`archived report read failed: ${error.message}`)
  if ((archived ?? []).length > 0) return 'none'

  const txns = await listTxns(stripe, job, deadlineMs)
  if (!txns) return 'out_of_time'
  const model = buildPayoutReport(payout, txns, connection.display_name ?? connection.stripe_account_id!)
  if (!model) {
    log.warn('stripe payout has no report: its transactions do not add up to it', {
      connectionId: connection.id,
      payoutId: payout.id,
      listed: txns.length,
    })
    return 'none'
  }
  const document = await uploadDocument(
    supabase,
    connection.user_id,
    companyId,
    {
      name,
      buffer: await renderPayoutReportPdf({ model, company, generatedAt: todayIsoStockholm() }),
      type: 'application/pdf',
    },
    { upload_source: 'system', extractionOwner: 'none' },
  )
  // Pinned only where nothing is: a person may have put their own there since.
  // The report then stays in the archive for them, pinned to nothing.
  const { data: pinned, error: pinError } = await supabase
    .from('transactions')
    .update({ document_id: document.id })
    .eq('id', row.id)
    .eq('company_id', companyId)
    .is('document_id', null)
    .select('id')
  if (pinError) {
    // Left in the archive it would read as one a person took off the row (above), and never be tried again.
    await deleteDocument(supabase, companyId, document.id)
    throw new Error(`report ${document.id} could not be pinned: ${pinError.message}`)
  }
  return (pinned ?? []).length > 0 ? 'archived' : 'none'
}

/** archiveReport for one payout of many: its failure is its own, so the rest go on, and it is tried the next night. */
async function tryReport(
  supabase: SupabaseClient,
  stripe: ReportStripe,
  job: ReportJob,
  deadlineMs: number,
  log: Logger,
): Promise<ReportOutcome> {
  try {
    return await archiveReport(supabase, stripe, job, deadlineMs, log)
  } catch (err) {
    log.error('stripe payout report could not be archived', err as Error, {
      connectionId: job.connection.id,
      companyId: job.connection.company_id,
      payoutId: job.payout.id,
    })
    return 'none'
  }
}

/**
 * The archived reports onto the verifikat of rows that were linked after the
 * report came (the matcher carries no underlag) or booked before it did. A
 * row paired with a verifikat that stood already carries it only when its
 * amount tells it from every payout near it: the report cannot be taken off a
 * verifikat again, and a payout of the same amount may be the one it books.
 */
async function carryOntoVerifikat(supabase: SupabaseClient, companyId: string): Promise<void> {
  const waiting = await fetchAllRows<{ id: string }>(({ from, to }) =>
    supabase
      .from('document_attachments')
      .select('id')
      .eq('company_id', companyId)
      .eq('upload_source', 'system')
      .eq('is_current_version', true)
      .is('journal_entry_id', null)
      .like('file_name', `${PAYOUT_REPORT_NAME}%`)
      .order('id', { ascending: true })
      .range(from, to),
  )
  const reported = await readInSlices<PayoutAmountRow & Pick<PayoutRow, 'journal_entry_id'> & { reconciliation_method: string | null }>(
    waiting.map((doc) => doc.id),
    (slice) =>
      supabase
        .from('transactions')
        .select('id, date, amount, currency, journal_entry_id, reconciliation_method')
        .eq('company_id', companyId)
        .in('document_id', slice),
  )
  if (reported.error) throw new Error(`reported rows read failed: ${reported.error.message}`)
  const entryOf = await verifikatOf(supabase, companyId, reported.data)
  const rows = reported.data.filter((row) => entryOf.has(row.id))
  if (rows.length === 0) return

  const open = await verifikatWithoutUnderlag(supabase, companyId, entryOf.values())
  const days = rows.map((row) => row.date).sort()
  const payouts = await fetchAllRows<PayoutAmountRow>(({ from, to }) =>
    supabase
      .from('transactions')
      .select('id, date, amount, currency')
      .eq('company_id', companyId)
      .eq('import_source', STRIPE_IMPORT_SOURCE)
      .eq('transaction_method', PAYOUT_METHOD)
      .gte('date', addDaysIso(days[0], -TWIN_DAYS))
      .lte('date', addDaysIso(days[days.length - 1], TWIN_DAYS))
      .order('id', { ascending: true })
      .range(from, to),
  )
  for (const row of rows) {
    const entryId = entryOf.get(row.id)!
    if (!open.has(entryId)) continue
    if (row.reconciliation_method && payouts.some((other) => isTwin(row, other))) continue
    await propagateUnderlagForBookedTransaction(supabase, companyId, row.id, entryId)
  }
}

/** Another payout the matcher could have taken for this one. */
function isTwin(row: PayoutAmountRow, other: PayoutAmountRow): boolean {
  return (
    other.id !== row.id
    && other.currency === row.currency
    // The matcher's own tolerance on the amount (bank-reconciliation.ts).
    && Math.abs(other.amount - row.amount) <= 0.011
    && other.date >= addDaysIso(row.date, -TWIN_DAYS)
    && other.date <= addDaysIso(row.date, TWIN_DAYS)
  )
}

/** One connection's missing reports; how many were archived. A payout that needs longer than its share is put in `waiting`. */
async function archiveForConnection(
  supabase: SupabaseClient,
  stripe: ReportStripe,
  connection: StripeConnection,
  deadlineMs: number,
  waiting: ReportJob[],
  log: Logger,
): Promise<number> {
  const rows = await rowsWithoutReport(supabase, connection)
  if (rows.length === 0) return 0
  if (!(await hasCapability(supabase, connection.company_id, CAPABILITY.stripe_payments))) return 0

  const options = connectedAccountOptions(connection.stripe_account_id!)
  // A row is dated on the Swedish day of the payout's balance transaction,
  // which Stripe makes when it makes the payout: two days' margin.
  const oldest = rows.reduce((day, row) => (row.date < day ? row.date : day), rows[0].date)
  const since = Math.floor(stockholmWallTimeToUtc(addDaysIso(oldest, -2), '00:00').getTime() / 1000)
  const payouts = await listAll<Stripe.Payout>(
    (startingAfter, bounds) =>
      stripe.payouts.list(
        { created: { gte: since }, limit: PAGE_SIZE, ...(startingAfter ? { starting_after: startingAfter } : {}) },
        { ...options, ...bounds },
      ),
    deadlineMs,
  )
  if (!payouts) return 0
  const payoutOf = new Map<string, Stripe.Payout>()
  for (const payout of payouts) {
    const txn = payout.balance_transaction
    if (!txn || !hasReport(payout)) continue
    payoutOf.set(stripeExternalId(connection.stripe_account_id!, typeof txn === 'string' ? txn : txn.id), payout)
  }

  const { data: company, error: companyError } = await supabase
    .from('company_settings')
    .select('company_name, org_number')
    .eq('company_id', connection.company_id)
    .maybeSingle()
  if (companyError) throw new Error(`company read failed: ${companyError.message}`)
  let count = 0
  for (const row of rows) {
    const payout = payoutOf.get(row.external_id)
    if (!payout) continue
    if (Date.now() >= deadlineMs) break
    const job: ReportJob = { connection, row, payout, company: (company ?? {}) as OrderUnderlagCompany, txnsRead: [] }
    const outcome = await tryReport(supabase, stripe, job, Math.min(deadlineMs, Date.now() + PAYOUT_SHARE_MS), log)
    if (outcome === 'archived') count += 1
    if (outcome === 'out_of_time') waiting.push(job)
  }
  return count
}

/**
 * The payouts that needed longer than their share, once every connection has
 * had its turn. One at a time, each with all that is left of the run: split
 * between them, several large ones would each get too little every night. The
 * night decides who is first, so one that is never done keeps the others
 * waiting some nights, never all. How many were archived.
 */
async function archiveWaiting(
  supabase: SupabaseClient,
  stripe: ReportStripe,
  waiting: ReadonlyArray<ReportJob>,
  deadlineMs: number,
  log: Logger,
): Promise<number> {
  const first = Math.floor(Date.now() / 86_400_000) % Math.max(waiting.length, 1)
  let count = 0
  for (const job of [...waiting.slice(first), ...waiting.slice(0, first)]) {
    const { connection } = job
    const outcome = await tryReport(supabase, stripe, job, deadlineMs, log)
    if (outcome === 'out_of_time') {
      log.warn('stripe payout has no report tonight: its transactions could not be listed in time', {
        connectionId: connection.id,
        payoutId: job.payout.id,
        listed: job.txnsRead.length,
      })
    }
    // Done with tonight: a large payout's transactions are not held while the next one is read.
    job.txnsRead = []
    if (outcome !== 'archived') continue
    count += 1
    try {
      if (Date.now() < deadlineMs) await carryOntoVerifikat(supabase, connection.company_id)
    } catch (err) {
      log.error('stripe payout report could not be put on its verifikat', err as Error, {
        connectionId: connection.id,
        companyId: connection.company_id,
      })
    }
  }
  return count
}

/**
 * Archive the reports the nightly-synced connections' payout rows still lack,
 * until `deadlineMs` (epoch ms). Never throws: the sync it runs after is done.
 */
export async function archiveStripePayoutReports(
  supabase: SupabaseClient,
  stripe: ReportStripe,
  deadlineMs: number,
  log: Logger,
): Promise<void> {
  let archived = 0
  const waiting: ReportJob[] = []
  try {
    const connections = await fetchAllRows<StripeConnection>(({ from, to }) =>
      supabase
        .from('stripe_connections')
        .select('*')
        .eq('status', 'active')
        .eq('transaction_sync_enabled', true)
        .order('id', { ascending: true })
        .range(from, to),
    )
    for (const connection of connections) {
      if (Date.now() >= deadlineMs) {
        log.info('time budget reached; the remaining payout reports wait for the next run', { archived })
        break
      }
      if (!connection.stripe_account_id) continue
      try {
        archived += await archiveForConnection(
          supabase,
          stripe,
          connection,
          Math.min(deadlineMs, Date.now() + CONNECTION_SHARE_MS),
          waiting,
          log,
        )
        if (Date.now() < deadlineMs) await carryOntoVerifikat(supabase, connection.company_id)
      } catch (err) {
        log.error('stripe payout reports failed for connection', err as Error, {
          connectionId: connection.id,
          companyId: connection.company_id,
        })
      }
    }
    archived += await archiveWaiting(supabase, stripe, waiting, deadlineMs, log)
    log.info('stripe payout reports done', { connections: connections.length, archived })
  } catch (err) {
    log.error('stripe payout reports failed', err as Error, { archived })
  }
}
