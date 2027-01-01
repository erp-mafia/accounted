/**
 * Corrections of a POSTED verifikat, shared by the dashboard routes
 * (app/api/bookkeeping/journal-entries/[id]/{correct-metadata,strike-lines,
 * recordate,rattelse-log}), the v1 operations and their MCP tools
 * (lib/operations/journal-entries.ts).
 *
 * BFL 5 kap 5 § permits exactly two correction tracks, and nothing here adds
 * a third:
 *   - inline rättelse inside the same verifikat, only in an open, unlocked
 *     period: the correct_entry_metadata / correct_entry_lines_inline RPCs,
 *     which enforce every rule, write the immutable who/when row to
 *     journal_entry_rattelse_log and are the ONLY write the commit path makes;
 *   - storno + re-post (särskild rättelsepost): recordateEntry in
 *     storno-service, which moves a verifikat to another date/period.
 *
 * The dry run (the MCP staging preview and v1 ?dry_run=true) replays the
 * RPCs' and recordateEntry's rules as reads and answers the resulting lines.
 * It never calls an RPC, the engine or the account backfill, so it spends no
 * voucher number and writes no row. The RPC stays authoritative: it re-checks
 * everything at commit, so a rule the preview could not see (the exact bank
 * amount an anchored 19xx line must keep) still refuses the commit.
 */
import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'
import type { SupabaseClient } from '@supabase/supabase-js'
import { roundOre } from '@/lib/money'
import { withAllLines } from '@/lib/bookkeeping/entry-lines'
import { lineBalance } from '@/lib/bookkeeping/line-balance'
import { isKronorCurrency } from '@/lib/bookkeeping/currency-utils'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import { conflictCode } from '@/lib/errors/structured-errors'
import { getBASReference } from '@/lib/bookkeeping/bas-reference'
import { backfillStandardBASAccounts } from '@/lib/bookkeeping/account-backfill'
import { findUnresolvableAccounts } from '@/lib/bookkeeping/account-validation'
import { correctionBusinessEvents } from '@/lib/bookkeeping/ledger-business-events'
import { todayIsoStockholm } from '@/lib/dates/iso'
import type { LinkBasisColumns } from '@/lib/links/link-basis'
import { postingPort } from '@/lib/posting/port'
import { resolvePeriodStatusForDate } from '@/lib/core/bookkeeping/period-service'
import { correctionChainDepth, CORRECTION_CHAIN_GUARD_DEPTH } from '@/lib/core/bookkeeping/correction-chain'
import { checkPeriodLock } from '@/lib/api/v1/check-period-lock'
import { DATE_FIXED_SOURCE_TYPES } from '@/lib/core/bookkeeping/date-fixed-source-types'
import { LINE_RATTELSE_EXCLUDED_SOURCES } from '@/lib/core/bookkeeping/correction-paths'
import { k3TransitionRecordsVoucher } from '@/lib/core/bookkeeping/k3-transition-voucher'
import { standingStornoOf } from '@/lib/core/bookkeeping/storno-target'
import { resolveUserLabelsFromProfiles } from '@/lib/reports/behandlingshistorik'
import { rpcWithActor } from '@/lib/bookkeeping/actor-rpc'
import { stopAutoRuleOnInlineCorrection, type ChainEntry } from '@/lib/bookkeeping/handlers/unlearn-on-reversal'
import { refuseCorrectedImportVatWithoutBase, type ImportVatShapeLine } from '@/lib/bookkeeping/import-vat-base'
import { bankLegRefusal, loadBankAnchor, type BankAnchor } from '@/lib/core/bookkeeping/inline-rattelse-bank-leg'
import {
  assertNoOwnCorrectionFlow,
  refuseCurrencyRevaluationCorrection,
  refuseK3TransitionCorrection,
  salaryRunOwnFlowRefusal,
} from '@/lib/core/bookkeeping/own-correction-flow'
import { hasMonthEndRevaluationPartner, hasMonthEndRevaluationShape } from '@/lib/bookkeeping/month-end-revaluation-shape'
import {
  AccountsNotInChartError,
  CannotCorrectNonPostedError,
  CorrectionChainTooDeepError,
  JournalEntryNotFoundError,
  MeaninglessCorrectionError,
  MonthlyRevaluationCorrectionRefusedError,
  NoOpenPeriodForDateError,
  SalaryRunCorrectionOwnFlowError,
  TargetPeriodClosedError,
  TargetPeriodLockedError,
  isBookkeepingError,
} from '@/lib/bookkeeping/errors'
import type { JournalEntry } from '@/types'
import type { OperationContext, OperationOutcome } from '@/lib/operations/types'
import type { z } from 'zod'
import type { StrikeLinesSchema } from '@/lib/api/schemas'
import { toError } from '@/lib/errors/to-error'
import { dbError } from '@/lib/errors/db-error'
import { voucherDatedAheadWarning } from '@/lib/bookkeeping/voucher-dated-ahead'
import { isPersonbilLeaseOrHireAccount } from '@/lib/bookkeeping/personbil-accounts'
import { confirmVoucherWarnings } from '@/lib/bookkeeping/voucher-warnings-guard'
import { personbilVatAboveHalf, type VoucherWarning } from '@/lib/bookkeeping/voucher-plausibility'

type Failure = Extract<OperationOutcome<never>, { ok: false }>

const STORNO_HINT = 'använd rättelseverifikat (storno).'

function refused(messageSv: string, details?: Record<string, unknown>): Failure {
  return { ok: false, code: 'JOURNAL_RATTELSE_REFUSED', messageSv, ...(details ? { details } : {}) }
}

function voucherLabel(entry: { voucher_series?: string | null; voucher_number?: number | null }): string | null {
  return entry.voucher_number ? formatVoucher(entry) : null
}

/**
 * The HINT correct_entry_lines_inline, and correct_entry_metadata for a date
 * change, raise with when they refuse half of a month end's currency
 * revaluation pair (migration 20261210021600), the verifikat's id as DETAIL.
 */
const MONTH_END_PAIR_HINT = 'fx_monthly_revaluation_pair'

/**
 * The registered names correct_entry_lines_inline and correct_entry_metadata
 * raise (SQLSTATE PT409, migration 20261210142317) for the verifikat a K3
 * transition was booked with: any line rättelse of it, and a new date of it.
 * Its way of correction is a storno, which opens the transition again.
 */
const K3_TRANSITION_LINES = 'JOURNAL_RATTELSE_K3_TRANSITION_LINES' satisfies ReturnType<typeof conflictCode>
const K3_TRANSITION_DATE = 'JOURNAL_RATTELSE_K3_TRANSITION_DATE' satisfies ReturnType<typeof conflictCode>

/**
 * The RPCs report every rule violation as a plain RAISE EXCEPTION (P0001)
 * with a Swedish sentence, and the tenant guard as 42501. Map them to the
 * registry: the sentence rides along as messageSv so every door shows the
 * rule the database named. The two P0001 with a HINT of ours, a booked salary
 * run's verifikat and half of a month end's currency revaluation pair, answer
 * as the errors correctEntry throws for them, and the K3 transition's
 * verifikat (PT409) as its registered code, naming the verifikat. Also how
 * a function that runs the metadata rättelse inside its own transaction
 * answers the rättelse's refusal (change_supplier_invoice_supplier).
 */
