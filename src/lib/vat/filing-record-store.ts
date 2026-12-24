/**
 * Reads and writes of the momsdeklaration filing record (issues #2746,
 * #2786). See filing-record.ts for why the record is the period's completed
 * moms deadline and how a period is keyed.
 *
 * Server-only: takes a Supabase client (cookie session for the dashboard
 * routes, service role for the v1 and MCP doors) and filters every query by
 * company_id, RLS or not.
 *
 * Every entry point reads the company's VAT settings and recorded räkenskapsår
 * first: the fiscal-year end month places a yearly period (its tax_period label
 * and its dates), and the rest builds a missing deadline row the way the
 * generator would. The three cadences then take one path; only periodRange
 * branches on yearly.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import {
  fiscalYearEndKey,
  fiscalYearEndMonthIn,
  fiscalYearForDeadlines,
  fiscalYearsEndingIn,
  getVatDeadlineForPeriod,
  helarsmomsPeriodOf,
  type FiscalPeriodRowForDeadlines,
  type VatDeadlineCalculationSettings,
} from '@/lib/tax/deadline-config'
import { createLinkedReportPeriod } from '@/lib/tax/deadline-generator'
import { readRecordedEuTradeYears } from '@/lib/tax/fiscal-year-eu-trade'
import { readIncomeReturnAnswer } from '@/lib/company/income-return-answer'
import { readVatByraanstand } from '@/lib/company/vat-byraanstand'
import { helarsmomsHasEuTrade } from '@/lib/reports/eu-trade'
import { createLogger } from '@/lib/logger'
import { adjustDeadlineToNextBankingDay } from '@/lib/tax/swedish-holidays'
import { formatDateISO } from '@/lib/calendar/utils'
import { todayIsoStockholm, isPastDue, hasEnded } from '@/lib/dates/iso'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { ID_READ_CHUNK } from '@/lib/supabase/read-in-slices'
import { chunk } from '@/lib/utils'
import {
  VAT_FILING_DEADLINE_TYPES,
  indexVatFilings,
  parseVatFilingReference,
  vatFilingDateProblem,
  vatFilingDeadlineType,
  vatFilingKey,
  vatFilingLabelFiscalYearEndMonth,
  vatFilingPeriodFromTaxPeriod,
  vatFilingPeriodRange,
  vatFilingTaxPeriod,
  vatPeriodsOfBooks,
  vatSubmissionStateKey,
  withVatFilingReference,
  type VatFilingDateProblem,
  type VatFilingPeriodType,
  type VatFilingRecord,
  type VatPeriodKey,
} from './filing-record'
import { compareVatPeriods } from './period-defaults'

const log = createLogger('vat/filing-record-store')

/**
 * Whether the nightly job recorded EU trade for the helårsmoms period ending
 * in that month. A failed read is logged and read as not recorded: the date
 * only places a row the generator has not written, and a filing or the
 * forecast must not fail over it.
 */
async function recordedEuTrade(supabase: SupabaseClient, companyId: string, key: string): Promise<boolean> {
  try {
    return ((await readRecordedEuTradeYears(supabase, companyId)).byCompany.get(companyId) ?? []).includes(key)
  } catch (err) {
    log.warn('recorded EU trade could not be read; the helårsmoms date follows the setting', {
      companyId,
      error: err instanceof Error ? err.message : String(err),
    })
    return false
  }
}

export type VatFilingErrorCode =
  | 'VAT_FILING_PERIOD_NOT_ENDED'
  | 'VAT_FILING_DATE_BEFORE_PERIOD_END'
  | 'VAT_FILING_DATE_IN_FUTURE'
  | 'VAT_FILING_NOT_FOUND'
  | 'VAT_FILING_CONFIRMED_BY_SKATTEVERKET'
  // The deadline row changed between the read and the guarded write for a
  // reason other than a Skatteverket confirmation: safe to retry as is.
  | 'CONFLICT'

export interface VatFilingPeriodInput {
  periodType: VatFilingPeriodType
  /** Calendar year of the period; for yearly, the year the räkenskapsår ends. */
  year: number
  /** 1-12 monthly, 1-4 quarterly, 1 yearly. */
  period: number
}

export interface MarkVatPeriodFiledInput extends VatFilingPeriodInput {
  /** Swedish calendar date the declaration was filed, `YYYY-MM-DD`. */
  filedOn: string
  /** Skatteverket's reference: undefined keeps the stored one, null clears it. */
  reference?: string | null
  /** Attribution on a row this call creates; never overwrites an existing one. */
  userId?: string | null
}

export type MarkVatPeriodFiledResult =
  | {
      ok: true
      record: VatFilingRecord
      /** True when no deadline row existed for the period and one was created. */
      created: boolean
      /** False when the period was already confirmed at Skatteverket and left as is. */
      changed: boolean
    }
  | { ok: false; code: VatFilingErrorCode }

export type UnmarkVatPeriodFiledResult =
  | { ok: true; deadline_id: string }
  | { ok: false; code: 'VAT_FILING_NOT_FOUND' | 'VAT_FILING_CONFIRMED_BY_SKATTEVERKET' }

/** The period as a caller named it, placed in time. */
export interface VatFilingPeriodPlacement {
  period_type: VatFilingPeriodType
  year: number
  period: number
  tax_period: string
  period_start: string
  period_end: string
}

/**
 * What marking would do, without doing it: the dry run of the v1 door and
 * the preview an MCP approver sees. `effect` is `create` (no deadline row
 * yet), `update` (the row is completed or re-dated), or `unchanged` (the
 * period is confirmed at Skatteverket, which a manual mark never relabels).
 */
export type MarkVatPeriodFiledPreview =
  | {
      ok: true
      would_mark: VatFilingPeriodPlacement & { filed_on: string; reference: string | null }
      effect: 'create' | 'update' | 'unchanged'
      current: VatFilingRecord | null
    }
  | { ok: false; code: VatFilingErrorCode }

