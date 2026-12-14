import type { SupabaseClient } from '@supabase/supabase-js'
import type { SpendAckResult, SpendExpense } from '@accounted/connect-contract'
import { SPEND_ACK_MAX, SPEND_EXPENSES_PAGE_MAX } from '@accounted/connect-contract'
import { checkPeriodLock } from '@/lib/api/v1/check-period-lock'
import { isStandardBASAccount } from '@/lib/bookkeeping/bas-reference'
import { liveEntryOf } from '@/lib/core/bookkeeping/correction-chain'
import { DimensionValidationError } from '@/lib/bookkeeping/dimension-errors'
import { validateEntryDimensions } from '@/lib/bookkeeping/dimension-resolver'
import { connectionFailureHealth, type ConnectionFailurePolicy } from '@/lib/connect/instance/failure-health'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { getCanonicalAppOrigin } from '@/lib/domains/trusted-app-origin'
import type { SafeFetchDeps } from '@/lib/http/safe-fetch'
import type { Logger } from '@/lib/logger'
import { canonicalJson } from '@/lib/operations/preview-token'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import {
  SPEND_ACTION_REQUIRED_CODES,
  SpendConnectError,
  acknowledgeSpendExpenses,
  fetchSpendExpenses,
  sendSpendMasterData,
  type SpendConnectDeps,
} from './connect-client'
import { evaluateSpendExpense, type SpendEvaluation, type SpendEvaluationContext } from './evaluate'
import { linkLateSpendReceipts, spendItemTakesLink } from './link-entry'
import { buildSpendMasterData, loadSpendCompanyContext, type SpendCompanyContext } from './master-data'
import { receiptRejectionSv, storeSpendReceipts } from './receipts'
import { resolveSpendSettings, type SpendSettings } from './settings'
import { SPEND_CONNECTION_SERVER_COLUMNS, type SpendConnectionServerRow, type SpendExpenseModel } from './types'

/**
 * Receive a connection's expenses from Connect and store them.
 *
 * A run holds the connection's lease, so the cron and a person pressing
 * "Hämta nu" never take the same expenses at once. Per run:
 *
 *   1. the coding vocabulary (accounts, VAT codes, dimensions) goes to
 *      Connect when it changed, or once a day, so the provider offers the
 *      company's own codes;
 *   2. waiting expenses are pulled page by page, oldest first. Each is
 *      stored (a new row, or the unbooked row updated), checked
 *      (lib/spend/evaluate.ts), its receipts archived, and answered:
 *      received, or rejected with the Swedish reason the provider shows.
 *      An expense whose receipt could not be downloaded right now is left
 *      unanswered and comes back on the next run with a fresh link; the
 *      run reads past it with Connect's cursor, so a page of such expenses
 *      never holds back the ones behind it.
 *
 * A booked expense is never rewritten: a different answer for it only marks
 * it changed_after_booking for a person to look at. Nothing is booked here.
 *
 * Writes use the service role: members only read these tables.
 */

const LEASE_MS = 5 * 60 * 1000
/**
 * Past the caller's deadline, the expenses of a page already read still get
 * this long to be stored and answered; the rest are answered next run.
 */
const PAGE_GRACE_MS = 60 * 1000
/** The provider gives an export an hour; Connect answers for us after 45 minutes. Poll well inside that. */
const POLL_INTERVAL_MS = 5 * 60 * 1000
const MASTER_DATA_REFRESH_MS = 24 * 60 * 60 * 1000
const MAX_PAGES = 4
/** How a failed run backs off, and after how many failures in a row a transient problem needs a person. */
const FAILURE_POLICY: ConnectionFailurePolicy = {
  backoffBaseMs: 5 * 60 * 1000,
  backoffMaxMs: 6 * 60 * 60 * 1000,
  actionRequiredRetryMs: 6 * 60 * 60 * 1000,
  failuresUntilAction: 12,
  actionRequiredCodes: SPEND_ACTION_REQUIRED_CODES,
  rateLimitedCodes: new Set(['CONNECTOR_SPEND_PROVIDER_RATE_LIMITED', 'CONNECTOR_RATE_LIMITED']),
}

export type SpendSyncStatus = 'synced' | 'locked' | 'inactive' | 'failed'

export interface SpendSyncResult {
  connectionId: string
  status: SpendSyncStatus
  /** Expenses answered as received in this run. */
  received: number
  /** Expenses answered as rejected in this run. */
  rejected: number
  /** Expenses left unanswered until a receipt downloads. */
  deferred: number
  /** Booked expenses the provider sent again with another answer. */
  changedAfterBooking: number
  masterData: 'sent' | 'unchanged' | 'failed'
  errorCode?: string
  retryable?: boolean
  /** The caller's deadline stopped the run before its pages were read; the next run reads the rest. */
  stoppedEarly?: boolean
}