export function rattelseRpcFailure(
  ctx: OperationContext,
  rpc: string,
  entryId: string,
  error: { code?: string; message?: string; hint?: string | null; details?: string | null },
): Failure {
  if (error.code === 'PT409') {
    const code = conflictCode(error.message)
    if (code === K3_TRANSITION_LINES || code === K3_TRANSITION_DATE) {
      return { ok: false, code, details: { journal_entry_id: error.details || entryId } }
    }
  }
  if (error.code === 'P0001') {
    const salaryRun = salaryRunOwnFlowRefusal(error)
    if (salaryRun) return { ok: false, code: salaryRun.code, error: salaryRun }
    if (error.hint === MONTH_END_PAIR_HINT) {
      const pair = new MonthlyRevaluationCorrectionRefusedError(error.details || entryId)
      return { ok: false, code: pair.code, error: pair }
    }
    const messageSv = getErrorMessage(error)
    // The RPC's own not-found (wrong company or no such entry): a 404, not a
    // refused rule, so an API caller can tell a typo from a legal refusal.
    if ((error.message ?? '').startsWith('Verifikationen hittades inte')) {
      return { ok: false, code: 'JOURNAL_ENTRY_NOT_FOUND' }
    }
    if (/stängd eller låst|Bokföringen är låst/.test(error.message ?? '')) {
      return { ok: false, code: 'JOURNAL_RATTELSE_PERIOD_LOCKED', messageSv }
    }
    return refused(messageSv)
  }
  if (error.code === '42501') {
    return { ok: false, code: 'FORBIDDEN', messageSv: getErrorMessage(error) }
  }
  // Defensive: the lines RPC pre-checks document links, but if the RESTRICT
  // FK still fires (a racing attachment), give the same guidance.
  if (error.code === '23503') {
    return refused(`En rad som ska strykas har ett kopplat underlag: ${STORNO_HINT}`)
  }
  ctx.log.error(`${rpc} failed`, new Error(error.message ?? rpc), { entryId })
  return { ok: false, code: 'JOURNAL_RATTELSE_FAILED' }
}

// ---------------------------------------------------------------------------
// Shared pre-reads for the inline rättelse previews
// ---------------------------------------------------------------------------

interface PostedEntryRow {
  id: string
  status: string
  description: string
  entry_date: string
  source_type: string
  source_id: string | null
  fiscal_period_id: string
  voucher_series: string | null
  voucher_number: number | null
}

interface PeriodRow {
  is_closed: boolean | null
  locked_at: string | null
  period_start: string
  period_end: string
  opening_balance_entry_id: string | null
}

async function loadPostedEntry(
  ctx: OperationContext,
  entryId: string,
): Promise<{ ok: true; entry: PostedEntryRow } | Failure> {
  const { data, error } = await ctx.supabase
    .from('journal_entries')
    .select('id, status, description, entry_date, source_type, source_id, fiscal_period_id, voucher_series, voucher_number')
    .eq('id', entryId)
    .eq('company_id', ctx.companyId)
    .maybeSingle()
  if (error) {
    ctx.log.error('failed to load journal entry for rättelse preview', new Error(error.message), { entryId })
    return { ok: false, code: 'JOURNAL_RATTELSE_FAILED' }
  }
  if (!data) return { ok: false, code: 'JOURNAL_ENTRY_NOT_FOUND' }
  const entry = data as PostedEntryRow
  if (entry.status !== 'posted') {
    return { ok: false, code: 'CANNOT_CORRECT_NON_POSTED', details: { current_status: entry.status } }
  }
  const stornoed = await stornoedRefusal(ctx, entryId)
  if (stornoed) return stornoed
  return { ok: true, entry }
}

/**
 * A verifikat corrected by a storno in a later open period stays 'posted'
 * in its own year (storno-target.ts), so its status alone lets an inline
 * rättelse through once that year is unlocked or reopened: its lines would
 * change under the storno that already reverses them. Refused here, on the
 * preview and the commit alike, and by both RPCs with the same sentence
 * (migration 20261124183000), so a direct RPC call is refused too. Fails
 * closed when the read fails.
 */
async function stornoedRefusal(ctx: OperationContext, entryId: string): Promise<Failure | null> {
  let storno: { id: string } | null
  try {
    storno = await standingStornoOf(ctx.supabase, ctx.companyId, entryId)
  } catch (err) {
    ctx.log.error('failed to read the stornos of a verifikat for rättelse', toError(err), { entryId })
    return { ok: false, code: 'JOURNAL_RATTELSE_FAILED' }
  }
  return storno
    ? refused(
        'Verifikationen är redan rättad med storno i en senare period. Rätta det rättade verifikatet i stället.',
        { rule: 'stornoed_in_later_period', storno_id: storno.id },
      )
    : null
}

/** Open, unlocked period and entry date after the company lock date (the RPCs' envelope). */
async function loadOpenPeriod(
  ctx: OperationContext,
  entry: PostedEntryRow,
  datesToCheck: string[],
): Promise<{ ok: true; period: PeriodRow } | Failure> {
  const { data: period, error } = await ctx.supabase
    .from('fiscal_periods')
    .select('is_closed, locked_at, period_start, period_end, opening_balance_entry_id')
    .eq('id', entry.fiscal_period_id)
    .eq('company_id', ctx.companyId)
    .maybeSingle()
  if (error || !period) {
    ctx.log.error('failed to load fiscal period for rättelse preview', error ? new Error(error.message) : undefined, {
      entryId: entry.id,
    })
    return { ok: false, code: 'JOURNAL_RATTELSE_FAILED' }
  }
  const row = period as PeriodRow
  if (row.is_closed || row.locked_at) {
    return {
      ok: false,
      code: 'JOURNAL_RATTELSE_PERIOD_LOCKED',
      details: { fiscal_period_id: entry.fiscal_period_id, reason: row.is_closed ? 'period_is_closed' : 'period_locked_at_set' },
    }
  }
  const { data: settings, error: settingsError } = await ctx.supabase
    .from('company_settings')
    .select('bookkeeping_locked_through')
    .eq('company_id', ctx.companyId)
    .maybeSingle()
  if (settingsError) {
    // Unknown lock date: the entry could be behind it. Fail closed.
    ctx.log.error('failed to read the company lock date for rättelse preview', new Error(settingsError.message))
    return { ok: false, code: 'JOURNAL_RATTELSE_FAILED' }
  }
  const lockThrough = (settings?.bookkeeping_locked_through as string | null | undefined) ?? null
  if (lockThrough && datesToCheck.some((d) => d <= lockThrough)) {
    return {
      ok: false,
      code: 'JOURNAL_RATTELSE_PERIOD_LOCKED',
      messageSv: `Bokföringen är låst t.o.m. ${lockThrough}: ${STORNO_HINT}`,
      details: { reason: 'company_lock_date_covers', bookkeeping_locked_through: lockThrough },
    }
  }
  return { ok: true, period: row }
}

