import type { SupabaseClient } from '@supabase/supabase-js'
import { addDaysIso } from '@/lib/dates/iso'
import { ISO_DATE_RE } from '@/lib/invariants/iso-date'

/**
 * Avvikelseperiod: the calendar window a salary run reads its deviations
 * (absence days, worked days, shift premiums) from.
 *
 * The fixed salary always belongs to the pay month (period_year /
 * period_month). The deviations may belong to the same month or to the
 * month before it ("innevarande månads lön, föregående månads avvikelser"),
 * which is how most Swedish payroll runs are actually operated: the
 * calendar for the pay month is not complete on pay day.
 *
 * The window is snapshotted on the run (salary_runs.deviation_period_start
 * / _end) when the run is created, from company_settings.salary_deviation_period
 * or from explicit dates the API caller passes. Everything downstream (the
 * calculation engine, the AGI frånvarouppgifter, the payslip) reads the run
 * columns, never the setting, so flipping the setting later cannot move an
 * already-calculated run. NULL columns mean "the pay month itself", which is
 * exactly what every run created before the columns existed meant.
 *
 * A window can be empty: start the day after end (isEmptyDeviationWindow).
 * That is the first run after a switch from same_month to previous_month,
 * which has no day left to read (startAfterPreviousRun). It pays the fixed
 * salary and reads no absence or worked days; every date filter
 * (date >= start AND date <= end) matches nothing, and the late days carried
 * to the run still reach it.
 */

export const SALARY_DEVIATION_PERIOD_SETTINGS = ['same_month', 'previous_month'] as const
export type SalaryDeviationPeriodSetting = (typeof SALARY_DEVIATION_PERIOD_SETTINGS)[number]

export interface DateWindow {
  /** ISO date, inclusive. */
  start: string
  /** ISO date, inclusive. The day before start for an empty window. */
  end: string
}

/** A window that reads no day: start is the day after end. */
export function isEmptyDeviationWindow(window: DateWindow): boolean {
  return window.start > window.end
}

/** Longest explicit window accepted: two months. Anything longer is a typo. */
export const DEVIATION_WINDOW_MAX_DAYS = 62

const ONE_DAY_MS = 24 * 60 * 60 * 1000

export type SalaryDeviationPeriodErrorCode =
  | 'SALARY_RUN_DEVIATION_PERIOD_INVALID'
  | 'SALARY_RUN_DEVIATION_PERIOD_OVERLAP'

/**
 * Thrown by the resolver and the overlap guard. Routes map the code to the
 * structured-error registry (400 for invalid input, 409 for an overlap).
 */
export class SalaryDeviationPeriodError extends Error {
  readonly code: SalaryDeviationPeriodErrorCode
  readonly details: Record<string, unknown>

  constructor(code: SalaryDeviationPeriodErrorCode, message: string, details: Record<string, unknown> = {}) {
    super(message)
    this.name = 'SalaryDeviationPeriodError'
    this.code = code
    this.details = details
  }
}

export function isSalaryDeviationPeriodSetting(value: unknown): value is SalaryDeviationPeriodSetting {
  return typeof value === 'string' && (SALARY_DEVIATION_PERIOD_SETTINGS as readonly string[]).includes(value)
}

/** First and last day of a calendar month, ISO dates. */
export function monthWindow(year: number, month: number): DateWindow {
  const start = `${year}-${String(month).padStart(2, '0')}-01`
  const end = new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10)
  return { start, end }
}

export function previousMonth(year: number, month: number): { year: number; month: number } {
  return month === 1 ? { year: year - 1, month: 12 } : { year, month: month - 1 }
}

/** The window a company setting implies for a given pay month. */
export function defaultDeviationWindow(
  periodYear: number,
  periodMonth: number,
  setting: SalaryDeviationPeriodSetting,
): DateWindow {
  if (setting === 'previous_month') {
    const prev = previousMonth(periodYear, periodMonth)
    return monthWindow(prev.year, prev.month)
  }
  return monthWindow(periodYear, periodMonth)
}

export interface RunDeviationSource {
  period_year: number
  period_month: number
  deviation_period_start?: string | null
  deviation_period_end?: string | null
}

/**
 * The effective window of an existing run. Stored bounds win; runs without
 * them (every run created before the columns existed) read the pay month.
 */
export function runDeviationWindow(run: RunDeviationSource): DateWindow {
  if (run.deviation_period_start && run.deviation_period_end) {
    return { start: run.deviation_period_start, end: run.deviation_period_end }
  }
  return monthWindow(run.period_year, run.period_month)
}

/**
 * The days a payslip pays for, whenever it is paid: a fixed salary is for the
 * run's own month, hourly pay for the days the run reads.
 */
export function payslipPaidDays(salaryType: string | null | undefined, run: RunDeviationSource): DateWindow {
  return salaryType === 'hourly' ? runDeviationWindow(run) : monthWindow(run.period_year, run.period_month)
}

/** True when the run's window is not simply its own pay month. */
export function hasCustomDeviationWindow(run: RunDeviationSource): boolean {
  const effective = runDeviationWindow(run)
  const payMonth = monthWindow(run.period_year, run.period_month)
  return effective.start !== payMonth.start || effective.end !== payMonth.end
}

