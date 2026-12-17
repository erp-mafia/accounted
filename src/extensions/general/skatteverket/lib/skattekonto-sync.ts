import type { SupabaseClient } from '@supabase/supabase-js'
import type { ExtensionContext } from '@/lib/extensions/types'
import { eventBus } from '@/lib/events/bus'
import { createLogger } from '@/lib/logger'
import { addDaysIso, todayIsoStockholm } from '@/lib/dates/iso'
import { computeDedupKey, contentSignature } from '@/lib/skatteverket/skattekonto-dedup'
import { getEarliestFiscalPeriodStart } from '@/lib/core/bookkeeping/period-service'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { chunk } from '@/lib/utils'
import { ID_READ_CHUNK } from '@/lib/supabase/read-in-slices'
import { settleAgiTaxPayments } from './agi-tax-settlement'
import { refreshSkattekontoProposals } from './skattekonto-proposals'
import { getSkattekontoReconciliationStatus } from '@/lib/reconciliation/skattekonto-reconciliation'
import { SKATTEKONTO_ACCOUNT_KEY } from '@/lib/reconciliation/schemas'
import { ensureSkattekontoAccountDerived } from '@/lib/skatteverket/skattekonto-account'
import {
  KRONOFOGDEN_ROW_STATUS,
  isKronofogdenOnlyRow,
  isKronofogdenOnlyTransaction,
} from '@/lib/skatteverket/skattekonto-open-rows'
import {
  SKATTEKONTO_RECONCILIATION_LATEST_KEY,
  type SkattekontoReconciliationLatest,
} from '@/lib/reconciliation/skattekonto-latest'
import { getSaldo, getTransaktioner, isSkattekontoMissing } from './skattekonto-client'
import { SkatteverketAuthError, type SkvAuth } from './api-client'
import { auditUserIdFor } from './audit'
import { resolveRedovisare } from './declaration-prep'
import type {
  SkatteverketBookedTransaction,
  SkatteverketUpcomingTransaction,
  SkatteverketSaldoResponse,
  SkattekontoBalanceSnapshot,
  StoredSkattekontoTransaction,
} from '../types'

const log = createLogger('skattekonto-sync')

const BALANCE_SNAPSHOT_KEY = 'skattekonto_balance_snapshot'
const LAST_SYNCED_AT_KEY = 'skattekonto_last_synced_at'
const SKIPPED_ROWS_KEY = 'skattekonto_skipped_rows'
const UNAVAILABLE_KEY = 'skattekonto_unavailable'

/**
 * Why Skatteverket would not hand over the skattekonto on the last attempt,
 * when the answer was a state rather than a failure:
 *   no_account     : Skatteverket keeps no skattekonto for the org number
 *                    (yet): 404 / felkod 3. Newly formed companies.
 *   not_authorized : the consenting person lacks Skatteverket's
 *                    authorization for the company (403 felkod 6,
 *                    BEHORIGHET_SAKNAS).
 * Stored per company in extension_data and removed by the next successful
 * sync. The settings panel shows it and the hourly cron re-checks it on a
 * slower cadence instead of logging the same answer as an error every hour.
 */
export type SkattekontoUnavailableReason = 'no_account' | 'not_authorized'

export interface SkattekontoUnavailableState {
  reason: SkattekontoUnavailableReason
  /** First attempt that got this answer (kept while the reason is unchanged). */
  since: string
  /** Latest attempt that got this answer. */
  checkedAt: string
}

/** The unavailable reason an error from a skattekonto read stands for, or null for a real failure. */
export function skattekontoUnavailableReason(err: unknown): SkattekontoUnavailableReason | null {
  if (isSkattekontoMissing(err)) return 'no_account'
  if (err instanceof SkatteverketAuthError && err.code === 'BEHORIGHET_SAKNAS') return 'not_authorized'
  return null
}

/**
 * Record (or refresh) the unavailable state. Best effort: health bookkeeping
 * must never mask the answer the caller is about to rethrow.
 */
async function recordUnavailable(
  ctx: ExtensionContext,
  reason: SkattekontoUnavailableReason,
): Promise<void> {
  try {
    const previous = await ctx.settings.get<SkattekontoUnavailableState>(UNAVAILABLE_KEY)
    const now = new Date().toISOString()
    const state: SkattekontoUnavailableState = {
      reason,
      since: previous?.reason === reason && previous.since ? previous.since : now,
      checkedAt: now,
    }
    await ctx.settings.set(UNAVAILABLE_KEY, state)
  } catch (err) {
    log.warn('skattekonto unavailable state not recorded', {
      companyId: ctx.companyId,
      reason,
      message: err instanceof Error ? err.message : String(err),
    })
  }
}

/**
 * Cap the retained skipped-row trace: it mirrors the CURRENT sync response
 * (overwritten every run), so the cap only guards against a pathological
 * payload, not against growth over time.
 */
const MAX_SKIPPED_ROWS_RETAINED = 50

/** SKV's default lookback for tidigare transaktioner when no datumFrom is sent. */
const SKV_DEFAULT_WINDOW_DAYS = 555

/** `days` before the Swedish calendar day, the day SKV counts its own window from. */
function isoDateDaysAgo(days: number): string {
  return addDaysIso(todayIsoStockholm(), -days)
}