export interface SpendSyncOptions {
  now?: Date
  log: Logger
  connect?: SpendConnectDeps
  receipts?: SafeFetchDeps
  maxPages?: number
  /**
   * Absolute deadline (epoch ms) from the cron's time budget, checked before
   * each page is read: one page can wait 65 s at Connect and a run is up to
   * MAX_PAGES of them, so a budget checked only between connections lets one
   * started near its end run past the cron's maxDuration. The expenses of a
   * page already read stop at PAGE_GRACE_MS past it. A stopped run answers
   * what it stored and releases the lease.
   */
  deadlineMs?: number
}

/**
 * The run's hold on a connection. `until` is the lease_until it wrote, and
 * the token: renewing and releasing apply only while the row still holds it,
 * so a run that outlived its lease never clears the next run's lease, and
 * stops before it answers anything under it.
 */
interface Lease {
  connectionId: string
  until: string
  renewedAt: number
}

async function claimLease(
  admin: SupabaseClient,
  connectionId: string,
  now: Date,
): Promise<{ connection: SpendConnectionServerRow; lease: Lease } | null> {
  const until = new Date(now.getTime() + LEASE_MS).toISOString()
  const { data, error } = await admin
    .from('spend_connections')
    .update({ lease_until: until })
    .eq('id', connectionId)
    .eq('status', 'active')
    .lt('lease_until', now.toISOString())
    .select(SPEND_CONNECTION_SERVER_COLUMNS)
  if (error) throw new Error(`spend lease claim failed: ${error.message}`)
  const connection = ((data ?? [])[0] as unknown as SpendConnectionServerRow | undefined) ?? null
  return connection ? { connection, lease: { connectionId, until, renewedAt: now.getTime() } } : null
}

/**
 * Keep the lease: extend it while the row still holds this run's token.
 * False when another run holds the connection now. Without `force` it writes
 * only once half the lease has passed since the last renewal.
 */
async function holdLease(admin: SupabaseClient, lease: Lease, clock: () => number, force: boolean): Promise<boolean> {
  const at = clock()
  if (!force && at - lease.renewedAt < LEASE_MS / 2) return true
  const until = new Date(at + LEASE_MS).toISOString()
  const { data, error } = await admin
    .from('spend_connections')
    .update({ lease_until: until })
    .eq('id', lease.connectionId)
    .eq('lease_until', lease.until)
    .select('id')
  if (error) throw new Error(`spend lease renewal failed: ${error.message}`)
  if (!data || data.length === 0) return false
  lease.until = until
  lease.renewedAt = at
  return true
}

/** Thrown inside a run that found another run holding its connection: it stops and leaves the row to that run. */
class SpendLeaseLost extends Error {
  readonly name = 'SpendLeaseLost'
}

/**
 * Which accounts the engine can book on: an active chart account, or a
 * standard BAS account the chart does not hold yet (the engine seeds it on
 * first use). A deactivated account never is: the engine never reactivates.
 */
export async function loadBookableAccounts(admin: SupabaseClient, companyId: string): Promise<(account: string) => boolean> {
  const rows = await fetchAllRows<{ account_number: string; is_active: boolean }>(({ from, to }) =>
    admin
      .from('chart_of_accounts')
      .select('account_number, is_active')
      .eq('company_id', companyId)
      .order('account_number', { ascending: true })
      .range(from, to),
  )
  const active = new Set(rows.filter((r) => r.is_active).map((r) => r.account_number))
  const inactive = new Set(rows.filter((r) => !r.is_active).map((r) => r.account_number))
  return (account: string) => active.has(account) || (!inactive.has(account) && isStandardBASAccount(account))
}

/** The context evaluateSpendExpense needs for one expense: the period of its date and its dimension codes. */
export async function evaluationContextFor(
  admin: SupabaseClient,
  companyId: string,
  expense: SpendExpenseModel,
  base: {
    isBookableAccount: (account: string) => boolean
    company: SpendCompanyContext
    settings: SpendSettings
    providerName: string
    periodCache?: Map<string, { locked: boolean; hasFiscalPeriod: boolean }>
  },
): Promise<SpendEvaluationContext> {
  let period = base.periodCache?.get(expense.date)
  if (!period) {
    const verdict = await checkPeriodLock(admin, companyId, expense.date)
    period = { locked: verdict.locked, hasFiscalPeriod: verdict.reason !== 'no_fiscal_period' }
    base.periodCache?.set(expense.date, period)
  }
  let dimensionProblem: SpendEvaluationContext['dimensionProblem'] = null
  if (base.company.dimensionsEnabled && expense.lines.some((line) => Object.keys(line.dimensions).length > 0)) {
    try {
      await validateEntryDimensions(admin, companyId, expense.lines.map((line) => ({ dimensions: line.dimensions })))
    } catch (err) {
      if (!(err instanceof DimensionValidationError)) throw err
      const issue = err.issues[0]
      dimensionProblem = { dimension: issue?.dimension_name ?? `Dimension ${issue?.sie_dim_no ?? ''}`.trim(), value: issue?.code ?? '' }
    }
  }
  return {
    isBookableAccount: base.isBookableAccount,
    vatRegistered: base.company.vatRegistered,
    settings: base.settings,
    providerName: base.providerName,
    period,
    dimensionProblem,
  }
}