// ---------------------------------------------------------------------------
// Metadata rättelse: description and/or date inside the same period
// ---------------------------------------------------------------------------

export interface CorrectMetadataInput {
  description?: string
  entry_date?: string
}

export async function correctJournalEntryMetadata(
  ctx: OperationContext,
  entryId: string,
  input: CorrectMetadataInput,
  options: { dryRun?: boolean } = {},
): Promise<OperationOutcome<Record<string, unknown>>> {
  if (options.dryRun) return previewMetadataCorrection(ctx, entryId, input)
  const stornoed = await stornoedRefusal(ctx, entryId)
  if (stornoed) return stornoed

  // The log row records WHO beside the user: the commit actor of this
  // request (a person in the app, an API key, an OAuth client, ...).
  const { data, error } = await rpcWithActor(ctx.supabase, 'correct_entry_metadata', {
    p_company_id: ctx.companyId,
    p_entry_id: entryId,
    p_description: input.description ?? null,
    p_entry_date: input.entry_date ?? null,
    p_user_id: ctx.userId,
  })
  if (error) return rattelseRpcFailure(ctx, 'correct_entry_metadata', entryId, error)
  return { ok: true, data: (data ?? {}) as Record<string, unknown> }
}

/**
 * Whether a metadata rättelse moved the verifikat's date: the RPC answers
 * changed with the old and the new values, or changed: false.
 */
export function rattelseMovedDate(data: Record<string, unknown>): boolean {
  return data.changed === true && data.new_entry_date !== data.old_entry_date
}

/**
 * The date-ahead question (lib/bookkeeping/voucher-dated-ahead.ts) before a
 * rättelse moves a posted verifikat to a typed date, on the dashboard's doors
 * (correct-metadata, recordate): the warning, or null when no date is given,
 * it is not after today, or the verifikat already has it. The verifikat's
 * own date is read only for a date after today. A verifikat this read cannot
 * see is the rättelse's to refuse; a read that fails asks anyway, since the
 * typed date is after today. Staged over MCP the warning is a note on the
 * proposal (lib/operations/journal-entries.ts); v1 does not ask.
 */
export async function rattelseDatedAheadWarning(
  ctx: OperationContext,
  entryId: string,
  newDate: string | undefined,
): Promise<VoucherWarning | null> {
  if (!newDate || !voucherDatedAheadWarning(newDate)) return null
  const { data, error } = await ctx.supabase
    .from('journal_entries')
    .select('entry_date')
    .eq('id', entryId)
    .eq('company_id', ctx.companyId)
    .maybeSingle()
  if (error) {
    ctx.log.warn('date-ahead check: the verifikat could not be read (asking anyway)', { entryId, error: error.message })
  } else if (!data) {
    return null
  }
  const current = (data as { entry_date?: unknown } | null)?.entry_date
  return voucherDatedAheadWarning(newDate, { replacesEntryDate: typeof current === 'string' ? current : null })
}

async function previewMetadataCorrection(
  ctx: OperationContext,
  entryId: string,
  input: CorrectMetadataInput,
): Promise<OperationOutcome<Record<string, unknown>>> {
  const loaded = await loadPostedEntry(ctx, entryId)
  if (!loaded.ok) return loaded
  const { entry } = loaded

  const trimmed = input.description?.trim()
  const newDescription = trimmed ? trimmed : entry.description
  const newDate = input.entry_date ?? entry.entry_date
  const dateMoves = newDate !== entry.entry_date

  if (entry.source_type === 'storno') {
    return refused('Stornoverifikat kan inte rättas: rätta eller återför originalverifikatet i stället.')
  }
  if (dateMoves && DATE_FIXED_SOURCE_TYPES.includes(entry.source_type)) {
    return refused('Datumet på den här verifikationstypen kan inte ändras.', { source_type: entry.source_type })
  }

  const open = await loadOpenPeriod(ctx, entry, [entry.entry_date, newDate])
  if (!open.ok) return open
  const { period } = open
  if (dateMoves && (newDate < period.period_start || newDate > period.period_end)) {
    return refused(
      `Nytt datum måste ligga inom samma bokföringsperiod (${period.period_start} till ${period.period_end}). Använd "Flytta till annat datum" för att byta period.`,
      { period_start: period.period_start, period_end: period.period_end, use: 'POST /journal-entries/{id}/redate' },
    )
  }

  // A booked salary run's verifikat keeps its date, as correct_entry_metadata
  // refuses it (migration 20261128170000); its text alone is corrected. So
  // does half of a month end's currency revaluation pair (20261210021600),
  // and the verifikat a K3 transition was booked with (20261210142317).
  if (dateMoves) {
    const salaryRun = await salaryRunRefusal(ctx, entry)
    if (salaryRun) return salaryRun
    const pair = await monthEndPairRefusal(ctx, entry, period)
    if (pair) return pair
    const k3Transition = await k3TransitionRefusal(ctx, entry, K3_TRANSITION_DATE)
    if (k3Transition) return k3Transition
  }

  const changed = newDescription !== entry.description || dateMoves
  return {
    ok: true,
    dryRun: true,
    preview: {
      journal_entry_id: entry.id,
      voucher: voucherLabel(entry),
      changed,
      old_description: entry.description,
      new_description: newDescription,
      old_entry_date: entry.entry_date,
      new_entry_date: newDate,
      fiscal_period_id: entry.fiscal_period_id,
      will: changed
        ? 'correct the text/date inside the same verifikat and log the old and new values with who and when (BFL 5 kap 5 § and 9 §); no new verifikat, no voucher number'
        : 'change nothing: the values equal the current ones',
    },
  }
}

// ---------------------------------------------------------------------------
// Line rättelse: strike lines and add replacements inside the same verifikat
// ---------------------------------------------------------------------------

/** The request every door validates (StrikeLinesSchema). */
export type StrikeLinesInput = z.output<typeof StrikeLinesSchema>

/** Its warnings keep their details: what a person confirmed is recorded with them. */
type LineRattelseOutcome = OperationOutcome<Record<string, unknown>> & { warnings?: VoucherWarning[] }