/**
 * Clamp the bookkeeping-start lower bound to SKV's own window.
 *
 * Sending a datumFrom OLDER than the 555-day default would silently widen
 * the fetch past what an unbounded call returns, and anything older than
 * ~915 days is rejected outright (felkod 2). In both cases omitting the
 * parameter is identical to what we actually want (the default window), so
 * a bound is only sent when it is strictly inside the default window.
 */
function clampDatumFrom(earliestPeriodStart: string | null): string | undefined {
  if (!earliestPeriodStart) return undefined
  const defaultFrom = isoDateDaysAgo(SKV_DEFAULT_WINDOW_DAYS)
  return earliestPeriodStart > defaultFrom ? earliestPeriodStart : undefined
}

export interface SkattekontoSyncResult {
  /** Number of new or status-promoted booked rows */
  booked: number
  /** Number of new or updated upcoming rows */
  upcoming: number
  /** Rows dropped because SKV omitted a field the table requires */
  skipped: number
  /** Kronofogden-only rows stored (isKronofogdenOnlyTransaction) */
  kronofogden: number
  /** Saldo at end of sync (mirrors snapshot) */
  saldoSkatteverket: number
  saldoKronofogden: number
  /** Sync timestamp */
  syncedAt: string
}

/**
 * A transaktioner row is usable only when it can satisfy the table's NOT NULL
 * columns (transaktionsdatum, transaktionstext, belopp_skatteverket). SKV has
 * been observed returning rows without beloppSkatteverket despite the spec
 * typing it as required; a single such row used to fail the whole batch
 * upsert (23502) and with it every sync for the company, permanently.
 * Skipping is deliberate: coalescing to 0 kr would make the row renderable,
 * matchable and bookable with an invented amount. A skipped row returns on a
 * later sync if SKV completes it.
 *
 * One kind of row without beloppSkatteverket is complete: a Kronofogden-only
 * row (an event on Kronofogden's side, isKronofogdenOnlyTransaction in
 * lib/skatteverket/skattekonto-open-rows.ts). It is stored apart, with its
 * own status, by storeKronofogdenRows below.
 */
type IncomingTransaction =
  | SkatteverketBookedTransaction
  | SkatteverketUpcomingTransaction

function missingRequiredFields(tx: IncomingTransaction): string[] {
  const missing: string[] = []
  if (!(typeof tx.transaktionsdatum === 'string' && tx.transaktionsdatum.length > 0)) {
    missing.push('transaktionsdatum')
  }
  if (!(typeof tx.transaktionstext === 'string' && tx.transaktionstext.length > 0)) {
    missing.push('transaktionstext')
  }
  if (!(typeof tx.beloppSkatteverket === 'number' && Number.isFinite(tx.beloppSkatteverket))) {
    missing.push('beloppSkatteverket')
  }
  return missing
}

function isUsableTransaction(tx: IncomingTransaction): boolean {
  return missingRequiredFields(tx).length === 0
}

/**
 * Durable, company-scoped trace of the rows the sync could not store, kept in
 * extension_data and overwritten on every sync (an empty rows list means the
 * latest response had none). The raw payload lives HERE, in the tenant's own
 * storage, so the omission stays reconcilable and re-processable (BFL 5 kap
 * fullständighet, BFNAR 2013:2 kap 8 behandlingshistorik); the application
 * log deliberately carries only minimized descriptors without free text or
 * amounts (GDPR data minimization: an enskild firma's skattekonto is the
 * owner's personal tax account).
 */
export interface SkattekontoSkippedRowEntry {
  status: 'booked' | 'upcoming'
  missing: string[]
  row: IncomingTransaction
  firstSeenAt: string
  lastSeenAt: string
}

export interface SkattekontoSkippedRowsRecord {
  updatedAt: string
  /**
   * True when a pathological payload exceeded MAX_SKIPPED_ROWS_RETAINED and
   * entries had to be dropped from this trace (never from the skipped count).
   */
  truncated?: boolean
  rows: SkattekontoSkippedRowEntry[]
}

/**
 * Identity for a skipped row inside the trace: SKV's stable id when present,
 * otherwise the raw material an id-less row can offer. Only used to merge
 * trace entries across syncs; never fed to the table's dedup_key.
 */
function skippedRowKey(status: 'booked' | 'upcoming', row: IncomingTransaction): string {
  if (row.transaktionsidentitet != null) return `id:${row.transaktionsidentitet}`
  return `raw:${status}:${JSON.stringify([
    row.transaktionsdatum ?? null,
    row.transaktionstext ?? null,
    'forfallodatum' in row ? (row.forfallodatum ?? null) : null,
  ])}`
}

// Dedup key computation moved to core (lib/skatteverket/skattekonto-dedup):
// the skattekontoutdrag file importer is a second producer of this table and
// must compute byte-identical keys. Re-exported so existing extension-side
// imports keep working.
export { computeDedupKey }

/**
 * Build the row to insert/upsert into skattekonto_transactions.
 */
// file_import_id is excluded from the upsert payload on purpose: when the
// sync takes over a file-imported row (see below) the provenance link back
// to the uploaded file should survive the conflict-update. is_ignored is
// likewise excluded: it is a user decision, and a nightly sync must never
// silently un-ignore a row via the conflict-update.
type SyncRow = Omit<
  StoredSkattekontoTransaction,
  'id' | 'imported_at' | 'updated_at' | 'journal_entry_id' | 'file_import_id' | 'is_ignored'