function modelOf(expense: SpendExpense): SpendExpenseModel {
  const { raw: _raw, exportRef: _exportRef, ...model } = expense
  return model
}

/**
 * Who an answer is for: the expense, and the export of it this run read when
 * Connect named one, so a late answer never stands for a re-export.
 */
function answerTo(expense: SpendExpense): Pick<SpendAckResult, 'externalId' | 'exportRef'> {
  return expense.exportRef ? { externalId: expense.externalId, exportRef: expense.exportRef } : { externalId: expense.externalId }
}

/** Where a person finds an expense in this installation, for the provider's link back. */
export function spendItemUrl(itemId: string): string {
  return `${getCanonicalAppOrigin()}/kortkop?item=${itemId}`
}

type StoredOutcome =
  | { kind: 'answer'; result: SpendAckResult; itemId: string; changedAfterBooking: boolean }
  | { kind: 'deferred'; itemId: string }

interface StoreContext {
  connection: SpendConnectionServerRow
  company: SpendCompanyContext
  settings: SpendSettings
  isBookableAccount: (account: string) => boolean
  periodCache: Map<string, { locked: boolean; hasFiscalPeriod: boolean }>
  now: Date
  receipts?: SafeFetchDeps
  log?: Logger
}

/**
 * What a later export's receipts did for an expense booked without one:
 * taken (the underlag of the verifikat that books it, or kept for the one
 * it is linked to next), flagged (kept on the expense, which a person looks
 * at: no verifikat took them), none (nothing stored: the caller flags the
 * export), deferred (a download, a read or a link write failed: the next
 * delivery tries again), or
 * moved (the link changed under the write: read the expense again).
 */
type LateReceipts = 'none' | 'taken' | 'flagged' | 'deferred' | 'moved'

/**
 * Receipts a later export brings to an expense booked without one, when
 * nothing else in the export changed: reverse charge booked by hand before
 * its receipt came, then linked in Kortköp. They are stored with the expense
 * and made the underlag of the verifikat that books it now: the one its
 * link names, or the rättelse that took that one's place (liveEntryOf),
 * which adds underlag and changes nothing booked (spend_items_freeze_booked
 * lets a booked expense without receipts take them). The system made that
 * link, not a person: system_derived (linkLateSpendReceipts). An expense a
 * plain storno released keeps them for the verifikat it is linked to next,
 * which takes them (lib/spend/link-entry.ts). When no verifikat took them,
 * because the verifikat cannot take underlag now (a locked period), a
 * receipt is another verifikat's, or nothing stands that books the expense
 * and it may take no link either, they stay on the expense and it is flagged
 * changed_after_booking for a person.
 *
 * The receipts are linked first and the expense records them, with the
 * answer it took and the flag, in one update after: a run that stops in
 * between leaves the answer untaken, and the next delivery links them again
 * (one the verifikat already holds is left as it is). Nothing is stored for
 * a receipt that cannot be downloaded, and nothing is recorded when a read
 * or a link write fails: the expense stays unanswered and the next delivery
 * tries again. Only a rule flags it.
 */
async function addLateReceipts(
  admin: SupabaseClient,
  row: { id: string; journal_entry_id: string | null },
  expense: SpendExpense,
  ctx: StoreContext,
): Promise<LateReceipts> {
  const { connection } = ctx
  if (!connection.created_by) return 'none'
  let target: string | null = null
  if (row.journal_entry_id) {
    const { data: entry, error: entryError } = await admin
      .from('journal_entries')
      .select('status')
      .eq('id', row.journal_entry_id)
      .eq('company_id', connection.company_id)
      .maybeSingle()
    if (entryError) throw new Error(`spend item late receipts verifikat read failed: ${entryError.message}`)
    const status = (entry as { status?: string } | null)?.status
    // Only a committed booking: one in flight was made from what it read.
    if (status !== 'posted' && status !== 'reversed') return 'none'
    const live = await liveEntryOf(admin, connection.company_id, row.journal_entry_id)
    target = 'id' in live ? live.id : null
  }
  const stored = await storeSpendReceipts(
    admin,
    { companyId: connection.company_id, userId: connection.created_by, itemId: row.id, files: expense.files },
    ctx.receipts,
  )
  if (!stored.ok) return stored.permanent ? 'none' : 'deferred'
  const outcome = target
    ? await linkLateSpendReceipts(
        admin,
        connection.company_id,
        { itemId: row.id, entryId: target, documentIds: stored.documentIds, userId: connection.created_by },
        ctx.log,
      )
    : await spendItemTakesLink(admin, connection.company_id, row.id, ctx.log)
  // A read or a write that failed decides nothing: the export stays
  // unanswered and is taken again next run, its receipts found stored and
  // the links made so far found in place. Only a rule flags the expense.
  if (outcome === 'failed') return 'deferred'
  const taken = outcome === 'taken'
  const update = admin
    .from('spend_items')
    .update({
      document_ids: stored.documentIds,
      latest_raw_sha256: expense.raw.sha256,
      latest_received_at: ctx.now.toISOString(),
      ...(taken ? {} : { changed_after_booking: true }),
    })
    .eq('id', row.id)
  const { data: updated, error } = await (row.journal_entry_id
    ? update.eq('journal_entry_id', row.journal_entry_id)
    : update.is('journal_entry_id', null)
  ).select('id')
  if (error) throw new Error(`spend item late receipts failed: ${error.message}`)
  // The link moved since the read (a person linked the expense meanwhile):
  // the caller reads the expense again and decides from the link it has now.
  if (!updated || updated.length === 0) return 'moved'
  return taken ? 'taken' : 'flagged'
}