export async function strikeJournalEntryLines(
  ctx: OperationContext,
  entryId: string,
  input: StrikeLinesInput,
  options: {
    dryRun?: boolean
    /** A person at the screen: a warning is asked as VOUCHER_NEEDS_CONFIRMATION until its code is acknowledged. */
    confirm?: { acknowledged?: readonly string[] }
  } = {},
): Promise<LineRattelseOutcome> {
  if (options.dryRun) return previewLineRattelse(ctx, entryId, input)
  const stornoed = await stornoedRefusal(ctx, entryId)
  if (stornoed) return stornoed

  // The RPC knows no momsrutor: the importmoms rule (#94) runs here, on the
  // verifikat as the rättelse leaves it. An entry this read cannot see is the
  // RPC's to refuse (not found, other company); a failed read refuses here,
  // since nothing after it asks the rule.
  const { data: current, error: currentError } = await ctx.supabase
    .from('journal_entries')
    .select('id, source_type, source_id, correction_of_id, lines:journal_entry_lines(id, account_number, debit_amount, credit_amount)')
    .eq('id', entryId)
    .eq('company_id', ctx.companyId)
    .maybeSingle()
  if (currentError) {
    ctx.log.error('failed to load the verifikat for its line rättelse', currentError, { entryId })
    return { ok: false, code: 'JOURNAL_RATTELSE_FAILED', returnToPending: true }
  }
  let k3TransitionVoucher = false
  let correctedLines: { before: ChainEntry; resulting: ImportVatShapeLine[] } | null = null
  let warnings: VoucherWarning[] = []
  if (current) {
    const row = current as unknown as ChainEntry & { lines: Array<{ id: string } & ImportVatShapeLine> | null }
    const struck = new Set(input.strike_line_ids)
    const resulting = [...(row.lines ?? []).filter((l) => !struck.has(l.id)), ...input.lines]
    correctedLines = { before: row, resulting }
    const importVat = await importVatRefusal(ctx, row.source_type, resulting)
    if (importVat) return importVat
    // The K3 transition's verifikat: the RPC refuses its line rättelse
    // (20261210142317), after its own lock and status refusals, so it answers
    // here; the chart is just not seeded for it, so a refusal leaves the
    // chart as it was. A failed read fails closed.
    const k3Transition = await k3TransitionRefusal(ctx, { id: entryId, source_type: row.source_type }, K3_TRANSITION_LINES)
    if (k3Transition?.code === 'JOURNAL_RATTELSE_FAILED') return k3Transition
    k3TransitionVoucher = k3Transition !== null
    warnings = personbilVatWarnings(resulting)
    if (options.confirm) {
      const asked = confirmVoucherWarnings(warnings, options.confirm.acknowledged)
      if (!asked.ok) return { ok: false, code: asked.code, details: asked.details }
    }
  }

  // Seed standard BAS accounts the replacement lines reference but the
  // company chart lacks (same courtesy as the engine/storno flow); unknown
  // numbers stay missing and fail the RPC's chart check with a clear error.
  const accountNumbers = [...new Set(input.lines.map((l) => l.account_number))]
  if (accountNumbers.length > 0 && !k3TransitionVoucher) {
    await backfillStandardBASAccounts(ctx.supabase, ctx.companyId, ctx.userId, accountNumbers)
  }

  const { data, error } = await rpcWithActor(ctx.supabase, 'correct_entry_lines_inline', {
    p_company_id: ctx.companyId,
    p_entry_id: entryId,
    p_strike_line_ids: input.strike_line_ids,
    p_new_lines: input.lines.map((l) => ({
      account_number: l.account_number,
      debit_amount: l.debit_amount,
      credit_amount: l.credit_amount,
      line_description: l.line_description ?? null,
      dimensions: l.dimensions ?? {},
      // Only what the caller stated: the RPC reads a line that names no
      // currency as kronor, and refuses one beside a struck foreign line.
      ...(l.currency !== undefined ? { currency: l.currency } : {}),
      ...(l.amount_in_currency !== undefined ? { amount_in_currency: l.amount_in_currency } : {}),
      ...(l.exchange_rate !== undefined ? { exchange_rate: l.exchange_rate } : {}),
    })),
    p_user_id: ctx.userId,
  })
  if (error) return rattelseRpcFailure(ctx, 'correct_entry_lines_inline', entryId, error)
  // A rule that books on its own asks again once one of its bookings is corrected.
  if (correctedLines) {
    await stopAutoRuleOnInlineCorrection(ctx.supabase, ctx.companyId, correctedLines.before, correctedLines.resulting)
  }
  return {
    ok: true,
    data: (data ?? {}) as Record<string, unknown>,
    ...(warnings.length > 0 ? { warnings } : {}),
  }
}

/**
 * More than half the moms on leasing or hiring a personbil in the verifikat
 * as the rättelse leaves it, as on /correct: v1 and MCP answer it beside a
 * rättelse that is made, the dashboard asks first (options.confirm).
 */
function personbilVatWarnings(resulting: readonly ImportVatShapeLine[]): VoucherWarning[] {
  const lines = resulting.map((line) => ({
    account_number: line.account_number,
    debit_amount: Number(line.debit_amount) || 0,
    credit_amount: Number(line.credit_amount) || 0,
  }))
  const warning = personbilVatAboveHalf(lines, isPersonbilLeaseOrHireAccount)
  return warning ? [warning] : []
}

/**
 * Importmoms (rutor 60-62) with no ruta 50 line in the verifikat the rättelse
 * leaves, kept and added lines together (#94): refused as the booking doors
 * refuse it (#83).
 */
async function importVatRefusal(
  ctx: OperationContext,
  sourceType: string,
  resulting: readonly ImportVatShapeLine[],
): Promise<Failure | null> {
  const refusal = await refuseCorrectedImportVatWithoutBase(ctx.supabase, ctx.companyId, sourceType, resulting)
  if (!refusal) return null
  return { ok: false, code: refusal.code, details: refusal.details, messageSv: refusal.messageSv }
}

interface LineRow {
  id: string
  account_number: string
  debit_amount: number | string
  credit_amount: number | string
  line_description: string | null
  currency: string | null
  amount_in_currency: number | string | null
  exchange_rate: number | string | null
  dimensions: Record<string, string> | null
  sort_order: number
}

interface PreviewLine {
  account_number: string
  debit_amount: number
  credit_amount: number
  line_description: string | null
  dimensions: Record<string, string>
  /** The code as the RPC stores it: upper case, SEK for a line in kronor. */
  currency: string
  /** Foreign lines only: the amount in the currency, to the öre, and the rate. */
  amount_in_currency: number | null
  exchange_rate: number | null
}

/** The RPC's refusal of a struck foreign-currency line beside an added line that names no currency. */
const FOREIGN_STRIKE_NEEDS_CURRENCY =
  'Rättelsen stryker en rad i utländsk valuta. Ange valuta på varje ny rad (valutakod med belopp i valutan och kurs, eller SEK för en rad i kronor), eller använd rättelseverifikat (storno).'

/** The code a line names, as the RPC stores it: upper case, SEK when it names none. */
function storedCurrencyCode(code: string | null | undefined): string {
  const trimmed = code?.trim()
  return trimmed ? trimmed.toUpperCase() : 'SEK'
}

/**
 * Canonical key of a line, the same fields the RPC compares for "changes
 * nothing": a kronor line is plain SEK, a foreign one its code, amount in the
 * currency and rate.
 */