/** What unmarking would do: the record it would put back to pending. */
export type UnmarkVatPeriodFiledPreview =
  | { ok: true; would_unmark: VatFilingPeriodPlacement; current: VatFilingRecord }
  | { ok: false; code: 'VAT_FILING_NOT_FOUND' | 'VAT_FILING_CONFIRMED_BY_SKATTEVERKET' }

/**
 * The row shape every query here selects. The select strings are repeated as
 * literals at each call site on purpose: tests/schema/no-phantom-columns
 * checks selected columns against the schema and cannot see through a
 * shared constant.
 */
interface DeadlineRow {
  id: string
  tax_deadline_type: string | null
  tax_period: string | null
  is_completed: boolean | null
  completed_at: string | null
  status: string | null
  notes: string | null
  due_date: string | null
}

/** The company_settings columns a filing needs. */
interface FilingSettingsRow {
  entity_type: string | null
  fiscal_year_start_month: number | null
  vat_taxable_base_over_40m: boolean | null
  vat_has_eu_trade: boolean | null
  vat_filing_method: string | null
  /** The saved redovisningsperiod: 'monthly', 'quarterly' or 'yearly'. */
  moms_period: string | null
}

interface FilingSettings {
  row: FilingSettingsRow | null
  /** The recorded räkenskapsår: the span of the books. */
  years: FiscalPeriodRowForDeadlines[]
  /** Month (1-12) the räkenskapsår ending in a year ends: places yearly periods. */
  fiscalYearEndMonth: (year: number) => number
  /** Month (1-12) the räkenskapsår a stored label names ends (vatFilingLabelFiscalYearEndMonth). */
  labelFiscalYearEndMonth: (taxPeriod: string, year: number) => number
  /** First day of the räkenskapsår ending in that month of that year, when one does. */
  fiscalYearStart: (year: number, endMonth: number) => string | null
}

async function loadFilingSettings(
  supabase: SupabaseClient,
  companyId: string,
): Promise<FilingSettings> {
  const { data, error } = await supabase
    .from('company_settings')
    .select('entity_type, fiscal_year_start_month, vat_taxable_base_over_40m, vat_has_eu_trade, vat_filing_method, moms_period')
    .eq('company_id', companyId)
    .maybeSingle()
  if (error) throw error
  const row = (data as FilingSettingsRow | null) ?? null
  const { data: years, error: yearsError } = await supabase
    .from('fiscal_periods')
    .select('name, period_start, period_end')
    .eq('company_id', companyId)
  if (yearsError) throw yearsError
  const recorded = (years ?? []) as FiscalPeriodRowForDeadlines[]
  const calendar = {
    ...row,
    fiscal_years: recorded.map(fiscalYearForDeadlines),
  }
  return {
    row,
    years: recorded,
    fiscalYearEndMonth: (year) => fiscalYearEndMonthIn(year, calendar),
    labelFiscalYearEndMonth: (taxPeriod, year) =>
      vatFilingLabelFiscalYearEndMonth(
        taxPeriod,
        fiscalYearEndMonthIn(year, calendar),
        fiscalYearsEndingIn([year], calendar)
          .map((fy) => helarsmomsPeriodOf(fy, calendar).endMonth)
          .filter((month) => month !== 12),
      ),
    fiscalYearStart: (year, endMonth) =>
      fiscalYearsEndingIn([year], calendar).find((fy) => fy.endMonth === endMonth)?.start ?? null,
  }
}

/**
 * The period's first and last day. A helårsmoms period is the räkenskapsår
 * itself, of whatever length (BFL 3 kap.): a change to a filed period is read
 * over this range (lib/vat/filed-period-changes.ts), so an extended first year
 * counts from its own first day.
 */
function periodRange(
  periodType: VatFilingPeriodInput['periodType'],
  year: number,
  period: number,
  endMonth: number,
  settings: FilingSettings,
): { start: string; end: string } {
  const range = vatFilingPeriodRange(periodType, year, period, endMonth)
  if (periodType !== 'yearly') return range
  return { ...range, start: settings.fiscalYearStart(year, endMonth) ?? range.start }
}

function placement(input: VatFilingPeriodInput, settings: FilingSettings): VatFilingPeriodPlacement {
  const endMonth = settings.fiscalYearEndMonth(input.year)
  const range = periodRange(input.periodType, input.year, input.period, endMonth, settings)
  return {
    period_type: input.periodType,
    year: input.year,
    period: input.period,
    tax_period: vatFilingTaxPeriod(input.periodType, input.year, input.period, endMonth),
    period_start: range.start,
    period_end: range.end,
  }
}

/**
 * A manual filing is stored at noon UTC on the filed date so the Stockholm
 * calendar day read back is the day the user entered, whatever the server's
 * clock offset. Rows completed by the kvittens cron carry the real instant.
 */
function filedOnToCompletedAt(filedOn: string): string {
  return `${filedOn}T12:00:00.000Z`
}

function toRecord(row: DeadlineRow, settings: FilingSettings): VatFilingRecord | null {
  const parsed = vatFilingPeriodFromTaxPeriod(row.tax_period)
  if (!parsed || !row.completed_at) return null
  const taxPeriod = row.tax_period as string
  const range = periodRange(
    parsed.period_type,
    parsed.year,
    parsed.period,
    settings.labelFiscalYearEndMonth(taxPeriod, parsed.year),
    settings,
  )
  return {
    deadline_id: row.id,
    ...parsed,
    tax_period: taxPeriod,
    period_start: range.start,
    period_end: range.end,
    filed_on: todayIsoStockholm(new Date(row.completed_at)),
    source: row.status === 'confirmed' ? 'skatteverket' : 'manual',
    reference: parseVatFilingReference(row.notes),
  }
}

/**
 * The record of a filing Skatteverket has confirmed (kvittens observed), or
 * null for any other row state. The one state manual actions must not touch;
 * the guarded updates below filter on its exact negation.
 */