function daysInclusive(start: string, end: string): number {
  return Math.round((Date.parse(`${end}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`)) / ONE_DAY_MS) + 1
}

/**
 * Validate an explicit window from an API caller. Both bounds, ISO dates,
 * at most two months long, and not inverted, except the empty window (start
 * the day after end), which a staged run carries from the resolver.
 */
export function validateExplicitWindow(start: unknown, end: unknown): DateWindow {
  const invalid = (reason: string) =>
    new SalaryDeviationPeriodError(
      'SALARY_RUN_DEVIATION_PERIOD_INVALID',
      `Invalid deviation period: ${reason}`,
      { reason, deviation_period_start: start, deviation_period_end: end },
    )
  if (typeof start !== 'string' || typeof end !== 'string') {
    throw invalid('deviation_period_start and deviation_period_end must both be set')
  }
  if (!ISO_DATE_RE.test(start) || !ISO_DATE_RE.test(end)) {
    throw invalid('dates must be YYYY-MM-DD')
  }
  const startMs = Date.parse(`${start}T00:00:00Z`)
  const endMs = Date.parse(`${end}T00:00:00Z`)
  // Date.parse normalises an overflowed day (2026-02-30 becomes March 2), so
  // the parsed value has to round-trip to the same string to count as real.
  if (
    !Number.isFinite(startMs) ||
    !Number.isFinite(endMs) ||
    new Date(startMs).toISOString().slice(0, 10) !== start ||
    new Date(endMs).toISOString().slice(0, 10) !== end
  ) {
    throw invalid('dates must be real calendar dates')
  }
  if (startMs > endMs && start !== addDaysIso(end, 1)) {
    throw invalid('deviation_period_start must not be after deviation_period_end, except the day after it (no deviations)')
  }
  if (daysInclusive(start, end) > DEVIATION_WINDOW_MAX_DAYS) {
    throw invalid(`the window must not exceed ${DEVIATION_WINDOW_MAX_DAYS} days`)
  }
  return { start, end }
}

export interface ResolvedDeviationWindow {
  window: DateWindow
  /** Where the window came from: caller-supplied dates or the company setting. */
  source: 'explicit' | 'setting'
  setting: SalaryDeviationPeriodSetting
}

/**
 * Decide the window for a run that is about to be created. Explicit dates
 * win; otherwise company_settings.salary_deviation_period decides, started
 * where the previous month's run stopped reading (startAfterPreviousRun). A
 * missing settings row behaves as 'same_month'.
 */
export async function resolveDeviationWindowForNewRun(
  supabase: SupabaseClient,
  companyId: string,
  params: {
    periodYear: number
    periodMonth: number
    explicitStart?: string | null
    explicitEnd?: string | null
  },
): Promise<ResolvedDeviationWindow> {
  const { data: settings, error } = await supabase
    .from('company_settings')
    .select('salary_deviation_period')
    .eq('company_id', companyId)
    .maybeSingle()
  if (error) {
    throw new Error(`Failed to load salary settings: ${error.message}`)
  }
  const raw = (settings as { salary_deviation_period?: unknown } | null)?.salary_deviation_period
  const setting: SalaryDeviationPeriodSetting = isSalaryDeviationPeriodSetting(raw) ? raw : 'same_month'

  const hasStart = params.explicitStart != null && params.explicitStart !== ''
  const hasEnd = params.explicitEnd != null && params.explicitEnd !== ''
  if (hasStart || hasEnd) {
    return {
      window: validateExplicitWindow(params.explicitStart, params.explicitEnd),
      source: 'explicit',
      setting,
    }
  }
  const window = defaultDeviationWindow(params.periodYear, params.periodMonth, setting)
  return {
    window: await startAfterPreviousRun(supabase, companyId, params, window),
    source: 'setting',
    setting,
  }
}

/**
 * The setting's window, started the day after the window of the run of the
 * month before ended, so every day is read by exactly one run.
 *
 * When that run ended earlier, the days between are read by no run otherwise:
 * after a switch from previous_month to same_month, October's run read
 * September and November's would read November, so October's absence, sick
 * days, VAB and worked hours would be deducted, paid and reported nowhere.
 * Read by November, they are deducted or paid there and their
 * frånvarouppgifter go in November's AGI, the period whose pay they affect
 * (Skatteverket, Teknisk beskrivning 1.1.18.2, 5.6 and 8.4).
 *
 * When that run ended later, it already read the start of this window: after
 * a switch from same_month to previous_month, November's run read November
 * and December's would read November again. December starts after it, which
 * leaves it empty: it pays the fixed salary and reads no deviations, and
 * January reads December. Each day is still deducted, paid and reported
 * once, in the run that read it.
 *
 * Only the run of the month before counts: a month without a run paid nobody.
 * A window that would pass DEVIATION_WINDOW_MAX_DAYS stays as the setting
 * says.
 */