function lineKey(l: PreviewLine): string {
  const dims = Object.keys(l.dimensions)
    .sort()
    .map((k) => `${k}=${l.dimensions[k]}`)
    .join(',')
  const currency = isKronorCurrency(l.currency)
    ? 'SEK'
    : [l.currency, l.amount_in_currency ?? '', l.exchange_rate ?? ''].join('|')
  return [l.account_number, roundOre(l.debit_amount), roundOre(l.credit_amount), l.line_description ?? '', dims, currency].join('|')
}

function toPreviewLine(row: LineRow): PreviewLine & { id: string } {
  const currency = storedCurrencyCode(row.currency)
  const foreign = !isKronorCurrency(currency)
  return {
    id: row.id,
    account_number: row.account_number,
    debit_amount: roundOre(Number(row.debit_amount) || 0),
    credit_amount: roundOre(Number(row.credit_amount) || 0),
    line_description: row.line_description,
    dimensions: row.dimensions ?? {},
    currency,
    amount_in_currency: foreign && row.amount_in_currency != null ? roundOre(Number(row.amount_in_currency)) : null,
    exchange_rate: foreign && row.exchange_rate != null ? Number(row.exchange_rate) : null,
  }
}

function sumSide(lines: PreviewLine[], side: 'debit_amount' | 'credit_amount'): number {
  return roundOre(lines.reduce((sum, l) => sum + l[side], 0))
}

async function previewLineRattelse(
  ctx: OperationContext,
  entryId: string,
  input: StrikeLinesInput,
): Promise<LineRattelseOutcome> {
  const { supabase, companyId } = ctx
  const loaded = await loadPostedEntry(ctx, entryId)
  if (!loaded.ok) return loaded
  const { entry } = loaded

  if (LINE_RATTELSE_EXCLUDED_SOURCES.includes(entry.source_type)) {
    return refused('Den här verifikationstypen kan inte rättas radvis: använd dess egen rättelsefunktion.', {
      source_type: entry.source_type,
    })
  }
  const isOpeningBalance = entry.source_type === 'opening_balance'

  const open = await loadOpenPeriod(ctx, entry, [entry.entry_date])
  if (!open.ok) return open

  const salaryRun = await salaryRunRefusal(ctx, entry)
  if (salaryRun) return salaryRun
  const pair = await monthEndPairRefusal(ctx, entry, open.period)
  if (pair) return pair
  const k3Transition = await k3TransitionRefusal(ctx, entry, K3_TRANSITION_LINES)
  if (k3Transition) return k3Transition

  if (isOpeningBalance) {
    if (open.period.opening_balance_entry_id !== entry.id) {
      return refused('Verifikationen är inte periodens aktuella ingående balans.')
    }
    const { data: yearEnd, error: yearEndError } = await supabase
      .from('journal_entries')
      .select('id')
      .eq('company_id', companyId)
      .eq('fiscal_period_id', entry.fiscal_period_id)
      .eq('source_type', 'year_end')
      .eq('status', 'posted')
      .limit(1)
    if (yearEndError) {
      ctx.log.error('failed to read the year-end entry for rättelse preview', new Error(yearEndError.message), { entryId })
      return { ok: false, code: 'JOURNAL_RATTELSE_FAILED' }
    }
    if ((yearEnd ?? []).length > 0) {
      return refused('Perioden har ett bokslut. Återför bokslutet innan ingående balanser kan rättas.')
    }
  }

  const { data: lineData, error: linesError } = await supabase
    .from('journal_entry_lines')
    .select(
      'id, account_number, debit_amount, credit_amount, line_description, currency, amount_in_currency, exchange_rate, dimensions, sort_order',
    )
    .eq('journal_entry_id', entry.id)
    .order('sort_order', { ascending: true })
  if (linesError) {
    ctx.log.error('failed to load journal lines for rättelse preview', new Error(linesError.message), { entryId })
    return { ok: false, code: 'JOURNAL_RATTELSE_FAILED' }
  }
  const lines = (lineData ?? []) as LineRow[]

  const strikeIds = [...new Set(input.strike_line_ids)]
  const byId = new Map(lines.map((l) => [l.id, l]))
  if (strikeIds.some((id) => !byId.has(id))) {
    return refused('En eller flera rader som ska strykas hör inte till verifikationen.')
  }
  const struckRows = strikeIds.map((id) => byId.get(id)!)
  // A struck foreign-currency line is replaced only by lines that name their
  // currency, so none drops to kronor because its caller left it out.
  if (
    struckRows.some((l) => !isKronorCurrency(l.currency?.trim())) &&
    input.lines.some((l) => !l.currency?.trim())
  ) {
    return refused(FOREIGN_STRIKE_NEEDS_CURRENCY)
  }
  if (strikeIds.length > 0) {
    const { data: linkedDocs, error: linkedDocsError } = await supabase
      .from('document_attachments')
      .select('id')
      .eq('company_id', companyId)
      .in('journal_entry_line_id', strikeIds)
      .limit(1)
    if (linkedDocsError) {
      ctx.log.error('failed to read linked underlag for rättelse preview', new Error(linkedDocsError.message), { entryId })
      return { ok: false, code: 'JOURNAL_RATTELSE_FAILED' }
    }
    if ((linkedDocs ?? []).length > 0) {
      return refused(`En rad som ska strykas har ett kopplat underlag: ${STORNO_HINT}`)
    }
  }

  // Replacement lines: the same shape rules the RPC applies. The amounts are
  // kronor; a foreign line carries its code, amount in the currency and rate.
  const added: PreviewLine[] = []
  for (const l of input.lines) {
    const debit = roundOre(l.debit_amount || 0)
    const credit = roundOre(l.credit_amount || 0)
    if (isOpeningBalance && !['1', '2'].includes(l.account_number.charAt(0))) {
      return refused(`Resultatkonton (klass 3-8) kan inte användas i ingående balanser (konto ${l.account_number}).`)
    }
    if (debit === 0 && credit === 0) {
      return refused(`En rad måste ha ett belopp (konto ${l.account_number}).`)
    }
    const currency = storedCurrencyCode(l.currency)
    if (!/^[A-Z]{3}$/.test(currency)) {
      return refused(`Valutakoden "${l.currency}" är ogiltig: ange tre bokstäver, till exempel EUR (konto ${l.account_number}).`)
    }
    const foreign = !isKronorCurrency(currency)
    const amountInCurrency = foreign && l.amount_in_currency != null ? roundOre(l.amount_in_currency) : null
    const exchangeRate = foreign ? (l.exchange_rate ?? null) : null
    if (foreign && (amountInCurrency === null || amountInCurrency <= 0 || exchangeRate === null || exchangeRate <= 0)) {
      return refused(`En rad i ${currency} måste ha belopp i valutan och kurs, båda över noll (konto ${l.account_number}).`)
    }
    added.push({
      account_number: l.account_number,
      debit_amount: debit,
      credit_amount: credit,
      line_description: l.line_description?.trim() ? l.line_description.trim() : null,
      dimensions: l.dimensions ?? {},
      currency,
      amount_in_currency: amountInCurrency,
      exchange_rate: exchangeRate,
    })
  }

  // Chart check: the RPC requires the account to exist (active or not); a
  // standard BAS account with no row is seeded at commit, anything else fails.
  const newAccounts = [...new Set(added.map((l) => l.account_number))]
  let wouldSeed: string[] = []
  if (newAccounts.length > 0) {
    const { data: chartRows, error: chartError } = await supabase
      .from('chart_of_accounts')
      .select('account_number')
      .eq('company_id', companyId)
      .in('account_number', newAccounts)
    if (chartError) {
      ctx.log.error('failed to read the chart for rättelse preview', new Error(chartError.message), { entryId })
      return { ok: false, code: 'JOURNAL_RATTELSE_FAILED' }
    }
    const inChart = new Set((chartRows ?? []).map((r) => r.account_number as string))
    const missing = newAccounts.filter((n) => !inChart.has(n))
    const unknown = missing.filter((n) => !getBASReference(n))
    if (unknown.length > 0) {
      return { ok: false, code: 'ACCOUNTS_NOT_IN_CHART', error: new AccountsNotInChartError(unknown) }
    }
    wouldSeed = missing
  }

  // Effective post-state: remaining lines plus the added ones.
  const struckSet = new Set(strikeIds)
  const remaining = lines.filter((l) => !struckSet.has(l.id)).map(toPreviewLine)
  const struck = struckRows.map(toPreviewLine)
  const resulting: PreviewLine[] = [...remaining, ...added]
  const { totalDebit, totalCredit, difference } = lineBalance(resulting)

  if (resulting.length < 2) {
    return refused(
      'Verifikationen måste ha minst två rader efter rättelsen. Använd "Återför (storno)" för att makulera hela verifikationen.',
    )
  }
  if (difference !== 0) {
    return { ok: false, code: 'JOURNAL_ENTRY_NOT_BALANCED', details: { total_debit: totalDebit, total_credit: totalCredit } }
  }
  if (totalDebit === 0) {
    return refused('Rättelsen skulle nollställa verifikationen. Använd "Återför (storno)" i stället.')
  }
  const struckKeys = struck.map(lineKey).sort()
  const addedKeys = added.map(lineKey).sort()
  if (struckKeys.length === addedKeys.length && struckKeys.every((k, i) => k === addedKeys[i])) {
    return { ok: false, code: 'MEANINGLESS_CORRECTION', error: new MeaninglessCorrectionError('identical_to_original') }
  }
  const importVat = await importVatRefusal(ctx, entry.source_type, resulting)
  if (importVat) return importVat

  // Reconciliation anchors. A reskontra side (15xx under a customer payment,
  // 24xx under a supplier payment) must keep its net, and a bank side may only
  // change to the exact linked bank amount (inline-rattelse-bank-leg.ts):
  // refused here as the RPC does.
  const netDelta = new Map<string, number>()
  for (const l of struck) netDelta.set(l.account_number, (netDelta.get(l.account_number) ?? 0) - (l.debit_amount - l.credit_amount))
  for (const l of added) netDelta.set(l.account_number, (netDelta.get(l.account_number) ?? 0) + (l.debit_amount - l.credit_amount))
  const changedAccounts = [...netDelta.entries()].filter(([, d]) => Math.abs(roundOre(d)) >= 0.005).map(([acc]) => acc)

  const anchors = await loadAnchors(supabase, companyId, entry)
  if (!anchors) {
    ctx.log.error('failed to read reconciliation anchors for rättelse preview', new Error('anchor read failed'), { entryId })
    return { ok: false, code: 'JOURNAL_RATTELSE_FAILED' }
  }
  for (const acc of changedAccounts) {
    if ((anchors.customerPayment && acc.startsWith('15')) || (anchors.supplierPayment && acc.startsWith('24'))) {
      return refused(
        `Raden mot konto ${acc} kan inte ändras: verifikationen är kopplad till en banktransaktion eller betalning. Använd rättelseverifikat (storno).`,
      )
    }
  }
  for (const acc of changedAccounts) {
    const onAccount = resulting.filter((l) => l.account_number === acc)
    const bankLeg = bankLegRefusal(anchors.bank, acc, roundOre(sumSide(onAccount, 'debit_amount') - sumSide(onAccount, 'credit_amount')))
    if (bankLeg) return refused(bankLeg)
  }

  const struckDebit = sumSide(struck, 'debit_amount')
  const addedDebit = sumSide(added, 'debit_amount')
  const warnings = personbilVatWarnings(resulting)

  return {
    ok: true,
    dryRun: true,
    preview: {
      journal_entry_id: entry.id,
      voucher: voucherLabel(entry),
      entry_date: entry.entry_date,
      description: entry.description,
      struck_lines: struck,
      added_lines: added,
      resulting_lines: resulting,
      total_debit: totalDebit,
      total_credit: totalCredit,
      struck_total_debit: struckDebit,
      added_total_debit: addedDebit,
      // The amount this rättelse moves: the larger of what is struck and
      // what is added. Read by the unattended-commit ceiling.
      changed_amount_sek: Math.max(struckDebit, addedDebit),
      would_seed_accounts: wouldSeed,
      anchored_to: {
        bank_transaction: anchors.bank.linked,
        customer_payment: anchors.customerPayment,
        supplier_payment: anchors.supplierPayment,
      },
      will: `strike ${struck.length} line(s) and add ${added.length} line(s) inside the same verifikat, logging the struck originals with who and when (BFL 5 kap 5 §); no new verifikat, no voucher number`,
      ...(warnings.length > 0 ? { warnings } : {}),
    },
  }
}