function confirmedRecord(row: DeadlineRow, settings: FilingSettings): VatFilingRecord | null {
  return row.is_completed && row.status === 'confirmed' ? toRecord(row, settings) : null
}

/** Every VAT period the company has on record as filed, newest first. */
export async function listVatFilings(
  supabase: SupabaseClient,
  companyId: string,
): Promise<VatFilingRecord[]> {
  const [settings, { data, error }] = await Promise.all([
    loadFilingSettings(supabase, companyId),
    supabase
      .from('deadlines')
      .select('id, tax_deadline_type, tax_period, is_completed, completed_at, status, notes, due_date')
      .eq('company_id', companyId)
      .in('tax_deadline_type', [...VAT_FILING_DEADLINE_TYPES])
      .eq('is_completed', true)
      .is('dismissed_at', null)
      .order('completed_at', { ascending: false }),
  ])
  if (error) throw error
  const records: VatFilingRecord[] = []
  for (const row of (data ?? []) as DeadlineRow[]) {
    const record = toRecord(row, settings)
    if (record) records.push(record)
  }
  return records
}

/** The record of one period as filed, or null when none is on record. */
export async function vatFilingOnRecord(
  supabase: SupabaseClient,
  companyId: string,
  { periodType, year, period }: VatFilingPeriodInput,
): Promise<VatFilingRecord | null> {
  return indexVatFilings(await listVatFilings(supabase, companyId)).get(vatFilingKey(periodType, year, period)) ?? null
}

/**
 * Why ticking a deadline off cannot stand, or null when it can. A ticked
 * moms deadline is the period's filing record, filed the day of the tick
 * (toRecord) or the day the tick names (`filedOn`), so the tick holds the
 * date rule every other way of recording a filing holds: a declaration is
 * filed after its period ends.
 * Any other deadline, and a moms deadline whose label names no period (it
 * never reads as a filing), is never refused here.
 */
export async function vatDeadlineTickProblem(
  supabase: SupabaseClient,
  companyId: string,
  deadline: { tax_deadline_type: string | null | undefined; tax_period: string | null | undefined },
  { today = todayIsoStockholm(), filedOn = today }: { today?: string; filedOn?: string } = {},
): Promise<VatFilingDateProblem | null> {
  if (!(VAT_FILING_DEADLINE_TYPES as readonly string[]).includes(deadline.tax_deadline_type ?? '')) return null
  const parsed = vatFilingPeriodFromTaxPeriod(deadline.tax_period)
  if (!parsed || !deadline.tax_period) return null
  const settings = await loadFilingSettings(supabase, companyId)
  return vatFilingDateProblem(
    { periodType: parsed.period_type, year: parsed.year, period: parsed.period, filedOn },
    today,
    settings.labelFiscalYearEndMonth(deadline.tax_period, parsed.year),
  )
}

/**
 * The deadline row that represents the period, completed or not. Every moms
 * cadence is searched on purpose: tax_period formats differ per cadence, so
 * the period key alone is unambiguous, and a row left behind by a cadence
 * change is still the period's record. A completed row wins over a pending
 * one: the generator can leave a stale pending row next to the filing record
 * (it inserts the replacement before deleting, and never deletes a past-due
 * row), and the filing record is the one every writer must see.
 */
async function findPeriodRow(
  supabase: SupabaseClient,
  companyId: string,
  input: VatFilingPeriodInput,
  settings: FilingSettings,
): Promise<DeadlineRow | null> {
  const { data, error } = await supabase
    .from('deadlines')
    .select('id, tax_deadline_type, tax_period, is_completed, completed_at, status, notes, due_date')
    .eq('company_id', companyId)
    .in('tax_deadline_type', [...VAT_FILING_DEADLINE_TYPES])
    .eq('tax_period', vatFilingTaxPeriod(input.periodType, input.year, input.period, settings.fiscalYearEndMonth(input.year)))
    .is('dismissed_at', null)
    .order('is_completed', { ascending: false })
    .order('created_at', { ascending: true })
    .limit(1)
    .maybeSingle()
  if (error) throw error
  return (data as DeadlineRow | null) ?? null
}

/** The partial unique index that allows one live filing record per period (20261109060000). */
const VAT_FILING_PERIOD_UNIQUE_INDEX = 'idx_deadlines_vat_filing_period_unique'

/**
 * Another writer completed the period between our read and our write (two
 * kvittens reads, or a manual mark racing one): the database kept one filing
 * record and refused ours. The caller reads again and takes the existing-row
 * path, which returns a confirmation unchanged or upgrades a manual mark.
 */
function isPeriodRecordConflict(error: unknown): boolean {
  const e = error as { code?: string; message?: string } | null
  return e?.code === '23505' && (e.message ?? '').includes(VAT_FILING_PERIOD_UNIQUE_INDEX)
}

/**
 * The shared first half of marking: the date rules, then the period's row.
 * The dry run stops here; the write continues from the same state.
 */
async function resolveMark(
  supabase: SupabaseClient,
  companyId: string,
  input: MarkVatPeriodFiledInput,
  today: string,
): Promise<
  | { ok: false; code: VatFilingErrorCode }
  | { ok: true; settings: FilingSettings; existing: DeadlineRow | null }
> {
  const settings = await loadFilingSettings(supabase, companyId)
  const problem = vatFilingDateProblem(input, today, settings.fiscalYearEndMonth(input.year))
  if (problem) return { ok: false, code: problem }
  const existing = await findPeriodRow(supabase, companyId, input, settings)
  return { ok: true, settings, existing }
}

/**
 * What markVatPeriodFiled would do, with the same checks and reads and no
 * write: the refusal the real call would give, or the record it would leave.
 */