/**
 * Booked though no link names a verifikat, as spend_items_freeze_booked
 * reads it: a verifikat its link was released from is recorded, or a
 * Kortköp verifikat of its own stands or is being booked (any but a
 * cancelled draft). Its answer is then the underlag of that verifikat.
 */
async function bookedWithoutLink(
  admin: SupabaseClient,
  companyId: string,
  row: { id: string; released_entry_ids: string[] | null },
): Promise<boolean> {
  if ((row.released_entry_ids ?? []).length > 0) return true
  const { data, error } = await admin
    .from('journal_entries')
    .select('id')
    .eq('company_id', companyId)
    .eq('source_type', 'spend_item')
    .eq('source_id', row.id)
    .neq('status', 'cancelled')
    .limit(1)
  if (error) throw new Error(`spend item booking read failed: ${error.message}`)
  return (data ?? []).length > 0
}

/**
 * Whether two exports of an expense differ in anything but their receipts:
 * the files, the export's batch and the provider's open issues (a missing
 * receipt is one) leave what was booked as it was.
 */
function differsApartFromReceipts(stored: unknown, model: SpendExpenseModel): boolean {
  const strip = (value: unknown) => {
    if (!value || typeof value !== 'object') return value
    const { files: _files, batchRef: _batchRef, issues: _issues, ...rest } = value as Record<string, unknown>
    return rest
  }
  return canonicalJson(strip(stored)) !== canonicalJson(strip(model))
}

function rejectionAnswer(expense: SpendExpense, evaluation: SpendEvaluation): SpendAckResult {
  return {
    ...answerTo(expense),
    outcome: 'rejected',
    reasonCode: evaluation.rejection!.code,
    reasonSv: evaluation.rejection!.reasonSv,
  }
}