/**
 * A booked salary run's verifikat, while Korrigera lönekörning can correct
 * the run: refused by the rule correctEntry runs (own-correction-flow.ts), as
 * correct_entry_lines_inline refuses it at commit (migration 20261128150000)
 * and correct_entry_metadata a date change of it (20261128170000).
 * Its own period is open here, so the rättelse is not moved. Asked for
 * salary_payment only: an opening balance is corrected inline (its own flow
 * uses this RPC), and the excluded types never reach here. Fails closed when
 * the run cannot be read.
 */
async function salaryRunRefusal(ctx: OperationContext, entry: PostedEntryRow): Promise<Failure | null> {
  if (entry.source_type !== 'salary_payment') return null
  try {
    await assertNoOwnCorrectionFlow(ctx.supabase, ctx.companyId, entry, { moved: false })
    return null
  } catch (err) {
    if (err instanceof SalaryRunCorrectionOwnFlowError) return { ok: false, code: err.code, error: err }
    ctx.log.error('failed to read the salary run for rättelse preview', toError(err), { entryId: entry.id })
    return { ok: false, code: 'JOURNAL_RATTELSE_FAILED' }
  }
}

/**
 * Half of a month end's currency revaluation pair (month-end-revaluation-shape.ts):
 * its lines and its date are never corrected inline, as correct_entry_lines_inline
 * and correct_entry_metadata refuse them at commit (migration 20261210021600):
 * the pair is undone only whole, by a storno of the half on its own date and
 * the month end revalued again. The shape is read from the verifikat and the
 * year already loaded; a verifikat of the shape is a half only while the
 * other half is linked to it in the same company and year
 * (hasMonthEndRevaluationPartner). Fails closed when that cannot be read.
 */