>

function bookedToRow(companyId: string, tx: SkatteverketBookedTransaction): SyncRow {
  return {
    company_id: companyId,
    transaktionsidentitet: tx.transaktionsidentitet,
    dedup_key: computeDedupKey(tx),
    transaktionsdatum: tx.transaktionsdatum,
    forfallodatum: null,
    ranteberakningsdatum: tx.ranteberakningsdatum,
    transaktionstext: tx.transaktionstext,
    belopp_skatteverket: tx.beloppSkatteverket,
    belopp_kronofogden: tx.beloppKronofogden,
    status: 'booked',
    source: 'api',
  }
}

function upcomingToRow(companyId: string, tx: SkatteverketUpcomingTransaction): SyncRow {
  return {
    company_id: companyId,
    transaktionsidentitet: tx.transaktionsidentitet ?? null,
    dedup_key: computeDedupKey(tx),
    transaktionsdatum: tx.transaktionsdatum,
    forfallodatum: tx.forfallodatum,
    ranteberakningsdatum: tx.ranteberakningsdatum,
    transaktionstext: tx.transaktionstext,
    belopp_skatteverket: tx.beloppSkatteverket,
    belopp_kronofogden: tx.beloppKronofogden,
    status: 'upcoming',
    source: 'api',
  }
}

/**
 * Store the Kronofogden-only rows of a response and return the
 * transaktionsidentitet of each row the table holds as one. A row whose key
 * the table already holds on Skatteverket's side is left alone: a booked row
 * may carry a link, and an answer without its Skatteverket amount must not
 * turn it into a 0 kr row. A row already stored as one is not written again:
 * a carried-out event does not change (Skatteverket books a correction as a
 * row of its own), so a sync writes only the rows it has not seen. Each new
 * row is written as a literal row: 0 kr at Skatteverket (the column is NOT
 * NULL and Skatteverket's side did not move), the amount at Kronofogden as
 * given, keyed on its transaktionsidentitet, which the definition requires.
 * Runs after the Skatteverket rows are stored and never fails the sync: a row
 * not stored stays in the skipped-row trace, as before (a database that does
 * not yet take the status answers 23514).
 */
async function storeKronofogdenRows(
  supabase: SupabaseClient,
  companyId: string,
  txs: SkatteverketBookedTransaction[],
): Promise<Set<number>> {
  const byKey = new Map<string, SkatteverketBookedTransaction>()
  for (const tx of txs) {
    const key = computeDedupKey(tx)
    if (!byKey.has(key)) byKey.set(key, tx)
  }
  const stored = new Set<number>()
  if (byKey.size === 0) return stored
  try {
    const held = new Map<string, string>()
    for (const keys of chunk([...byKey.keys()], ID_READ_CHUNK)) {
      const { data, error } = await supabase
        .from('skattekonto_transactions')
        .select('dedup_key, status')
        .eq('company_id', companyId)
        .in('dedup_key', keys)
      if (error) throw new Error(error.message)
      for (const row of (data ?? []) as Array<{ dedup_key: string; status: string }>) held.set(row.dedup_key, row.status)
    }
    for (const [key, tx] of byKey) {
      const status = held.get(key)
      if (status !== undefined && !isKronofogdenOnlyRow({ status })) continue
      if (status === undefined) {
        const { data: inserted, error } = await supabase.from('skattekonto_transactions').upsert(
          {
            company_id: companyId,
            transaktionsidentitet: tx.transaktionsidentitet,
            dedup_key: key,
            transaktionsdatum: tx.transaktionsdatum,
            forfallodatum: null,
            ranteberakningsdatum: tx.ranteberakningsdatum ?? null,
            transaktionstext: tx.transaktionstext,
            belopp_skatteverket: 0,
            belopp_kronofogden: tx.beloppKronofogden,
            status: KRONOFOGDEN_ROW_STATUS,
            source: 'api',
          },
          // ON CONFLICT DO NOTHING: a row another sync stored meanwhile, on
          // either side, is never overwritten by this one.
          { onConflict: 'company_id,dedup_key', ignoreDuplicates: true },
        ).select('id')
        if (error) throw new Error(error.message)
        // A conflict answers no row: whatever holds the key now, this sync
        // did not store it, so the row stays in the trace and the next sync
        // reads what is there.
        if (!inserted || inserted.length === 0) continue
      }
      stored.add(tx.transaktionsidentitet)
    }
  } catch (err) {
    log.warn('kronofogden rows not stored; kept in the skipped-row trace', {
      companyId,
      rows: byKey.size - stored.size,
      message: err instanceof Error ? err.message : String(err),
    })
  }
  return stored
}

/**
 * One row per dedup_key of a response. Postgres refuses an INSERT ... ON
 * CONFLICT DO UPDATE that proposes one key twice ("ON CONFLICT DO UPDATE
 * command cannot affect row a second time"), so a response that carried a key
 * twice failed the whole sync, every hour until Skatteverket's answer changed
 * (2026-11-25). The takeover of file-imported rows must see each key once
 * too: a repeat would use up a second file row. A booked row wins over an
 * upcoming one with the same key: the booked row is the transaction, the
 * upcoming one only predicts it, the order the takeover and
 * partitionFileRows keep too. Of two rows with the same status the first in
 * the response stays. Each row left out comes back with the row kept in its
 * place.
 */