/** Store one expense and decide its answer. Never rewrites a booked expense. */
export async function storeSpendExpense(admin: SupabaseClient, expense: SpendExpense, ctx: StoreContext): Promise<StoredOutcome> {
  const { connection } = ctx
  const { data: existing, error: readError } = await admin
    .from('spend_items')
    .select('id, journal_entry_id, released_entry_ids, raw_sha256, receive_count, changed_after_booking, latest_raw_sha256, document_ids, ack_outcome, status, expense')
    .eq('company_id', connection.company_id)
    .eq('provider', connection.provider)
    .eq('external_id', expense.externalId)
    .maybeSingle()
  if (readError) throw new Error(`spend item read failed: ${readError.message}`)
  const row = existing as {
    id: string
    journal_entry_id: string | null
    released_entry_ids: string[] | null
    raw_sha256: string
    receive_count: number
    changed_after_booking: boolean
    latest_raw_sha256: string | null
    document_ids: string[] | null
    ack_outcome: string | null
    status: string
    expense: unknown
  } | null

  const received = (itemId: string, changedAfterBooking = false): StoredOutcome => ({
    kind: 'answer',
    itemId,
    changedAfterBooking,
    result: { ...answerTo(expense), outcome: 'received', ledgerRef: itemId, ledgerUrl: spendItemUrl(itemId) },
  })

  // A booked expense keeps what it was booked from; a different answer is a
  // flag. Receipts it was booked without are the one thing it takes, and
  // only from an export that changed nothing else.
  if (row && (row.journal_entry_id || (await bookedWithoutLink(admin, connection.company_id, row)))) {
    // The answer it was booked from, or a later one already taken and sent
    // again (a lost reply, a mark that failed): only when it came is new.
    if (expense.raw.sha256 === row.raw_sha256 || expense.raw.sha256 === row.latest_raw_sha256) {
      const { error } = await admin.from('spend_items').update({ latest_received_at: ctx.now.toISOString() }).eq('id', row.id)
      if (error) throw new Error(`spend booked item flag failed: ${error.message}`)
      return received(row.id)
    }
    if ((row.document_ids ?? []).length === 0 && expense.files.length > 0 && !differsApartFromReceipts(row.expense, modelOf(expense))) {
      const late = await addLateReceipts(admin, row, expense, ctx)
      if (late === 'deferred') return { kind: 'deferred', itemId: row.id }
      if (late === 'moved') return storeSpendExpense(admin, expense, ctx)
      if (late !== 'none') return received(row.id, late === 'flagged')
    }
    // Anything else changed: a person compares, and nothing of it is taken.
    const { error } = await admin
      .from('spend_items')
      .update({ latest_received_at: ctx.now.toISOString(), changed_after_booking: true, latest_raw_sha256: expense.raw.sha256 })
      .eq('id', row.id)
    if (error) throw new Error(`spend booked item flag failed: ${error.message}`)
    return received(row.id, true)
  }

  const model = modelOf(expense)
  const evaluation = evaluateSpendExpense(
    model,
    await evaluationContextFor(admin, connection.company_id, model, {
      isBookableAccount: ctx.isBookableAccount,
      company: ctx.company,
      settings: ctx.settings,
      providerName: connection.provider_name,
      periodCache: ctx.periodCache,
    }),
  )
  const receivedAt = ctx.now.toISOString()
  // The expense's columns are written out in both statements below (not
  // built once and spread) so the schema guard checks every column name.
  let itemId: string
  if (row) {
    const { data: updated, error } = await admin
      .from('spend_items')
      .update({
        connection_id: connection.id,
        batch_ref: expense.batchRef,
        kind: expense.kind,
        expense_date: expense.date,
        currency: expense.currency,
        amount: expense.amount,
        merchant_name: expense.merchant?.name ?? null,
        person_name: expense.person?.name ?? null,
        status: evaluation.status,
        reasons: evaluation.reasons,
        expense: model,
        raw_body: expense.raw.body,
        raw_content_type: expense.raw.contentType,
        raw_sha256: expense.raw.sha256,
        received_at: receivedAt,
        receive_count: row.receive_count + 1,
        // A different answer brings its own receipts; the same one keeps those already stored.
        document_ids: row.raw_sha256 !== expense.raw.sha256 ? [] : (row.document_ids ?? []),
        ack_outcome: null,
        acknowledged_at: null,
      })
      .eq('id', row.id)
      .is('journal_entry_id', null)
      .select('id')
    if (error) throw new Error(`spend item update failed: ${error.message}`)
    // A booking claimed the row a moment ago: this answer becomes a flag on it.
    if (!updated || updated.length === 0) return storeSpendExpense(admin, expense, ctx)
    itemId = row.id
  } else {
    const { data: inserted, error: insertError } = await admin
      .from('spend_items')
      .insert({
        company_id: connection.company_id,
        connection_id: connection.id,
        provider: connection.provider,
        external_id: expense.externalId,
        batch_ref: expense.batchRef,
        kind: expense.kind,
        expense_date: expense.date,
        currency: expense.currency,
        amount: expense.amount,
        merchant_name: expense.merchant?.name ?? null,
        person_name: expense.person?.name ?? null,
        status: evaluation.status,
        reasons: evaluation.reasons,
        expense: model,
        raw_body: expense.raw.body,
        raw_content_type: expense.raw.contentType,
        raw_sha256: expense.raw.sha256,
        received_at: receivedAt,
        receive_count: 1,
      })
      .select('id')
      .single()
    if (insertError) {
      // A concurrent run stored the expense first: store over it instead.
      if (insertError.code === '23505') return storeSpendExpense(admin, expense, ctx)
      throw new Error(`spend item insert failed: ${insertError.message}`)
    }
    itemId = (inserted as { id: string }).id
  }

  if (evaluation.status === 'rejected') return { kind: 'answer', itemId, changedAfterBooking: false, result: rejectionAnswer(expense, evaluation) }
  if (expense.files.length === 0) return received(itemId)

  const unchangedFiles = row && row.raw_sha256 === expense.raw.sha256 && (row.document_ids ?? []).length === expense.files.length
  if (unchangedFiles) return received(itemId)
  if (!connection.created_by) {
    // Documents are stored under a person; without the one who connected,
    // nobody can hold them. Reconnecting sets a new owner. The expense is
    // rejected here too, so it never reads as ready while the provider has it back.
    const { error } = await admin
      .from('spend_items')
      .update({ status: 'rejected', reasons: [{ code: 'internal_error', params: {} }] })
      .eq('id', itemId)
      .is('journal_entry_id', null)
    if (error) throw new Error(`spend item owner rejection failed: ${error.message}`)
    return {
      kind: 'answer',
      itemId,
      changedAfterBooking: false,
      result: {
        ...answerTo(expense),
        outcome: 'rejected',
        reasonCode: 'internal_error',
        reasonSv: 'Accounted kan inte spara kvittot just nu. Koppla plattformen på nytt i Accounted och exportera igen.',
      },
    }
  }
  const stored = await storeSpendReceipts(
    admin,
    { companyId: connection.company_id, userId: connection.created_by, itemId, files: expense.files },
    ctx.receipts,
  )
  if (!stored.ok) {
    if (!stored.permanent) {
      // The receipts stored before the one that failed stay on the expense,
      // not loose in the archive; it stays unanswered, and the next delivery
      // stores the rest (the same file resolves to the same document).
      if (stored.documentIds.length > 0) {
        const { error } = await admin
          .from('spend_items')
          .update({ document_ids: stored.documentIds })
          .eq('id', itemId)
          .is('journal_entry_id', null)
          .eq('raw_sha256', expense.raw.sha256)
        if (error) throw new Error(`spend item partial documents failed: ${error.message}`)
      }
      return { kind: 'deferred', itemId }
    }
    const reasonSv = receiptRejectionSv(stored)
    // The receipts stored before the unusable one stay on the expense, not
    // loose in the archive; the same file in a new export is the same document.
    const { error } = await admin
      .from('spend_items')
      .update({
        status: 'rejected',
        reasons: [{ code: 'receipt_unusable', params: { file: stored.fileName, reason: stored.reason } }],
        document_ids: stored.documentIds,
      })
      .eq('id', itemId)
      .is('journal_entry_id', null)
    if (error) throw new Error(`spend item receipt rejection failed: ${error.message}`)
    return {
      kind: 'answer',
      itemId,
      changedAfterBooking: false,
      result: { ...answerTo(expense), outcome: 'rejected', reasonCode: 'receipt_unusable', reasonSv },
    }
  }
  const { error: docsError } = await admin
    .from('spend_items')
    .update({ document_ids: stored.documentIds })
    .eq('id', itemId)
    .is('journal_entry_id', null)
  if (docsError) throw new Error(`spend item documents failed: ${docsError.message}`)
  return received(itemId)
}