export async function previewMarkVatPeriodFiled(
  supabase: SupabaseClient,
  companyId: string,
  input: MarkVatPeriodFiledInput,
  opts: { today?: string } = {},
): Promise<MarkVatPeriodFiledPreview> {
  const resolved = await resolveMark(supabase, companyId, input, opts.today ?? todayIsoStockholm())
  if (!resolved.ok) return resolved
  const { settings, existing } = resolved
  const current = existing?.is_completed ? toRecord(existing, settings) : null
  const confirmed = existing ? confirmedRecord(existing, settings) : null
  const reference =
    input.reference === undefined
      ? parseVatFilingReference(existing?.notes)
      : input.reference?.trim() || null
  return {
    ok: true,
    would_mark: { ...placement(input, settings), filed_on: input.filedOn, reference },
    effect: confirmed ? 'unchanged' : existing ? 'update' : 'create',
    current,
  }
}

/**
 * Record that the period's momsdeklaration has been filed, outside the
 * Skatteverket connection (skatteverket.se by hand, another system, an
 * ombud). Completes the period's moms deadline with status 'submitted'; when
 * the company has no deadline row for the period (deadlines never generated,
 * or the period predates the generator's window) one is created so the
 * record exists either way. The generator keeps completed rows, so the
 * record survives regeneration.
 *
 * A period already confirmed at Skatteverket (kvittens observed by the cron)
 * is returned unchanged: the receipt is the stronger fact.
 */
export async function markVatPeriodFiled(
  supabase: SupabaseClient,
  companyId: string,
  input: MarkVatPeriodFiledInput,
  opts: { today?: string } = {},
): Promise<MarkVatPeriodFiledResult> {
  try {
    return await markVatPeriodFiledOnce(supabase, companyId, input, opts)
  } catch (error) {
    if (!isPeriodRecordConflict(error)) throw error
    return markVatPeriodFiledOnce(supabase, companyId, input, opts)
  }
}

async function markVatPeriodFiledOnce(
  supabase: SupabaseClient,
  companyId: string,
  input: MarkVatPeriodFiledInput,
  opts: { today?: string },
): Promise<MarkVatPeriodFiledResult> {
  const resolved = await resolveMark(supabase, companyId, input, opts.today ?? todayIsoStockholm())
  if (!resolved.ok) return resolved
  const { settings, existing } = resolved
  const now = new Date().toISOString()

  if (existing) {
    const confirmed = confirmedRecord(existing, settings)
    if (confirmed) return { ok: true, record: confirmed, created: false, changed: false }

    // The "never overwrite a Skatteverket confirmation" rule lives in the
    // UPDATE's own filter, not only in the read above: the kvittens cron can
    // confirm this very row between our read and our write, and an update
    // keyed on id alone would then relabel a receipted filing as a manual
    // one (and make it unmarkable). The filter is the negation of
    // confirmedRecord(): completed AND confirmed is the one state we refuse.
    const { data, error } = await supabase
      .from('deadlines')
      .update({
        is_completed: true,
        completed_at: filedOnToCompletedAt(input.filedOn),
        status: 'submitted',
        status_changed_at: now,
        notes: withVatFilingReference(existing.notes, input.reference),
      })
      .eq('id', existing.id)
      .eq('company_id', companyId)
      .or('is_completed.eq.false,status.is.null,status.neq.confirmed')
      .select('id, tax_deadline_type, tax_period, is_completed, completed_at, status, notes, due_date')
      .maybeSingle()
    if (error) throw error
    if (!data) {
      // Zero rows: the row changed under us. If Skatteverket confirmed it,
      // that is the answer; anything else (the generator replaced a pending
      // row mid-flight) is a conflict the caller retries.
      const current = await findPeriodRow(supabase, companyId, input, settings)
      const nowConfirmed = current ? confirmedRecord(current, settings) : null
      if (nowConfirmed) return { ok: true, record: nowConfirmed, created: false, changed: false }
      return { ok: false, code: 'CONFLICT' }
    }
    const record = toRecord(data as DeadlineRow, settings)
    if (!record) throw new Error('vat filing: updated deadline row did not read back as a filing')
    return { ok: true, record, created: false, changed: true }
  }

  // No row: build one the way the generator would, already completed.
  const created = await insertCompletedPeriodRow(supabase, companyId, input, settings, {
    status: 'submitted',
    completedAt: filedOnToCompletedAt(input.filedOn),
    notes: withVatFilingReference(null, input.reference),
    userId: input.userId ?? null,
  })
  const record = toRecord(created, settings)
  if (!record) throw new Error('vat filing: inserted deadline row did not read back as a filing')
  return { ok: true, record, created: true, changed: true }
}

/** The period placed in time, with the day it is due and whether it is on record as filed. */
export interface VatPeriodDeadline extends VatFilingPeriodPlacement {
  /**
   * YYYY-MM-DD the declaration is due, which is also the day its payment
   * must be on the skattekonto (62 kap. 3 § SFL): the period's deadline row
   * when there is one (the date the deadline list shows), else the date the
   * generator would give it. Null when no date can be placed (a yearly
   * period without the company's legal form or filing profile).
   */
  due_date: string | null
  /** The period's moms deadline is completed: filed through the connection or marked by hand. */
  filed: boolean
  /** The deadline list shows the period: it has a row, and nobody dismissed it. */
  listed: boolean
}

/** The period's due date and filing state, read the way the filing record reads them. */
export async function vatPeriodDeadline(
  supabase: SupabaseClient,
  companyId: string,
  input: VatFilingPeriodInput,
): Promise<VatPeriodDeadline> {
  const settings = await loadFilingSettings(supabase, companyId)
  const row = await findPeriodRow(supabase, companyId, input, settings)
  return {
    ...placement(input, settings),
    due_date: row?.due_date ?? (await generatedDueDate(supabase, companyId, input, settings))?.dueDate ?? null,
    filed: row?.is_completed === true,
    listed: row !== null,
  }
}