function oneRowPerDedupKey(rows: SyncRow[]): { rows: SyncRow[]; dropped: { row: SyncRow; kept: SyncRow }[] } {
  const kept = new Map<string, SyncRow>()
  for (const row of rows) {
    const held = kept.get(row.dedup_key)
    if (!held || (held.status === 'upcoming' && row.status === 'booked')) kept.set(row.dedup_key, row)
  }
  const dropped: { row: SyncRow; kept: SyncRow }[] = []
  for (const row of rows) {
    const keptRow = kept.get(row.dedup_key)
    if (keptRow && keptRow !== row) dropped.push({ row, kept: keptRow })
  }
  return { rows: [...kept.values()], dropped }
}

/**
 * Delete the company's stored upcoming rows whose dedup_key is not among
 * `currentKeys`, the kommande rows of the response just stored. Only rows the
 * API wrote and nobody has acted on: a linked or ignored row is a step in the
 * books with its own behandlingshistorik (20261101003500) and stays. The
 * delete repeats those conditions, so a row linked or ignored between the read
 * and the delete is kept. Returns how many rows were removed.
 */
async function removeWithdrawnUpcomingRows(
  supabase: SupabaseClient,
  companyId: string,
  currentKeys: Set<string>,
): Promise<number> {
  const stored = await fetchAllRows<{ id: string; dedup_key: string }>(({ from, to }) =>
    supabase
      .from('skattekonto_transactions')
      .select('id, dedup_key')
      .eq('company_id', companyId)
      .eq('status', 'upcoming')
      .eq('source', 'api')
      .is('journal_entry_id', null)
      .eq('is_ignored', false)
      .order('id', { ascending: true })
      .range(from, to),
  )
  const withdrawnIds = stored.filter(r => !currentKeys.has(r.dedup_key)).map(r => r.id)
  if (withdrawnIds.length === 0) return 0

  const { data: removed, error } = await supabase
    .from('skattekonto_transactions')
    .delete()
    .eq('company_id', companyId)
    .in('id', withdrawnIds)
    .eq('status', 'upcoming')
    .is('journal_entry_id', null)
    .eq('is_ignored', false)
    .select('id')
  if (error) throw new Error(error.message)
  return removed?.length ?? 0
}

/**
 * Sync skattekonto data for the active company in `ctx`.
 *
 * Steps:
 * 1. Resolve omfragad from company_settings.
 * 2. Fetch saldo + transaktioner in parallel (rate-limited).
 * 3. Upsert rows by (company_id, dedup_key). When a kommande row graduates
 *    to tidigare it's updated in place: same dedup_key, status flips,
 *    transaktionsidentitet populated. Upcoming rows the response no longer
 *    carries were withdrawn at Skatteverket and are removed.
 * 4. Auto-settle AGI tax payments from booked AGI debit rows (see
 *    agi-tax-settlement.ts).
 * 5. Cache the saldo response in extension_data with a fetched-at timestamp.
 * 6. Emit skattekonto.synced and (when applicable) other events.
 */