async function sendMasterDataIfDue(
  admin: SupabaseClient,
  connection: SpendConnectionServerRow,
  company: SpendCompanyContext,
  now: Date,
  options: SpendSyncOptions,
): Promise<'sent' | 'unchanged' | 'failed'> {
  const { body, sha256 } = await buildSpendMasterData(admin, connection.company_id, company)
  const sentAt = connection.master_data_sent_at ? new Date(connection.master_data_sent_at).getTime() : 0
  if (connection.master_data_sha256 === sha256 && now.getTime() - sentAt < MASTER_DATA_REFRESH_MS) return 'unchanged'
  try {
    await sendSpendMasterData(
      connection.company_id,
      connection.connection_handle!,
      { idempotencyKey: `${connection.id}:${sha256.slice(0, 40)}:${todayIsoStockholm(now)}`, ...body },
      options.connect,
    )
  } catch (err) {
    if (err instanceof SpendConnectError) {
      options.log.warn('spend master data send failed', { connectionId: connection.id, code: err.code })
      if (SPEND_ACTION_REQUIRED_CODES.has(err.code)) throw err
      return 'failed'
    }
    throw err
  }
  const { error } = await admin
    .from('spend_connections')
    .update({ master_data_sha256: sha256, master_data_sent_at: now.toISOString() })
    .eq('id', connection.id)
  if (error) options.log.error('spend master data mark failed', error, { connectionId: connection.id })
  return 'sent'
}

/**
 * Answer the stored expenses to Connect, a chunk at a time. Each chunk is
 * marked here first and answered after: a mark that fails stops the run
 * before Connect is told, so Connect offers the expenses again next run; an
 * answer whose reply is lost leaves them marked as what Connect was told.
 * Expenses Connect no longer held (it answered them itself at its deadline,
 * or never offered them) are unmarked again: they come back only when the
 * person exports them again. So are expenses whose answer named an export
 * that no longer waits (stale): the person exported them again since, and
 * Connect offers that export on a later page or run. Answers the ids Connect
 * did not take, so the run counts only what Connect took. Each chunk is
 * answered only while the run still holds the lease: another run may be
 * answering the same expenses.
 */
async function acknowledge(
  admin: SupabaseClient,
  connection: SpendConnectionServerRow,
  answers: Array<{ itemId: string; result: SpendAckResult }>,
  now: Date,
  options: SpendSyncOptions,
  holdLeaseNow: () => Promise<boolean>,
): Promise<Set<string>> {
  const unknownItems = new Set<string>()
  for (let i = 0; i < answers.length; i += SPEND_ACK_MAX) {
    const chunk = answers.slice(i, i + SPEND_ACK_MAX)
    if (!(await holdLeaseNow())) throw new SpendLeaseLost('another run holds the connection')
    for (const outcome of ['received', 'rejected'] as const) {
      const ids = chunk.filter((answer) => answer.result.outcome === outcome).map((answer) => answer.itemId)
      if (ids.length === 0) continue
      const { error } = await admin
        .from('spend_items')
        .update({ ack_outcome: outcome, acknowledged_at: now.toISOString() })
        .in('id', ids)
      if (error) throw new Error(`spend acknowledgement mark failed: ${error.message}`)
    }
    const response = await acknowledgeSpendExpenses(
      connection.company_id,
      connection.connection_handle!,
      chunk.map((answer) => answer.result),
      options.connect,
    )
    const stale = response.stale ?? []
    if (response.unknown.length > 0) {
      options.log.warn('spend acknowledgement named expenses Connect no longer holds', {
        connectionId: connection.id,
        unknown: response.unknown.length,
      })
    }
    if (stale.length > 0) {
      options.log.info('spend acknowledgement named exports that were exported again since; the new export is answered when it comes', {
        connectionId: connection.id,
        stale: stale.length,
      })
    }
    if (response.unknown.length > 0 || stale.length > 0) {
      const notTaken = new Set([...response.unknown, ...stale])
      const ids = chunk.filter((answer) => notTaken.has(answer.result.externalId)).map((answer) => answer.itemId)
      ids.forEach((id) => unknownItems.add(id))
      if (ids.length > 0) {
        const { error } = await admin
          .from('spend_items')
          .update({ ack_outcome: null, acknowledged_at: null })
          .in('id', ids)
          .is('journal_entry_id', null)
        if (error) throw new Error(`spend acknowledgement unmark failed: ${error.message}`)
      }
    }
  }
  return unknownItems
}