/** The deadline generator's tax_period for a period, on the company's own years. */
export async function vatPeriodTaxLabel(
  supabase: SupabaseClient,
  companyId: string,
  input: VatFilingPeriodInput,
): Promise<string> {
  const settings = await loadFilingSettings(supabase, companyId)
  return placement(input, settings).tax_period
}

/**
 * The period's statutory day as the generator places it (lib/tax/deadline-config.ts),
 * moved to the next banking day; null when it cannot be placed. A helårsmoms
 * period the nightly job saw EU trade in takes the earlier date, as on the
 * generator's row (vat_eu_trade_fiscal_years); read only for a yearly period
 * whose setting is not on, the one case it changes. So does the helårsmoms of
 * a förening that has answered that it files no inkomstdeklaration (SFL 26
 * kap. 33 b §), read only for a yearly period of a form that answers, and an
 * enskild firma's byråanstånd moves it to 26 June (36 kap. 6 §).
 */
async function generatedDueDate(
  supabase: SupabaseClient,
  companyId: string,
  input: VatFilingPeriodInput,
  settings: FilingSettings,
): Promise<{ instance: NonNullable<ReturnType<typeof getVatDeadlineForPeriod>>; dueDate: string } | null> {
  const row = settings.row
  const endMonth = settings.fiscalYearEndMonth(input.year)
  const booksShowEuTrade =
    input.periodType === 'yearly' && row !== null && row.vat_has_eu_trade !== true
      ? await recordedEuTrade(supabase, companyId, fiscalYearEndKey({ endYear: input.year, endMonth }))
      : false
  const yearly = input.periodType === 'yearly' && row !== null
  const incomeReturn = yearly ? await readIncomeReturnAnswer(supabase, companyId, row.entity_type) : null
  const byraanstand = yearly ? await readVatByraanstand(supabase, companyId, row.entity_type) : false
  const instance = getVatDeadlineForPeriod(input.periodType, input.year, input.period, {
    vat_taxable_base_over_40m: row?.vat_taxable_base_over_40m === true,
    entity_type: (row?.entity_type ?? null) as VatDeadlineCalculationSettings['entity_type'],
    fiscal_year_start_month: endMonth % 12 + 1,
    vat_has_eu_trade: row ? helarsmomsHasEuTrade(row.vat_has_eu_trade, booksShowEuTrade) : null,
    vat_filing_method: (row?.vat_filing_method ?? null) as VatDeadlineCalculationSettings['vat_filing_method'],
    income_return_required: incomeReturn,
    vat_byraanstand: byraanstand,
  })
  if (!instance) return null
  const dueDate = formatDateISO(adjustDeadlineToNextBankingDay(new Date(instance.year, instance.month, instance.day)))
  return { instance, dueDate }
}

/**
 * Insert the period's moms deadline row, already completed, the way the
 * generator would build it (same title, due date, tax_period and linked
 * period: lib/tax/deadline-config.ts and deadline-generator.ts). Used when
 * the company has no row for the period: deadlines never generated, or the
 * period predates the generator's window (a company created after the
 * period's due date gets no row for it, yet may still file it).
 */
async function insertCompletedPeriodRow(
  supabase: SupabaseClient,
  companyId: string,
  input: VatFilingPeriodInput,
  settings: FilingSettings,
  fields: CompletedPeriodRowFields,
): Promise<DeadlineRow> {
  const row = await completedPeriodRow(supabase, companyId, input, settings, fields)
  const { data, error } = await supabase
    .from('deadlines')
    .insert(row)
    .select('id, tax_deadline_type, tax_period, is_completed, completed_at, status, notes, due_date')
    .single()
  if (error) throw error
  return data as DeadlineRow
}

interface CompletedPeriodRowFields {
  status: 'submitted' | 'confirmed'
  completedAt: string
  notes: string | null
  userId: string | null
}

/** The period's moms deadline row, already completed, as insertCompletedPeriodRow writes it. */
async function completedPeriodRow(
  supabase: SupabaseClient,
  companyId: string,
  input: VatFilingPeriodInput,
  settings: FilingSettings,
  fields: CompletedPeriodRowFields,
): Promise<Record<string, unknown>> {
  const placed = await generatedDueDate(supabase, companyId, input, settings)
  // Only a yearly period can land here: its due date needs the company's
  // legal form and filing profile, and a company without a settings row has
  // neither (none in production on 2026-09-27).
  if (!placed) throw new Error('vat filing: no deadline instance for the VAT period')
  const { instance, dueDate } = placed
  const deadlineType = vatFilingDeadlineType(input.periodType)
  return {
    company_id: companyId,
    user_id: fields.userId,
    title: `Momsdeklaration ${instance.periodLabel}`,
    due_date: dueDate,
    deadline_type: 'tax',
    priority: 'important',
    is_completed: true,
    completed_at: fields.completedAt,
    source: 'system',
    status: fields.status,
    status_changed_at: new Date().toISOString(),
    notes: fields.notes,
    tax_deadline_type: deadlineType,
    tax_period: instance.period,
    linked_report_type: 'vat',
    linked_report_period: createLinkedReportPeriod(instance, deadlineType),
    reminder_offsets: [14, 7, 1, 0],
    is_auto_generated: true,
  }
}

/**
 * Record a filing Skatteverket has confirmed (a declaration observed at
 * /inlamnat after the user signed it): the period's moms deadline becomes
 * completed with status 'confirmed', or is created that way when the company
 * has no row for the period. A manual 'submitted' mark is upgraded, since
 * the kvittens is the stronger fact; its stored reference is kept.
 *
 * `reference` is Skatteverket's kvittensnummer and `filedAt` the instant it
 * recorded the filing, when the caller read them: the reference is written
 * where the row has none, and a row completed here is completed at the
 * filing time rather than when it was observed.
 *
 * Without the insert, a period filed through the connection but missing from
 * the deadline calendar left no record at all, and the momsdeklaration page
 * kept opening the filed period (PostHog ticket 47).
 */