async function startAfterPreviousRun(
  supabase: SupabaseClient,
  companyId: string,
  params: { periodYear: number; periodMonth: number },
  window: DateWindow,
): Promise<DateWindow> {
  const prev = previousMonth(params.periodYear, params.periodMonth)
  const { data, error } = await supabase
    .from('salary_runs')
    .select('period_year, period_month, deviation_period_start, deviation_period_end')
    .eq('company_id', companyId)
    .eq('period_year', prev.year)
    .eq('period_month', prev.month)
  if (error) {
    throw new Error(`Failed to load the previous salary run: ${error.message}`)
  }
  const rows = (Array.isArray(data) ? data : []) as RunDeviationSource[]
  if (rows.length === 0) return window
  // An original and its corrections share one window; the latest end is the edge.
  const previousEnd = rows.map((row) => runDeviationWindow(row).end).reduce((a, b) => (b > a ? b : a))
  const start = addDaysIso(previousEnd, 1)
  if (start === window.start) return window
  if (start > window.end) return emptyOrUpToNextRun(supabase, companyId, params, start, previousEnd)
  if (daysInclusive(start, window.end) > DEVIATION_WINDOW_MAX_DAYS) return window
  return { start, end: window.end }
}

/**
 * The window of a run the previous run already read up to: empty, unless the
 * run of the month after exists and starts later. Then this run is created
 * after it (a deleted draft created again), and the next run's window was
 * set on the assumption that this one reads the days between. Read them here,
 * or no run ever would.
 */
async function emptyOrUpToNextRun(
  supabase: SupabaseClient,
  companyId: string,
  params: { periodYear: number; periodMonth: number },
  start: string,
  previousEnd: string,
): Promise<DateWindow> {
  const next = params.periodMonth === 12
    ? { year: params.periodYear + 1, month: 1 }
    : { year: params.periodYear, month: params.periodMonth + 1 }
  const { data, error } = await supabase
    .from('salary_runs')
    .select('period_year, period_month, deviation_period_start, deviation_period_end')
    .eq('company_id', companyId)
    .eq('period_year', next.year)
    .eq('period_month', next.month)
  if (error) {
    throw new Error(`Failed to load the next salary run: ${error.message}`)
  }
  const rows = (Array.isArray(data) ? data : []) as RunDeviationSource[]
  const empty = { start, end: previousEnd }
  if (rows.length === 0) return empty
  const nextStart = rows.map((row) => runDeviationWindow(row).start).reduce((a, b) => (b < a ? b : a))
  if (nextStart <= start) return empty
  const end = addDaysIso(nextStart, -1)
  if (daysInclusive(start, end) > DEVIATION_WINDOW_MAX_DAYS) return empty
  return { start, end }
}

function windowsOverlap(a: DateWindow, b: DateWindow): boolean {
  if (isEmptyDeviationWindow(a) || isEmptyDeviationWindow(b)) return false
  return a.start <= b.end && b.start <= a.end
}

/**
 * Refuse a window that overlaps another live run of the same company. Two
 * runs reading the same calendar day would deduct the same sick day twice
 * (or pay the same worked hours twice). A corrected original is skipped, its
 * correction run is not: the correction is the live reader of that window
 * and must keep blocking a third, unrelated run. (Correction runs are created
 * by the correct route, which inherits the window and never calls this.)
 *
 * A switch of the company setting does not trip it on its own: the resolver
 * starts a window after the previous month's run (startAfterPreviousRun).
 * What remains is an explicit window, or a run of an earlier month than the
 * one before. The error names the conflicting run so the caller can pass a
 * non-overlapping window instead. An empty window overlaps nothing.
 *
 * `samePeriod`: an extra run of that period (several runs in one month,
 * extra-runs.ts) may share the window of the period's other runs. Their
 * rosters never share a person, so no person's day is read twice; a run of
 * another period still refuses.
 */
export async function assertNoDeviationOverlap(
  supabase: SupabaseClient,
  companyId: string,
  window: DateWindow,
  options?: { samePeriod?: { periodYear: number; periodMonth: number } },
): Promise<void> {
  const { data, error } = await supabase
    .from('salary_runs')
    .select('id, period_year, period_month, deviation_period_start, deviation_period_end')
    .eq('company_id', companyId)
    .neq('status', 'corrected')
  if (error) {
    throw new Error(`Failed to check deviation period overlap: ${error.message}`)
  }
  const rows = (Array.isArray(data) ? data : []) as Array<RunDeviationSource & { id: string }>
  const samePeriod = options?.samePeriod
  for (const row of rows) {
    if (samePeriod && row.period_year === samePeriod.periodYear && row.period_month === samePeriod.periodMonth) continue
    const other = runDeviationWindow(row)
    if (windowsOverlap(window, other)) {
      throw new SalaryDeviationPeriodError(
        'SALARY_RUN_DEVIATION_PERIOD_OVERLAP',
        `Deviation period ${window.start}..${window.end} overlaps salary run ${row.id} (${other.start}..${other.end})`,
        {
          conflicting_run_id: row.id,
          conflicting_period_year: row.period_year,
          conflicting_period_month: row.period_month,
          conflicting_window_start: other.start,
          conflicting_window_end: other.end,
          deviation_period_start: window.start,
          deviation_period_end: window.end,
        },
      )
    }
  }
}