async function monthEndPairRefusal(ctx: OperationContext, entry: PostedEntryRow, period: PeriodRow): Promise<Failure | null> {
  if (entry.source_type !== 'currency_revaluation' || !hasMonthEndRevaluationShape(entry, period)) return null
  try {
    const paired = await hasMonthEndRevaluationPartner(
      ctx.supabase, ctx.companyId, entry, 'load_month_end_revaluation_pair',
    )
    if (!paired) return null
  } catch (err) {
    ctx.log.error('failed to read the month end revaluation pair for rättelse preview', toError(err), { entryId: entry.id })
    return { ok: false, code: 'JOURNAL_RATTELSE_FAILED' }
  }
  const pair = new MonthlyRevaluationCorrectionRefusedError(entry.id)
  return { ok: false, code: pair.code, error: pair }
}

/**
 * The verifikat a K3 transition was booked with (k3_transitions names it):
 * its lines and its date are never corrected inline, as
 * correct_entry_lines_inline and correct_entry_metadata refuse them at commit
 * (migration 20261210142317); a storno opens the transition again and it is
 * booked again. Read through k3TransitionRecordsVoucher, the pointer the
 * verifikat page reads too. Fails closed when the transition cannot be read.
 */
async function k3TransitionRefusal(
  ctx: OperationContext,
  entry: Pick<PostedEntryRow, 'id' | 'source_type'>,
  code: typeof K3_TRANSITION_LINES | typeof K3_TRANSITION_DATE,
): Promise<Failure | null> {
  try {
    const recorded = await k3TransitionRecordsVoucher(ctx.supabase, ctx.companyId, entry)
    return recorded ? { ok: false, code, details: { journal_entry_id: entry.id } } : null
  } catch (err) {
    ctx.log.error('failed to read the K3 transition for rättelse preview', toError(err), { entryId: entry.id })
    return { ok: false, code: 'JOURNAL_RATTELSE_FAILED' }
  }
}

async function loadAnchors(
  supabase: SupabaseClient,
  companyId: string,
  entry: PostedEntryRow,
): Promise<{ bank: BankAnchor; customerPayment: boolean; supplierPayment: boolean } | null> {
  const [bank, invoicePayments, supplierPayments] = await Promise.all([
    loadBankAnchor(supabase, companyId, entry),
    supabase.from('invoice_payments').select('id').eq('journal_entry_id', entry.id).limit(1),
    supabase.from('supplier_invoice_payments').select('id').eq('journal_entry_id', entry.id).limit(1),
  ])
  // A failed read is not "no anchor": null, and the preview refuses.
  if (!bank || invoicePayments.error || supplierPayments.error) return null
  return {
    bank,
    customerPayment: (invoicePayments.data ?? []).length > 0,
    supplierPayment: (supplierPayments.data ?? []).length > 0,
  }
}

// ---------------------------------------------------------------------------
// Redate: storno + re-post on a new date (the recordate flow)
// ---------------------------------------------------------------------------

export interface RedateInput {
  new_entry_date: string
  allow_deep_chain?: boolean
}

export interface RedateResult {
  reversal: JournalEntry
  corrected: JournalEntry
}

function bookkeepingFailure(err: unknown): Failure {
  const code = (err as { code?: unknown }).code
  return { ok: false, code: typeof code === 'string' ? code : 'BOOKKEEPING_DATABASE_ERROR', error: err }
}

/**
 * Move a posted verifikat to another date (recordateEntry: storno and the
 * same lines on the new date).
 *
 * Posting port (step 2i): through postingPort.correctJournalEntry, which
 * hands recordateEntry its arguments unchanged and, while POSTING_EVENTS is
 * shadow or strict, records ledger.storno and ledger.correction of the
 * verifikat, each linked to its new verifikat before its number is drawn.
 * `options.posting` is what the door saw (its link basis, which reads the
 * approval being committed: the kernel may not), called only while the port
 * is on.
 */
export async function redateJournalEntry(
  ctx: OperationContext,
  entryId: string,
  input: RedateInput,
  options: { dryRun?: boolean; posting?: () => { linkBasis?: LinkBasisColumns } } = {},
): Promise<OperationOutcome<RedateResult>> {
  if (options.dryRun) return previewRedate(ctx, entryId, input)
  try {
    const result = await postingPort.correctJournalEntry({
      supabase: ctx.supabase,
      companyId: ctx.companyId,
      userId: ctx.userId,
      entryId,
      ...correctionBusinessEvents({ entryId, occurredOn: todayIsoStockholm, linkBasis: () => options.posting?.().linkBasis }),
      correction: { newDate: input.new_entry_date, options: { allowDeepChain: input.allow_deep_chain } },
    })
    return { ok: true, data: result }
  } catch (err) {
    if (!isBookkeepingError(err)) {
      ctx.log.error('recordate failed', toError(err), { entryId })
    }
    return bookkeepingFailure(err)
  }
}

interface FullLineRow {
  account_number: string
  debit_amount: number | string
  credit_amount: number | string
  line_description: string | null
  currency: string | null
  amount_in_currency: number | string | null
  dimensions: Record<string, string> | null
  sort_order: number
}

const REDATE_LINE_COLUMNS =
  'account_number, debit_amount, credit_amount, line_description, currency, amount_in_currency, dimensions, sort_order'