export async function recordVatFilingConfirmed(
  supabase: SupabaseClient,
  companyId: string,
  input: VatFilingPeriodInput,
  opts: RecordVatFilingConfirmedOptions = {},
): Promise<{ record: VatFilingRecord; created: boolean; changed: boolean }> {
  try {
    return await recordVatFilingConfirmedOnce(supabase, companyId, input, opts)
  } catch (error) {
    if (!isPeriodRecordConflict(error)) throw error
    return recordVatFilingConfirmedOnce(supabase, companyId, input, opts)
  }
}

export interface RecordVatFilingConfirmedOptions {
  now?: Date
  userId?: string | null
  /** Skatteverket's kvittensnummer for the filing, when read. */
  reference?: string | null
  /** When Skatteverket recorded the filing, an ISO 8601 instant, when read. */
  filedAt?: string | null
}

async function recordVatFilingConfirmedOnce(
  supabase: SupabaseClient,
  companyId: string,
  input: VatFilingPeriodInput,
  opts: RecordVatFilingConfirmedOptions,
): Promise<{ record: VatFilingRecord; created: boolean; changed: boolean }> {
  const nowIso = (opts.now ?? new Date()).toISOString()
  const filedAt = opts.filedAt && !Number.isNaN(Date.parse(opts.filedAt)) ? new Date(opts.filedAt).toISOString() : null
  const reference = opts.reference?.trim() || null
  const settings = await loadFilingSettings(supabase, companyId)
  const existing = await findPeriodRow(supabase, companyId, input, settings)

  if (existing) {
    const confirmed = confirmedRecord(existing, settings)
    if (confirmed) return { record: confirmed, created: false, changed: false }
    // Upgrading a manual 'submitted' mark keeps the user's filed-on date and
    // reference: the kvittens confirms that filing, it does not move when it
    // happened. An open row is completed when Skatteverket recorded it.
    const completedAt = existing.is_completed && existing.completed_at ? existing.completed_at : (filedAt ?? nowIso)
    const addReference = reference !== null && parseVatFilingReference(existing.notes) === null
    const { data, error } = await supabase
      .from('deadlines')
      .update({
        is_completed: true,
        completed_at: completedAt,
        status: 'confirmed',
        status_changed_at: nowIso,
        ...(addReference ? { notes: withVatFilingReference(existing.notes, reference) } : {}),
      })
      .eq('id', existing.id)
      .eq('company_id', companyId)
      .select('id, tax_deadline_type, tax_period, is_completed, completed_at, status, notes, due_date')
      .single()
    if (error) throw error
    const record = toRecord(data as DeadlineRow, settings)
    if (!record) throw new Error('vat filing: confirmed deadline row did not read back as a filing')
    return { record, created: false, changed: true }
  }

  const created = await insertCompletedPeriodRow(supabase, companyId, input, settings, {
    status: 'confirmed',
    completedAt: filedAt ?? nowIso,
    notes: withVatFilingReference(null, reference),
    userId: opts.userId ?? null,
  })
  const record = toRecord(created, settings)
  if (!record) throw new Error('vat filing: inserted deadline row did not read back as a filing')
  return { record, created: true, changed: true }
}

/**
 * The shared first half of unmarking: the period's row and whether a manual
 * action may put it back to pending. The dry run stops here.
 */
async function resolveUnmark(
  supabase: SupabaseClient,
  companyId: string,
  input: VatFilingPeriodInput,
): Promise<
  | { ok: false; code: 'VAT_FILING_NOT_FOUND' | 'VAT_FILING_CONFIRMED_BY_SKATTEVERKET' }
  | { ok: true; settings: FilingSettings; existing: DeadlineRow; record: VatFilingRecord }
> {
  const settings = await loadFilingSettings(supabase, companyId)
  const existing = await findPeriodRow(supabase, companyId, input, settings)
  const record = existing?.is_completed ? toRecord(existing, settings) : null
  if (!existing || !record) return { ok: false, code: 'VAT_FILING_NOT_FOUND' }
  if (existing.status === 'confirmed') {
    return { ok: false, code: 'VAT_FILING_CONFIRMED_BY_SKATTEVERKET' }
  }
  return { ok: true, settings, existing, record }
}

/** What unmarkVatPeriodFiled would do, with the same refusals and no write. */
export async function previewUnmarkVatPeriodFiled(
  supabase: SupabaseClient,
  companyId: string,
  input: VatFilingPeriodInput,
): Promise<UnmarkVatPeriodFiledPreview> {
  const resolved = await resolveUnmark(supabase, companyId, input)
  if (!resolved.ok) return resolved
  return { ok: true, would_unmark: placement(input, resolved.settings), current: resolved.record }
}

/**
 * Undo a manual filing mark: the deadline goes back to pending and the
 * reference line leaves its notes. A filing confirmed at Skatteverket is
 * refused: the kvittens is a fact this action has no standing to erase.
 */
export async function unmarkVatPeriodFiled(
  supabase: SupabaseClient,
  companyId: string,
  input: VatFilingPeriodInput,
  opts: { today?: string } = {},
): Promise<UnmarkVatPeriodFiledResult> {
  const resolved = await resolveUnmark(supabase, companyId, input)
  if (!resolved.ok) return resolved
  const { settings, existing } = resolved
  const today = opts.today ?? todayIsoStockholm()
  // Same atomic guard as marking: only a row that is STILL a completed,
  // unconfirmed filing at write time is put back to pending. Today every
  // writer of 'confirmed' only touches pending rows, so this cannot lose a
  // race yet; the filter keeps that true by construction rather than by the
  // good behaviour of other modules.
  const { data, error } = await supabase
    .from('deadlines')
    .update({
      is_completed: false,
      completed_at: null,
      // The nightly status engine only advances pending statuses, so the
      // row is put straight where that engine would have it.
      status: existing.due_date && isPastDue(existing.due_date, today) ? 'overdue' : 'upcoming',
      status_changed_at: new Date().toISOString(),
      notes: withVatFilingReference(existing.notes, null),
    })
    .eq('id', existing.id)
    .eq('company_id', companyId)
    .eq('is_completed', true)
    .or('status.is.null,status.neq.confirmed')
    // PostgREST applies the or() to the returned row, so its column stays
    // selected: with `id` alone the update fails on `status`.
    .select('id, status')
    .maybeSingle()
  if (error) throw error
  if (!data) {
    // Nothing was unmarked, so never report success. Say why instead.
    const current = await findPeriodRow(supabase, companyId, input, settings)
    return current && confirmedRecord(current, settings)
      ? { ok: false, code: 'VAT_FILING_CONFIRMED_BY_SKATTEVERKET' }
      : { ok: false, code: 'VAT_FILING_NOT_FOUND' }
  }
  return { ok: true, deadline_id: existing.id }
}