export async function syncSpendConnection(admin: SupabaseClient, connectionId: string, options: SpendSyncOptions): Promise<SpendSyncResult> {
  const now = options.now ?? new Date()
  // The time the run is at: a fixed `now` (tests) holds still, otherwise the wall clock.
  const clock = () => (options.now ? options.now.getTime() : Date.now())
  const log = options.log
  const result: SpendSyncResult = {
    connectionId,
    status: 'synced',
    received: 0,
    rejected: 0,
    deferred: 0,
    changedAfterBooking: 0,
    masterData: 'unchanged',
  }

  const claimed = await claimLease(admin, connectionId, now)
  if (!claimed) {
    const { data } = await admin.from('spend_connections').select('status').eq('id', connectionId).maybeSingle()
    return { ...result, status: (data as { status: string } | null)?.status === 'active' ? 'locked' : 'inactive' }
  }
  const { connection, lease } = claimed
  const keepLease = async (force: boolean) => {
    if (!(await holdLease(admin, lease, clock, force))) throw new SpendLeaseLost('another run holds the connection')
  }
  /** Every write that ends the run applies only while this run still holds the lease. */
  const release = (patch: Record<string, unknown>) =>
    admin
      .from('spend_connections')
      .update({ lease_until: new Date(0).toISOString(), ...patch })
      .eq('id', connectionId)
      .eq('lease_until', lease.until)
      .select('id')

  let failure: SpendConnectError | null = null
  let failedAt = now
  let pagesRead = 0
  try {
    if (!connection.connection_handle) {
      throw new SpendConnectError('The connection has no handle', { code: 'CONNECTOR_CONNECTION_NOT_OWNED', retryable: false })
    }
    const company = await loadSpendCompanyContext(admin, connection.company_id)
    result.masterData = await sendMasterDataIfDue(admin, connection, company, now, options)

    const settings = resolveSpendSettings(connection.settings)
    const isBookableAccount = await loadBookableAccounts(admin, connection.company_id)
    const periodCache = new Map<string, { locked: boolean; hasFiscalPeriod: boolean }>()
    const storeContext: StoreContext = { connection, company, settings, isBookableAccount, periodCache, now, receipts: options.receipts, log }

    const maxPages = options.maxPages ?? MAX_PAGES
    // Where the next page starts, as Connect named it: past the expenses of
    // the pages read, answered or left waiting for a receipt. Each run starts
    // at the oldest waiting expense, so those come back with fresh links.
    let cursor: string | null = null
    for (let page = 0; page < maxPages; page += 1) {
      if (options.deadlineMs !== undefined && Date.now() >= options.deadlineMs) {
        result.stoppedEarly = true
        log.info('spend sync stopped on the time budget; the rest is read next run', { connectionId, pagesRead })
        break
      }
      await keepLease(false)
      const answer = await fetchSpendExpenses(
        connection.company_id,
        connection.connection_handle,
        cursor ? { limit: SPEND_EXPENSES_PAGE_MAX, cursor } : { limit: SPEND_EXPENSES_PAGE_MAX },
        options.connect,
      )
      pagesRead += 1
      const answers: Array<{ itemId: string; result: SpendAckResult; changedAfterBooking: boolean }> = []
      for (const expense of answer.expenses) {
        // A page read just before the deadline still has receipts to store:
        // what is not stored by the grace is left unanswered for the next run.
        if (options.deadlineMs !== undefined && Date.now() >= options.deadlineMs + PAGE_GRACE_MS) {
          result.stoppedEarly = true
          log.info('spend sync stopped inside a page on the time budget; the rest is answered next run', { connectionId, pagesRead })
          break
        }
        await keepLease(false)
        const stored = await storeSpendExpense(admin, expense, storeContext)
        if (stored.kind === 'deferred') {
          result.deferred += 1
          continue
        }
        answers.push({ itemId: stored.itemId, result: stored.result, changedAfterBooking: stored.changedAfterBooking })
      }
      const unknown = answers.length > 0 ? await acknowledge(admin, connection, answers, now, options, () => holdLease(admin, lease, clock, true)) : new Set<string>()
      // Counted once Connect took the answer: one it no longer held is not received here.
      for (const answered of answers) {
        if (answered.changedAfterBooking) result.changedAfterBooking += 1
        if (unknown.has(answered.itemId)) continue
        if (answered.result.outcome === 'received') result.received += 1
        else result.rejected += 1
      }
      if (result.stoppedEarly) break
      if (!answer.more) break
      // The next page starts where this answer says and nowhere else: an
      // answer that names no cursor (an older service) is read on from the
      // oldest waiting expense, never from an earlier page's cursor.
      cursor = answer.nextCursor ?? null
      if (cursor) continue
      // Without a cursor a page of only deferred expenses would come back unchanged: wait for the next run.
      if (answers.length === 0) break
    }
  } catch (err) {
    if (err instanceof SpendLeaseLost) {
      // Another run claimed the connection after this one outlived its lease:
      // that run answers the expenses and writes the health; this one stops.
      log.warn('spend sync lost its lease to another run and stopped', { connectionId, pagesRead })
      return { ...result, status: 'locked', stoppedEarly: true }
    }
    if (!(err instanceof SpendConnectError)) {
      // Release the lease before the error leaves: the next run may retry.
      await release({})
      throw err
    }
    failure = err
    failedAt = new Date(clock())
  }

  if (!failure && result.stoppedEarly && pagesRead === 0) {
    // The deadline came before the first page: nothing was learned about the
    // connection, so only the lease is released. Its health, failure count
    // and last success stay what they were; writing "ok" here would clear a
    // connection that waits for a person without a single page read.
    const { error: releaseError } = await release({ next_run_at: new Date(now.getTime() + POLL_INTERVAL_MS).toISOString() })
    if (releaseError) log.error('spend connection release failed', releaseError, { connectionId })
    return result
  }

  // The retry wait starts when the failure came, not when the run started.
  const failed = failure ? connectionFailureHealth(connection.failures_in_row, failure, failedAt, FAILURE_POLICY) : null
  if (failure) {
    result.status = 'failed'
    result.errorCode = failure.code
    result.retryable = failure.retryable
    log.warn('spend sync failed', { connectionId, code: failure.code, status: failure.status, retryable: failure.retryable })
  }
  // The lease holder is the only writer of these columns, so the row read at the claim is current.
  const { data: released, error: releaseError } = await release({
    health: failed ? failed.health : 'ok',
    health_code: failed ? failed.health_code : null,
    failures_in_row: failed ? failed.failures_in_row : 0,
    last_error_code: failed ? failed.last_error_code : connection.last_error_code,
    last_error_at: failed ? failed.last_error_at : connection.last_error_at,
    last_success_at: failed ? connection.last_success_at : now.toISOString(),
    next_run_at: failed ? failed.next_run_at : new Date(now.getTime() + POLL_INTERVAL_MS).toISOString(),
  })
  if (releaseError) log.error('spend connection release failed', releaseError, { connectionId })
  else if (!released || released.length === 0) log.warn('spend sync outlived its lease; the run that holds it now writes the health', { connectionId })
  return result
}