async function previewRedate(
  ctx: OperationContext,
  entryId: string,
  input: RedateInput,
): Promise<OperationOutcome<RedateResult>> {
  const { supabase, companyId } = ctx
  const { data, error } = await supabase
    .from('journal_entries')
    .select(
      `id, status, entry_date, description, source_type, source_id, fiscal_period_id, voucher_series, voucher_number, correction_of_id, reverses_id, lines:journal_entry_lines(${REDATE_LINE_COLUMNS})`,
    )
    .eq('id', entryId)
    .eq('company_id', companyId)
    .maybeSingle()
  if (error && error.code !== '22P02') {
    ctx.log.error('failed to load journal entry for redate preview', new Error(error.message), { entryId })
    // Not bookkeepingFailure: dbError carries the SQLSTATE as its code.
    return { ok: false, code: 'BOOKKEEPING_DATABASE_ERROR', error: dbError(error, 'Failed to load the journal entry for the redate preview') }
  }
  if (!data) return bookkeepingFailure(new JournalEntryNotFoundError())
  const original = await withAllLines(
    supabase,
    data as PostedEntryRow & {
      correction_of_id: string | null
      reverses_id: string | null
      lines: FullLineRow[] | null
    },
    REDATE_LINE_COLUMNS,
  )
  if (original.status !== 'posted') return bookkeepingFailure(new CannotCorrectNonPostedError(original.status))
  // Its storno in a later open period already took it out (storno-target.ts):
  // the redate's own storno would be refused at commit.
  const stornoed = await stornoedRefusal(ctx, entryId)
  if (stornoed) return stornoed
  if (input.new_entry_date === original.entry_date) {
    return bookkeepingFailure(new MeaninglessCorrectionError('no_date_change'))
  }

  // Target: the same two-layer classification recordateEntry runs.
  const target = await resolvePeriodStatusForDate(supabase, companyId, input.new_entry_date)
  if (target.status === 'closed') return bookkeepingFailure(new TargetPeriodClosedError(input.new_entry_date))
  if (target.status === 'locked') {
    return bookkeepingFailure(new TargetPeriodLockedError(input.new_entry_date, target.lock_date))
  }
  if (!target.period_id) return bookkeepingFailure(new NoOpenPeriodForDateError(input.new_entry_date))

  // Source: the storno lands on the ORIGINAL date and period, so that period
  // must still be writable (the lock triggers would refuse it at commit).
  const sourceLock = await checkPeriodLock(supabase, companyId, original.entry_date)
  if (sourceLock.locked) {
    return {
      ok: false,
      code: 'PERIOD_LOCKED',
      details: {
        reason: sourceLock.reason,
        fiscal_period_id: sourceLock.fiscal_period_id ?? original.fiscal_period_id,
        entry_date: original.entry_date,
      },
    }
  }

  // Read whatever the caller said: the preview states it for who approves.
  const chain = await correctionChainDepth(supabase, companyId, original)
  const chainDepth = chain.depth
  if (!input.allow_deep_chain && chainDepth >= CORRECTION_CHAIN_GUARD_DEPTH) {
    return bookkeepingFailure(new CorrectionChainTooDeepError(chain.depth, chain.rootVoucher))
  }

  // The verifikat a booked transition to K3 was posted with: its storno would
  // open the transition again, and the copy would book its adjustment as an
  // ordinary verifikat (own-correction-flow.ts), so recordateEntry refuses it
  // before anything is written. The year's currency revaluation too: the copy
  // would not count as one, and the close would value the year again beside
  // it. A redate is never moved: its storno lands on the original's date, open
  // here, or is refused above.
  try {
    await refuseK3TransitionCorrection(supabase, companyId, original)
    await refuseCurrencyRevaluationCorrection(supabase, companyId, original, { moved: false })
  } catch (err) {
    return bookkeepingFailure(err)
  }

  const lines = (original.lines ?? []).slice().sort((a, b) => a.sort_order - b.sort_order)
  const unresolvable = await findUnresolvableAccounts(
    supabase,
    companyId,
    lines.map((l) => l.account_number),
  )
  if (unresolvable.length > 0) return bookkeepingFailure(new AccountsNotInChartError(unresolvable))

  const copied = lines.map((l) => ({
    account_number: l.account_number,
    debit_amount: roundOre(Number(l.debit_amount) || 0),
    credit_amount: roundOre(Number(l.credit_amount) || 0),
    line_description: l.line_description,
    currency: l.currency ?? 'SEK',
    dimensions: l.dimensions ?? {},
  }))
  const storno = copied.map((l) => ({
    ...l,
    debit_amount: l.credit_amount,
    credit_amount: l.debit_amount,
    line_description: `Storno: ${l.line_description ?? ''}`,
  }))
  const totalDebit = roundOre(copied.reduce((s, l) => s + l.debit_amount, 0))
  const series = original.voucher_series || 'A'

  return {
    ok: true,
    dryRun: true,
    preview: {
      journal_entry_id: original.id,
      voucher: voucherLabel(original),
      old_entry_date: original.entry_date,
      new_entry_date: input.new_entry_date,
      source_fiscal_period_id: original.fiscal_period_id,
      target_fiscal_period_id: target.period_id,
      voucher_series: series,
      // What the approval posts: the whole verifikat twice (storno and the
      // re-posted copy). Read by the unattended-commit ceiling.
      total_debit: totalDebit,
      chain_depth: chainDepth,
      storno: {
        entry_date: original.entry_date,
        fiscal_period_id: original.fiscal_period_id,
        description: `Storno: ${original.description}`,
        lines: storno,
      },
      corrected: {
        entry_date: input.new_entry_date,
        fiscal_period_id: target.period_id,
        description: `Rättelse: ${original.description}`,
        lines: copied,
      },
      will: `post a storno of ${voucherLabel(original) ?? 'the verifikat'} on ${original.entry_date} and a copy with the same lines on ${input.new_entry_date}, mark the original reversed and move its underlag and bank links to the copy (BFL 5 kap 5 §); two new voucher numbers in series ${series}`,
    },
  }
}

// ---------------------------------------------------------------------------
// Rättelse log (read)
// ---------------------------------------------------------------------------

export interface RattelseLogRow extends Record<string, unknown> {
  id: string
  rattelse_type: string
  actor: string | null
  actor_label: string | null
}

/**
 * The entry's inline rättelse history, newest first, each row with the
 * actor's profile label. `profilesClient` reads profiles, whose RLS is
 * self-only: the dashboard hands a service-role factory, the v1/MCP doors
 * already run on one. Best-effort: a failed label lookup leaves labels null.
 */
export async function getJournalEntryRattelseLog(
  ctx: OperationContext,
  entryId: string,
  profilesClient: () => Pick<SupabaseClient, 'from'> = () => ctx.supabase,
): Promise<OperationOutcome<RattelseLogRow[]>> {
  // Ownership gate: 404 for entries outside the caller's company, so the
  // empty-log response cannot be used to probe entry existence cross-tenant.
  const { data: entry, error: entryError } = await ctx.supabase
    .from('journal_entries')
    .select('id')
    .eq('id', entryId)
    .eq('company_id', ctx.companyId)
    .maybeSingle()
  if (entryError) return { ok: false, code: 'JOURNAL_RATTELSE_LOG_FAILED' }
  if (!entry) return { ok: false, code: 'JOURNAL_ENTRY_NOT_FOUND' }

  const { data, error } = await ctx.supabase
    .from('journal_entry_rattelse_log')
    .select('id, rattelse_type, old_description, new_description, old_entry_date, new_entry_date, struck_lines, added_lines, actor, created_at, source, external_signature')
    .eq('company_id', ctx.companyId)
    .eq('journal_entry_id', entryId)
    .order('created_at', { ascending: false })
  if (error) return { ok: false, code: 'JOURNAL_RATTELSE_LOG_FAILED' }

  const rows = (data ?? []) as ({ actor: string | null } & Record<string, unknown>)[]
  const actorIds = Array.from(new Set(rows.map((r) => r.actor).filter((a): a is string => !!a)))
  let labels = new Map<string, string>()
  if (actorIds.length > 0) {
    try {
      labels = await resolveUserLabelsFromProfiles(profilesClient(), actorIds, ctx.companyId)
    } catch {
      labels = new Map()
    }
  }
  return {
    ok: true,
    data: rows.map((row) => ({
      ...row,
      id: row.id as string,
      rattelse_type: row.rattelse_type as string,
      actor: row.actor,
      actor_label: row.actor ? (labels.get(row.actor) ?? null) : null,
    })),
  }
}