/**
 * Where an earlier period stands for "mark earlier periods as filed".
 * `unfiled`: nothing on record, so marking gives it a filing record.
 * `filed`: on record as filed (through the connection or by hand), left as is.
 * `connection`: a declaration for it was started through the Skatteverket
 * connection (a saved draft, one locked for signing, or a signed one the
 * kvittens has not recorded yet); that flow finishes it, so the bulk mark
 * leaves it alone.
 */
export type EarlierVatPeriodState = 'unfiled' | 'filed' | 'connection'

export interface EarlierVatPeriod extends VatFilingPeriodPlacement {
  state: EarlierVatPeriodState
}

export interface MarkEarlierVatPeriodsFiledInput extends VatFilingPeriodInput {
  /** The first period to mark, included; omitted, from the first period of the books. */
  from?: VatPeriodKey
  /** Attribution on the rows this call creates. */
  userId?: string | null
}

export type MarkEarlierVatPeriodsFiledResult =
  | {
      ok: true
      /** The filing records written, oldest period first. */
      marked: VatFilingRecord[]
    }
  | {
      ok: false
      code:
        | 'VAT_FILING_PERIOD_NOT_ENDED'
        | 'VAT_FILING_DATE_BEFORE_PERIOD_END'
        | 'VAT_FILING_DATE_IN_FUTURE'
        | 'VAT_FILING_NOTHING_TO_MARK'
        | 'VAT_FILING_CADENCE_MISMATCH'
        | 'CONFLICT'
    }

interface PlannedEarlierPeriod extends EarlierVatPeriod {
  /** The pending deadline row an unfiled period completes; null when none exists and one is created. */
  pendingRowId: string | null
}

/**
 * The ended periods of the books, oldest first, up to and including
 * `through`, each with where it stands. Two reads whatever the count: the
 * company's moms deadline rows (the filing record and the pending rows a
 * mark completes, as findPeriodRow reads them: any cadence, a completed row
 * first, else the oldest pending one) and the connection's submission states.
 */
async function planEarlierVatPeriods(
  supabase: SupabaseClient,
  companyId: string,
  settings: FilingSettings,
  periodType: VatFilingPeriodType,
  through: VatPeriodKey,
  today: string,
): Promise<PlannedEarlierPeriod[]> {
  const placed = vatPeriodsOfBooks(periodType, settings.years, through)
    .map((key) => placement({ periodType, year: key.year, period: key.period }, settings))
    .filter((period) => hasEnded(period.period_end, today))
  if (placed.length === 0) return []

  const [rows, submissions] = await Promise.all([
    fetchAllRows<{ id: string; tax_period: string | null; is_completed: boolean | null }>(({ from, to }) =>
      supabase
        .from('deadlines')
        .select('id, tax_period, is_completed')
        .eq('company_id', companyId)
        .in('tax_deadline_type', [...VAT_FILING_DEADLINE_TYPES])
        .is('dismissed_at', null)
        .order('created_at', { ascending: true })
        .order('id', { ascending: true })
        .range(from, to),
    ),
    fetchAllRows<{ id: string; key: string }>(({ from, to }) =>
      supabase
        .from('extension_data')
        .select('id, key')
        .eq('company_id', companyId)
        .eq('extension_id', 'skatteverket')
        .like('key', 'submission\\_%')
        .order('id', { ascending: true })
        .range(from, to),
    ),
  ])

  const filed = new Set<string>()
  const pending = new Map<string, string>()
  for (const row of rows) {
    if (!row.tax_period) continue
    if (row.is_completed) filed.add(row.tax_period)
    else if (!pending.has(row.tax_period)) pending.set(row.tax_period, row.id)
  }
  const started = new Set(submissions.map((row) => row.key))
  return placed.map((period): PlannedEarlierPeriod => ({
    ...period,
    state: filed.has(period.tax_period)
      ? 'filed'
      : started.has(vatSubmissionStateKey(period.period_end))
        ? 'connection'
        : 'unfiled',
    pendingRowId: pending.get(period.tax_period) ?? null,
  }))
}

/**
 * Every ended period of the books in one cadence, oldest first, with where
 * each stands: what the Moms page's "mark earlier periods as filed" dialog
 * counts from, for whichever period the person picks as the last one.
 */
export async function listEarlierVatPeriods(
  supabase: SupabaseClient,
  companyId: string,
  periodType: VatFilingPeriodType,
  opts: { today?: string } = {},
): Promise<EarlierVatPeriod[]> {
  const today = opts.today ?? todayIsoStockholm()
  const settings = await loadFilingSettings(supabase, companyId)
  const year = Number(today.slice(0, 4))
  const month = Number(today.slice(5, 7))
  // Bounded by the period running today (for yearly, any räkenskapsår ending
  // by next year): it has not ended, so the plan leaves it out.
  const through: VatPeriodKey =
    periodType === 'monthly'
      ? { year, period: month }
      : periodType === 'quarterly'
        ? { year, period: Math.ceil(month / 3) }
        : { year: year + 1, period: 1 }
  const planned = await planEarlierVatPeriods(supabase, companyId, settings, periodType, through, today)
  return planned.map((period) => ({
    period_type: period.period_type,
    year: period.year,
    period: period.period,
    tax_period: period.tax_period,
    period_start: period.period_start,
    period_end: period.period_end,
    state: period.state,
  }))
}