/**
 * Re-evaluate every unbooked, received expense of a connection after its
 * settings changed: an expense that waited on an account may now be ready.
 * Rejected expenses are not touched: the provider already has them back,
 * and an export brings them here again.
 */
export async function reevaluateSpendItems(
  admin: SupabaseClient,
  connection: Pick<SpendConnectionServerRow, 'id' | 'company_id' | 'provider_name'>,
  settings: SpendSettings,
): Promise<number> {
  const rows = await fetchAllRows<{ id: string; expense: SpendExpenseModel; raw_sha256: string }>(({ from, to }) =>
    admin
      .from('spend_items')
      .select('id, expense, raw_sha256')
      .eq('connection_id', connection.id)
      .is('journal_entry_id', null)
      .in('status', ['ready', 'review'])
      .order('id', { ascending: true })
      .range(from, to),
  )
  if (rows.length === 0) return 0
  const company = await loadSpendCompanyContext(admin, connection.company_id)
  const isBookableAccount = await loadBookableAccounts(admin, connection.company_id)
  const periodCache = new Map<string, { locked: boolean; hasFiscalPeriod: boolean }>()
  let changed = 0
  for (const row of rows) {
    const evaluation = evaluateSpendExpense(
      row.expense,
      await evaluationContextFor(admin, connection.company_id, row.expense, {
        isBookableAccount,
        company,
        settings,
        providerName: connection.provider_name,
        periodCache,
      }),
    )
    // A setting never turns a received expense into a rejection here: the
    // provider already counts it as delivered, so it waits for a person.
    const status = evaluation.status === 'rejected' ? 'review' : evaluation.status
    // Only over the version evaluated: an export that replaced the expense
    // in between was evaluated by the sync that stored it. Only while it
    // still waits: a receipt the sync refused in between keeps the rejection.
    const { data: updated, error } = await admin
      .from('spend_items')
      .update({ status, reasons: evaluation.reasons })
      .eq('id', row.id)
      .is('journal_entry_id', null)
      .eq('raw_sha256', row.raw_sha256)
      .in('status', ['ready', 'review'])
      .select('id')
    if (error) throw new Error(`spend re-evaluation failed: ${error.message}`)
    if (updated && updated.length > 0) changed += 1
  }
  return changed
}