export async function syncSkattekonto(
  ctx: ExtensionContext,
  // Defaults to the ctx user's personal token (the post-connect refresh, where
  // the ctx user just consented). The manual-sync route and the cron pass
  // resolved auth: system credentials for companies with a verified lasombud
  // grant, otherwise the token of whichever member connected the company.
  auth: SkvAuth = { mode: 'user', supabase: ctx.supabase, userId: ctx.userId, companyId: ctx.companyId },
  // Who the audit rows name. A system-credential sync nobody asked for (the
  // cron) is a system call: null, never a stand-in user. An interactive caller
  // on system credentials passes their own id.
  auditUserId: string | null = auditUserIdFor(auth),
): Promise<SkattekontoSyncResult> {
  // The number asked about (omfragad) is the momsdeklaration's own: a company
  // without one is refused with SKV_ORG_NUMBER_MISSING, which says where it is
  // filled in, before Skatteverket is called.
  const omfragad = await resolveRedovisare(ctx.supabase, ctx.companyId)

  // Lower-bound the transaction fetch at the company's bookkeeping start.
  // Without datumFrom, SKV defaults to ~555 days back, which for an enskild
  // firma (whose skattekonto is the owner's PERSONAL account) imports private
  // pre-company rows that can never be booked (no fiscal period covers them).
  // Applied uniformly to EF and AB, but clamped to SKV's window (see
  // clampDatumFrom): a company whose bookkeeping started more than 555 days
  // ago gets no datumFrom at all, because sending one would either widen the
  // window past the default or (past ~915 days) fail the whole sync with
  // felkod 2. No fiscal period yet (brand-new company) -> no bound either.
  const earliestPeriodStart = await getEarliestFiscalPeriodStart(
    ctx.supabase,
    ctx.companyId,
  )
  const datumFrom = clampDatumFrom(earliestPeriodStart)

  let saldo: SkatteverketSaldoResponse
  let transaktioner: Awaited<ReturnType<typeof getTransaktioner>>
  try {
    ;[saldo, transaktioner] = await Promise.all([
      getSaldo(auth, omfragad, { companyId: ctx.companyId, userId: auditUserId }),
      getTransaktioner(auth, omfragad, datumFrom, { companyId: ctx.companyId, userId: auditUserId }),
    ])
  } catch (err) {
    const unavailable = skattekontoUnavailableReason(err)
    if (unavailable) await recordUnavailable(ctx, unavailable)
    if (err instanceof SkatteverketAuthError) {
      if (
        err.code === 'REFRESH_EXHAUSTED' ||
        err.code === 'SESSION_EXPIRED' ||
        err.code === 'TOKEN_CORRUPTED'
      ) {
        // Notify the token OWNER, not whoever triggered the sync: only the
        // owner can redo the BankID consent, and the notification handler
        // keys its dedup on the owner's token row.
        await eventBus.emit({
          type: 'skattekonto.connection.expired',
          payload: {
            reason: err.code,
            userId: auth.mode === 'user' ? auth.userId : ctx.userId,
            companyId: ctx.companyId,
          },
        })
      }
    }
    throw err
  }

  const previousSnapshot = await ctx.settings.get<SkattekontoBalanceSnapshot>(
    BALANCE_SNAPSHOT_KEY,
  )
  const previousBalance = previousSnapshot?.saldo.saldoSkatteverket ?? null

  const tidigare = transaktioner.tidigareTransaktioner.filter(isUsableTransaction)
  const kommande = transaktioner.kommandeTransaktioner.filter(isUsableTransaction)
  // Kronofogden-only rows lack beloppSkatteverket but are complete: they are
  // stored apart (storeKronofogdenRows) instead of skipped.
  const kronofogdenOnly = transaktioner.tidigareTransaktioner.filter(isKronofogdenOnlyTransaction)
  const currentSkipped = [
    ...transaktioner.tidigareTransaktioner
      .filter(tx => !isUsableTransaction(tx) && !isKronofogdenOnlyTransaction(tx))
      .map(row => ({ status: 'booked' as const, missing: missingRequiredFields(row), row })),
    ...transaktioner.kommandeTransaktioner
      .filter(tx => !isUsableTransaction(tx))
      .map(row => ({ status: 'upcoming' as const, missing: missingRequiredFields(row), row })),
  ]

  // Merge with the previously retained trace instead of overwriting it: a
  // skipped row that ages out of SKV's ~555-day window would otherwise
  // vanish from every later payload and take its only record with it
  // (BFNAR 2013:2 kap 8 behandlingshistorik). An entry leaves the trace only
  // when its transaktionsidentitet shows up among the stored rows: the data
  // then lives in skattekonto_transactions itself, which is the better
  // record. A Kronofogden-only row resolves once storeKronofogdenRows has
  // stored it, and enters the trace when it could not be stored.
  const previousTrace = await ctx.settings.get<SkattekontoSkippedRowsRecord>(SKIPPED_ROWS_KEY)
  const now = new Date().toISOString()
  const byKey = new Map<string, SkattekontoSkippedRowEntry>()
  for (const entry of previousTrace?.rows ?? []) {
    byKey.set(skippedRowKey(entry.status, entry.row), entry)
  }
  const seen = (cur: Pick<SkattekontoSkippedRowEntry, 'status' | 'missing' | 'row'>) => {
    const key = skippedRowKey(cur.status, cur.row)
    const prior = byKey.get(key)
    byKey.set(key, {
      ...cur,
      firstSeenAt: prior?.firstSeenAt ?? now,
      lastSeenAt: now,
    })
  }
  for (const cur of currentSkipped) seen(cur)
  const resolvedIds = new Set(
    [...tidigare, ...kommande, ...kronofogdenOnly]
      .map(tx => tx.transaktionsidentitet)
      .filter((id): id is number => id != null),
  )
  const traceOf = (entries: SkattekontoSkippedRowEntry[]): SkattekontoSkippedRowsRecord => ({
    updatedAt: now,
    truncated: entries.length > MAX_SKIPPED_ROWS_RETAINED || undefined,
    rows: entries.slice(0, MAX_SKIPPED_ROWS_RETAINED),
  })
  const unresolvedEntries = () =>
    [...byKey.values()].filter(
      e => e.row.transaktionsidentitet == null || !resolvedIds.has(e.row.transaktionsidentitet),
    )
  const allEntries = [...byKey.values()]
  const mergedEntries = unresolvedEntries()
  const skippedRecord = traceOf(mergedEntries)
  // Written in two steps when an entry resolves: now with every entry, the
  // resolved ones too, and once the upsert has stored their rows without
  // them. A sync that fails in between keeps both the new skipped rows and a
  // resolved row's only record.
  const resolvesEntries = mergedEntries.length !== allEntries.length
  await ctx.settings.set(SKIPPED_ROWS_KEY, resolvesEntries ? traceOf(allEntries) : skippedRecord)
  if (currentSkipped.length > 0) {
    log.warn('skipped transaktioner rows missing required fields', {
      companyId: ctx.companyId,
      skipped: currentSkipped.length,
      traceTruncated: skippedRecord.truncated === true,
      rows: skippedRecord.rows.map(r => ({
        status: r.status,
        missing: r.missing,
        transaktionsidentitet: r.row.transaktionsidentitet ?? null,
        transaktionsdatum:
          typeof r.row.transaktionsdatum === 'string' ? r.row.transaktionsdatum : null,
      })),
    })
  }

  // Upsert in two steps to keep the conflict target consistent. We rely on
  // the (company_id, dedup_key) unique constraint defined in the migration.
  // One row per key from here on: the takeover, the upsert, the AGI
  // settlement and the counts all see a repeated transaction once.
  const { rows: allRows, dropped } = oneRowPerDedupKey([
    ...tidigare.map(tx => bookedToRow(ctx.companyId, tx)),
    ...kommande.map(tx => upcomingToRow(ctx.companyId, tx)),
  ])
  if (dropped.length > 0) {
    // Minimized like the skipped-row warning above: no text, no amounts.
    log.warn('skattekonto response repeated a transaction, one row kept per key', {
      companyId: ctx.companyId,
      rows: dropped.map(d => ({
        transaktionsidentitet: d.row.transaktionsidentitet,
        transaktionsdatum: d.row.transaktionsdatum,
        droppedStatus: d.row.status,
        keptStatus: d.kept.status,
        amountDiffers: d.row.belopp_skatteverket !== d.kept.belopp_skatteverket,
      })),
    })
  }
  const bookedRows = allRows.filter(r => r.status === 'booked')
  const upcomingRows = allRows.filter(r => r.status === 'upcoming')

  // Find which dedup_keys are NEW (not yet in the table) so we can fire
  // the `skattekonto.transaction.upcoming` event only for first-appearance
  // upcoming rows.
  //
  // In slices of ID_READ_CHUNK keys: they travel in the GET query string, and
  // the response carries every row of SKV's window (up to 555 days), more
  // than the gateway takes in one URL for a busy account. A slice that cannot
  // be read fails the sync, like the upsert below: read as "nothing stored",
  // every upcoming row would be announced again and could overwrite a row
  // stored as booked.
  const dedupKeys = allRows.map(r => r.dedup_key)
  const existingMap = new Map<string, { status: StoredSkattekontoTransaction['status'] }>()
  for (const keys of chunk(dedupKeys, ID_READ_CHUNK)) {
    const { data: existingRows, error: existingError } = await ctx.supabase
      .from('skattekonto_transactions')
      .select('dedup_key, status')
      .eq('company_id', ctx.companyId)
      .in('dedup_key', keys)
    if (existingError) {
      log.error('stored rows read failed', { companyId: ctx.companyId, message: existingError.message })
      throw new Error(`Kunde inte läsa sparade skattekonto-transaktioner: ${existingError.message}`)
    }
    for (const row of existingRows ?? []) {
      existingMap.set(row.dedup_key as string, {
        status: row.status as StoredSkattekontoTransaction['status'],
      })
    }
  }

  // Take over hash-keyed rows for transactions the API now identifies.
  //
  // The skattekontoutdrag file importer writes booked rows with `h:` keys
  // (statement exports carry no transaktionsidentitet); the API keys the
  // same logical transactions `id:`. Without this step, connecting the API
  // after a file import would duplicate every imported row. Pair each
  // incoming id-keyed booked row that is NOT yet in the table against an
  // unconsumed existing `h:` row with equal content and rewrite that row's
  // identity in place: the row (and any journal_entry_id link on it)
  // survives, and the upsert below then resolves onto the new key.
  const newIdBooked = bookedRows.filter(
    r => r.transaktionsidentitet != null && !existingMap.has(r.dedup_key),
  )
  if (newIdBooked.length > 0) {
    const dates = newIdBooked.map(r => r.transaktionsdatum).sort()
    // Paged: PostgREST silently caps unpaged reads at 1000 rows, and a file
    // import covering several years can leave more hash rows than that in
    // the window; unadopted candidates would duplicate on the upsert below.
    const hashRows = await fetchAllRows<{
      id: string
      dedup_key: string
      status: string
      transaktionsdatum: string
      transaktionstext: string
      belopp_skatteverket: number
    }>(({ from, to }) =>
      ctx.supabase
        .from('skattekonto_transactions')
        .select('id, dedup_key, status, transaktionsdatum, transaktionstext, belopp_skatteverket')
        .eq('company_id', ctx.companyId)
        .like('dedup_key', 'h:%')
        .gte('transaktionsdatum', dates[0])
        .lte('transaktionsdatum', dates[dates.length - 1])
        .order('id', { ascending: true })
        .range(from, to),
    )

    if (hashRows.length > 0) {
      // Multiset pairing by content signature; booked (imported) rows are
      // preferred over stale upcoming rows with identical content.
      const bySig = new Map<string, { id: string; status: string }[]>()
      for (const row of hashRows) {
        const sig = contentSignature(
          row.transaktionsdatum,
          row.belopp_skatteverket,
          row.transaktionstext,
        )
        const queue = bySig.get(sig)
        if (queue) queue.push({ id: row.id, status: row.status })
        else bySig.set(sig, [{ id: row.id, status: row.status }])
      }
      // A proper two-argument comparator: the earlier `sort(a => ...)` form
      // is an inconsistent relation and could leave an upcoming row at the
      // head of a 3+ candidate queue, adopting the wrong row.
      for (const queue of bySig.values()) {
        queue.sort((a, b) =>
          a.status === b.status ? 0 : a.status === 'booked' ? -1 : 1,
        )
      }

      let takenOver = 0
      for (const incoming of newIdBooked) {
        const sig = contentSignature(
          incoming.transaktionsdatum,
          incoming.belopp_skatteverket,
          incoming.transaktionstext,
        )
        const queue = bySig.get(sig)
        const match = queue?.shift()
        if (!match) continue
        const { error } = await ctx.supabase
          .from('skattekonto_transactions')
          .update({
            dedup_key: incoming.dedup_key,
            transaktionsidentitet: incoming.transaktionsidentitet,
            source: 'api',
          })
          .eq('id', match.id)
          .eq('company_id', ctx.companyId)
        if (error) {
          // Non-fatal: the upsert below will then insert a fresh row, which
          // is the pre-takeover behavior (a duplicate, but never data loss).
          log.warn('hash-row takeover failed', {
            companyId: ctx.companyId,
            rowId: match.id,
            message: error.message,
          })
          continue
        }
        existingMap.set(incoming.dedup_key, { status: 'booked' })
        takenOver++
      }
      if (takenOver > 0) {
        log.info('took over file-imported rows', { companyId: ctx.companyId, takenOver })
      }
    }
  }

  // A booked row must never be flipped back to upcoming. The API's booked
  // rows always carry transaktionsidentitet, but a file-imported booked row
  // hash-keys on the same material an id-less kommande row would, so an
  // upcoming row colliding with an existing booked row is dropped rather
  // than upserted. A Kronofogden-only row is carried out too. The table holds
  // the same rule at the moment of the write (trigger
  // keep_carried_out_skattekonto_transactions), so a row an overlapping sync
  // stores after the read above is kept as well.
  const safeRows = allRows.filter(r => {
    if (r.status !== 'upcoming') return true
    const held = existingMap.get(r.dedup_key)
    return !held || held.status === 'upcoming'
  })

  if (safeRows.length > 0) {
    const { error } = await ctx.supabase
      .from('skattekonto_transactions')
      .upsert(safeRows, {
        onConflict: 'company_id,dedup_key',
        // Don't return rows: we already know what we wrote.
        ignoreDuplicates: false,
      })
    if (error) {
      log.error('upsert failed', { companyId: ctx.companyId, message: error.message })
      throw new Error(`Kunde inte spara skattekonto-transaktioner: ${error.message}`)
    }
  }
  // The Kronofogden-only rows, apart from Skatteverket's (see
  // storeKronofogdenRows). One that could not be stored is traced and counted
  // as skipped, as before.
  const storedKronofogden = await storeKronofogdenRows(ctx.supabase, ctx.companyId, kronofogdenOnly)
  const unstoredKronofogden = kronofogdenOnly.filter(tx => !storedKronofogden.has(tx.transaktionsidentitet))
  for (const row of unstoredKronofogden) {
    resolvedIds.delete(row.transaktionsidentitet)
    seen({ status: 'booked', missing: missingRequiredFields(row), row })
  }
  // The rows of the resolved entries are stored: they leave the trace.
  if (resolvesEntries || unstoredKronofogden.length > 0) {
    await ctx.settings.set(SKIPPED_ROWS_KEY, traceOf(unresolvedEntries()))
  }
  // The count reflects THIS sync's payload in full, independent of the
  // trace cap.
  const skipped = currentSkipped.length + unstoredKronofogden.length

  // SKV's kommande list is its whole current forecast, so a stored upcoming
  // row this response no longer carries was withdrawn at Skatteverket (a debit
  // that will not happen, or one reissued with another date, amount or text)
  // and must leave the mirror. Skipped when the body carried no list at all
  // (nothing was said) or a kommande row came back unusable (it may be one of
  // the stored rows). Best effort: on failure the stale rows simply stay
  // until the next sync.
  if (transaktioner.listed && !currentSkipped.some(s => s.status === 'upcoming')) {
    try {
      const removed = await removeWithdrawnUpcomingRows(
        ctx.supabase,
        ctx.companyId,
        new Set(upcomingRows.map(r => r.dedup_key)),
      )
      if (removed > 0) {
        log.info('removed upcoming rows Skatteverket withdrew', { companyId: ctx.companyId, removed })
      }
    } catch (err) {
      log.warn('withdrawn upcoming rows not removed', {
        companyId: ctx.companyId,
        message: err instanceof Error ? err.message : String(err),
      })
    }
  }

  // Auto-settle AGI tax payments: when the period's AGI debit is booked
  // (one combined "Arbetsgivardeklaration YYYYMM" row in the test
  // environment, the "Avdragen skatt" + "Arbetsgivaravgift" pair in production)
  // and the account is not in deficit, at Skatteverket or at Kronofogden, the
  // period is paid. Best-effort inside (never throws).
  await settleAgiTaxPayments(
    ctx.supabase,
    ctx.companyId,
    bookedRows,
    saldo.saldoSkatteverket,
    saldo.saldoKronofogden,
  )

  // The skattekonto's ledger account (1630, or 2012 for an enskild firma
  // that runs it there), derived once from the books while the company has
  // not chosen: an imported K1/Fortnox chart on 2012 is matched on 2012 from
  // its first sync (PH 175). Best effort inside (never throws).
  const account = await ensureSkattekontoAccountDerived(ctx.supabase, ctx.companyId, (err) =>
    log.warn('skattekonto account not derived', {
      companyId: ctx.companyId,
      message: err instanceof Error ? err.message : String(err),
    }),
  )

  // The open rows against the verifikat that may already book them: an exact
  // one-to-one match is linked here, every other match is stored as a
  // proposal (migration 20260823120000) that the reconciliation page, the
  // worklist and agents read from the row instead of recomputing per request.
  // Before the reconciliation summary below, so its counts are the ones left.
  // Best-effort inside (never throws).
  const { linked, ...proposals } = await refreshSkattekontoProposals(ctx.supabase, ctx.companyId, account)
  if (linked.length > 0 || proposals.proposed > 0 || proposals.cleared > 0) {
    log.info('proposals refreshed', { companyId: ctx.companyId, linked: linked.length, ...proposals })
  }

  // Cache balance snapshot.
  const snapshot: SkattekontoBalanceSnapshot = {
    saldo,
    fetchedAt: Date.now(),
  }
  await ctx.settings.set(BALANCE_SNAPSHOT_KEY, snapshot)
  await ctx.settings.set(LAST_SYNCED_AT_KEY, new Date().toISOString())
  // Skatteverket handed the account over: any earlier "no account / not
  // authorized" state is history. Best effort, like recordUnavailable.
  try {
    await ctx.settings.clear(UNAVAILABLE_KEY)
  } catch (err) {
    log.warn('skattekonto unavailable state not cleared', {
      companyId: ctx.companyId,
      message: err instanceof Error ? err.message : String(err),
    })
  }

  // Persist the reconciliation summary so the Hem notice and the attention
  // resource can read "skattekontot stämmer inte med bokföringen" cheaply
  // instead of recomputing the bridge on every render. Best effort.
  try {
    const status = await getSkattekontoReconciliationStatus(ctx.supabase, ctx.companyId, { account })
    if (status) {
      const latest: SkattekontoReconciliationLatest = {
        as_of: status.as_of,
        computed_at: new Date().toISOString(),
        external_balance: status.external_balance,
        ledger_balance: status.ledger_balance,
        unexplained_difference: status.unexplained_difference,
        counts: {
          proposed: status.counts.proposed,
          unmatched_external: status.counts.unmatched_external,
          unmatched_ledger: status.counts.unmatched_ledger,
        },
      }
      await ctx.settings.set(SKATTEKONTO_RECONCILIATION_LATEST_KEY, latest)
    }
  } catch (err) {
    log.warn('reconciliation summary not persisted', {
      companyId: ctx.companyId,
      message: err instanceof Error ? err.message : String(err),
    })
  }

  // Emit events.
  await ctx.emit({
    type: 'skattekonto.synced',
    payload: {
      booked: bookedRows.length,
      upcoming: upcomingRows.length,
      balanceSkv: saldo.saldoSkatteverket,
      balanceKfm: saldo.saldoKronofogden,
      userId: ctx.userId,
      companyId: ctx.companyId,
    },
  })

  // Sign flip → fire balance.changed.
  if (
    previousBalance !== null &&
    Math.sign(previousBalance) !== Math.sign(saldo.saldoSkatteverket)
  ) {
    await ctx.emit({
      type: 'skattekonto.balance.changed',
      payload: {
        previousBalance,
        currentBalance: saldo.saldoSkatteverket,
        userId: ctx.userId,
        companyId: ctx.companyId,
      },
    })
  }

  // First-appearance upcoming transactions, one per row stored as upcoming: a
  // key the response repeated is announced once, and one kept as booked not at all.
  const storedUpcoming = new Set(safeRows.filter(r => r.status === 'upcoming').map(r => r.dedup_key))
  for (const tx of kommande) {
    const key = computeDedupKey(tx)
    if (existingMap.has(key) || !storedUpcoming.delete(key)) continue
    await ctx.emit({
      type: 'skattekonto.transaction.upcoming',
      payload: {
        transaktionsdatum: tx.transaktionsdatum,
        forfallodatum: tx.forfallodatum,
        transaktionstext: tx.transaktionstext,
        beloppSkatteverket: tx.beloppSkatteverket,
        userId: ctx.userId,
        companyId: ctx.companyId,
      },
    })
  }

  // Last: a first sync can link a hundred rows, and the events above must not wait for them.
  for (const link of linked) {
    await ctx.emit({
      type: 'reconciliation.matched',
      payload: {
        accountKey: SKATTEKONTO_ACCOUNT_KEY,
        externalId: link.skattekonto_transaction_id,
        journalEntryId: link.journal_entry_id,
        method: 'rule',
        userId: ctx.userId,
        companyId: ctx.companyId,
      },
    })
  }

  return {
    booked: bookedRows.length,
    upcoming: upcomingRows.length,
    skipped,
    kronofogden: storedKronofogden.size,
    saldoSkatteverket: saldo.saldoSkatteverket,
    saldoKronofogden: saldo.saldoKronofogden,
    syncedAt: new Date().toISOString(),
  }
}

export const SKATTEKONTO_BALANCE_SNAPSHOT_KEY = BALANCE_SNAPSHOT_KEY
export const SKATTEKONTO_LAST_SYNCED_AT_KEY = LAST_SYNCED_AT_KEY
export const SKATTEKONTO_SKIPPED_ROWS_KEY = SKIPPED_ROWS_KEY
export const SKATTEKONTO_UNAVAILABLE_KEY = UNAVAILABLE_KEY