/**
 * Record every not-yet-filed period of the books, up to and including the
 * one named, as filed outside the Skatteverket connection: for a company
 * that declared them in its previous program or on skatteverket.se. A person
 * asks for it; nothing marks periods on its own (an import does not show
 * that the moms was declared). Each period gets the record a manual mark
 * gives it (markVatPeriodFiled: status 'submitted', filed today, no
 * reference), so every reader of the filing record, the changes to a filed
 * period included, reads it the same. A period on record as filed, or with a
 * declaration started through the connection, is left as is. The named
 * period must have ended, by the manual mark's own date rule, and `from`
 * bounds the range from below.
 *
 * Only in the company's saved redovisningsperiod (company_settings
 * .moms_period): the Moms page can show another cadence for a while, and
 * marking a run of periods in a cadence the company does not file in would
 * record declarations that never existed. Which cadence an earlier year was
 * filed in is not recorded anywhere, so a company whose cadence changed
 * bounds the range with `from`.
 *
 * One update per slice of pending rows and one insert for the periods that
 * have no row, never a round trip per period. A row another writer changed
 * between the read and the write (the kvittens cron, a regeneration, a mark
 * in another tab) is planned again once; still moving after that is a
 * CONFLICT, and what was written stands (marking is idempotent, so the same
 * request finishes it).
 */
export async function markEarlierVatPeriodsFiled(
  supabase: SupabaseClient,
  companyId: string,
  input: MarkEarlierVatPeriodsFiledInput,
  opts: { today?: string } = {},
): Promise<MarkEarlierVatPeriodsFiledResult> {
  const today = opts.today ?? todayIsoStockholm()
  const marked: VatFilingRecord[] = []
  for (let pass = 0; pass < 2; pass++) {
    const result = await markEarlierVatPeriodsFiledOnce(supabase, companyId, input, today)
    if (!result.ok) return result
    marked.push(...result.marked)
    if (!result.raced) {
      if (marked.length === 0) return { ok: false, code: 'VAT_FILING_NOTHING_TO_MARK' }
      marked.sort((a, b) => (a.period_end < b.period_end ? -1 : a.period_end > b.period_end ? 1 : 0))
      return { ok: true, marked }
    }
  }
  return { ok: false, code: 'CONFLICT' }
}

async function markEarlierVatPeriodsFiledOnce(
  supabase: SupabaseClient,
  companyId: string,
  input: MarkEarlierVatPeriodsFiledInput,
  today: string,
): Promise<
  | Extract<MarkEarlierVatPeriodsFiledResult, { ok: false }>
  | { ok: true; marked: VatFilingRecord[]; raced: boolean }
> {
  const settings = await loadFilingSettings(supabase, companyId)
  if (settings.row?.moms_period !== input.periodType) return { ok: false, code: 'VAT_FILING_CADENCE_MISMATCH' }
  const problem = vatFilingDateProblem(
    { periodType: input.periodType, year: input.year, period: input.period, filedOn: today },
    today,
    settings.fiscalYearEndMonth(input.year),
  )
  if (problem) return { ok: false, code: problem }
  const planned = await planEarlierVatPeriods(
    supabase,
    companyId,
    settings,
    input.periodType,
    { year: input.year, period: input.period },
    today,
  )
  const from = input.from
  const toMark = planned.filter(
    (period) => period.state === 'unfiled' && (!from || compareVatPeriods(period, from) >= 0),
  )
  if (toMark.length === 0) return { ok: true, marked: [], raced: false }

  const completedAt = filedOnToCompletedAt(today)
  const written: DeadlineRow[] = []
  let raced = false

  // A pending row is completed in place, the way a manual mark completes it
  // (its notes stay: a mark without a reference keeps them). The filter on
  // is_completed is the guard: a row completed under us is never relabelled.
  const pendingIds = toMark.flatMap((period) => (period.pendingRowId ? [period.pendingRowId] : []))
  for (const slice of chunk(pendingIds, ID_READ_CHUNK)) {
    const { data, error } = await supabase
      .from('deadlines')
      .update({
        is_completed: true,
        completed_at: completedAt,
        status: 'submitted',
        status_changed_at: new Date().toISOString(),
      })
      .in('id', slice)
      .eq('company_id', companyId)
      .eq('is_completed', false)
      .select('id, tax_deadline_type, tax_period, is_completed, completed_at, status, notes, due_date')
    if (error) {
      if (!isPeriodRecordConflict(error)) throw error
      raced = true
      continue
    }
    const updated = (data ?? []) as DeadlineRow[]
    if (updated.length !== slice.length) raced = true
    written.push(...updated)
  }

  // A period without a row gets one, built the way a manual mark builds it.
  const missing = toMark.filter((period) => period.pendingRowId === null)
  if (missing.length > 0) {
    const values = await Promise.all(
      missing.map((period) =>
        completedPeriodRow(
          supabase,
          companyId,
          { periodType: period.period_type, year: period.year, period: period.period },
          settings,
          { status: 'submitted', completedAt, notes: null, userId: input.userId ?? null },
        ),
      ),
    )
    const { data, error } = await supabase
      .from('deadlines')
      .insert(values)
      .select('id, tax_deadline_type, tax_period, is_completed, completed_at, status, notes, due_date')
    if (error) {
      if (!isPeriodRecordConflict(error)) throw error
      raced = true
    } else {
      written.push(...((data ?? []) as DeadlineRow[]))
    }
  }

  const marked = written.flatMap((row) => {
    const record = toRecord(row, settings)
    return record ? [record] : []
  })
  return { ok: true, marked, raced }
}
