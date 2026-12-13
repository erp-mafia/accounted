/**
 * The salary run's warnings about an hourly employee's hours entered as one
 * total (salary_run_employees.hours_worked: the payslip page's total field,
 * or hours_worked sent when the employee is added to the run or set on it),
 * in Swedish and English.
 *
 * The calculation pays or replaces such a total by rule (run-calculation.ts,
 * step 8b) and never refuses it: it cannot tell hours paid twice from hours
 * paid in a later run on purpose. These name what it did, so a person can.
 *
 * The calculation also stores the calendar's sum in hours_worked (step 8g),
 * so the column alone cannot say whether it holds a total someone entered or
 * that sum. The run's calculation_params records the sums it stored
 * (HOURS_FROM_CALENDAR_PARAM), and holdsCalendarSum compares against them.
 * Such a sum is no total: once every worked day it added up has left the
 * run's window (deleted, moved to another date or carried to another run),
 * the calculation pays none of it and clears it, so hours no day of the
 * window holds are never paid as if someone had entered them.
 *
 * Pure: run-calculation.ts reads the rows, this says what they mean.
 */
import { roundOre } from '@/lib/money'

/**
 * The calculation_params key under which a calculation records the hours it
 * stored in hours_worked from the calendar, by salary_run_employees.id. Written
 * only for a run with hourly pay to price or such a sum to keep, so any other
 * run keeps its snapshot shape.
 */
export const HOURS_FROM_CALENDAR_PARAM = 'hours_worked_from_calendar'

/**
 * The sums the run's last calculation stored from the calendar, or null when
 * no calculation recorded them: the run was never calculated, or it was
 * calculated before the record existed.
 */
export function hoursFromCalendarOf(calculationParams: unknown): Map<string, number> | null {
  const recorded = (calculationParams as Record<string, unknown> | null | undefined)?.[HOURS_FROM_CALENDAR_PARAM]
  if (!recorded || typeof recorded !== 'object' || Array.isArray(recorded)) return null
  return new Map(
    Object.entries(recorded as Record<string, unknown>).filter((entry): entry is [string, number] => typeof entry[1] === 'number'),
  )
}

/**
 * A correction run's record before its own first calculation. Its rows are
 * copies of the rows of the run it corrects, hours_worked included
 * (correct-run.ts), so that run's record says which of them hold the
 * calendar's sum. A run has one row per employee: the rows are matched by
 * employee. A copy carries the calculated run's tax_table_year; a row added
 * to the correction since has none, and holds what was entered with it.
 * Null when the corrected run has no record either.
 */
export function hoursFromCalendarOfCorrected(
  corrected: { calculation_params?: unknown; rows?: ReadonlyArray<{ id: string; employee_id: string | null }> | null },
  roster: ReadonlyArray<{ id: string; employee_id: string; tax_table_year?: unknown }>,
): Map<string, number> | null {
  const recorded = hoursFromCalendarOf(corrected.calculation_params)
  if (recorded === null) return null
  const correctedRowOf = new Map((corrected.rows ?? []).map((row) => [row.employee_id, row.id]))
  const sums = new Map<string, number>()
  for (const row of roster) {
    if (row.tax_table_year == null) continue
    const correctedRow = correctedRowOf.get(row.employee_id)
    const sum = correctedRow === undefined ? undefined : recorded.get(correctedRow)
    if (sum !== undefined) sums.set(row.id, sum)
  }
  return sums
}

/**
 * Whether a payslip's hours_worked is the calendar's sum the last calculation
 * stored in it, by the record. Without a record nothing says so, and the
 * hours are taken as entered, as before the record existed.
 */
export function holdsCalendarSum(
  row: { id: string; hours_worked?: unknown },
  storedFromCalendar: Map<string, number> | null,
): boolean {
  const hours = roundOre(Number(row.hours_worked) || 0)
  return hours > 0 && storedFromCalendar?.get(row.id) === hours
}

/**
 * What a calculation records for a payslip: the calendar's sum when it prices
 * one (step 8g stores it in hours_worked). A calculation that prices hourly
 * pay without calendar hours records nothing, since 8g clears a sum whose
 * days are gone. One that does not price by the hour this time (the employee
 * is paid monthly, or the run's lines are given) keeps hours_worked, and the
 * sum the last calculation recorded while hours_worked still holds it.
 * Undefined when hours_worked holds no such sum.
 */
export function calendarSumToRecord(
  row: { id: string; hours_worked?: unknown },
  calendarHours: number | null,
  storedFromCalendar: Map<string, number> | null,
): number | undefined {
  if (calendarHours !== null) return calendarHours > 0 ? calendarHours : undefined
  return holdsCalendarSum(row, storedFromCalendar) ? roundOre(Number(row.hours_worked)) : undefined
}

/**
 * Whether a payslip's hours_worked is a total someone entered rather than the
 * calendar's sum the last calculation stored in it. Without a record only a
 * row no calculation has written is sure to hold an entered total
 * (tax_table_year is written by the calculation alone).
 */
export function isEnteredTotal(
  row: { id: string; hours_worked?: unknown; tax_table_year?: unknown },
  storedFromCalendar: Map<string, number> | null,
): boolean {
  if (storedFromCalendar === null) return row.tax_table_year == null
  return !holdsCalendarSum(row, storedFromCalendar)
}

/** A warning with its text in both languages. */
export interface BilingualWarning {
  sv: string
  en: string
}

/** An employee whose total a run that reads no deviations still pays. */
export interface EnteredHoursPaidWithoutDeviations {
  employee: string
  hours: number
}

/** An employee whose total the worked days in the window replaced. */
export interface EnteredHoursReplacedByCalendar {
  employee: string
  enteredHours: number
  calendarHours: number
}

/** An employee whose hours_worked held the calendar's sum, with none of its worked days left in the window. */
export interface CalendarHoursGone {
  employee: string
  hours: number
}

const HOURS_SV = new Intl.NumberFormat('sv-SE', { maximumFractionDigits: 2 })
const HOURS_EN = new Intl.NumberFormat('en-GB', { maximumFractionDigits: 2 })

/**
 * A run whose avvikelseperiod is empty (deviation-period.ts: the first run
 * after a switch to the previous month's deviations) reads no worked day, but
 * a total entered on it is still paid. Hours that are also in the calendar on
 * days the next run reads, or that the previous run already paid, are then
 * paid twice.
 */
export function enteredHoursWithoutDeviationsWarning(
  entries: readonly EnteredHoursPaidWithoutDeviations[],
): BilingualWarning | null {
  if (entries.length === 0) return null
  const sv = entries.map((e) => `${e.employee} (${HOURS_SV.format(e.hours)} tim)`).join(', ')
  const en = entries.map((e) => `${e.employee} (${HOURS_EN.format(e.hours)} h)`).join(', ')
  return {
    sv:
      `Den här lönekörningen läser inga avvikelser, men timmar som angetts som ett totalt antal betalas ändå: ${sv}. ` +
      'Betalar en annan lönekörning också samma timmar, till exempel för att de står i kalendern på dagar som nästa körning läser, ' +
      'betalas de två gånger. Ta i så fall bort timmarna från den här körningen.',
    en:
      `This salary run reads no deviations, but hours entered as one total are still paid: ${en}. ` +
      'If another salary run also pays the same hours, for example because they are in the calendar on days the next run reads, ' +
      'they are paid twice. In that case, remove the hours from this run.',
  }
}

/**
 * Worked days in the run's window win over a total entered on the run, and
 * the calculation stores their sum in its place: a total that differs is
 * otherwise gone without a word.
 */
export function enteredHoursReplacedWarning(
  entries: readonly EnteredHoursReplacedByCalendar[],
): BilingualWarning | null {
  if (entries.length === 0) return null
  const sv = entries
    .map((e) => `${e.employee} (${HOURS_SV.format(e.calendarHours)} tim i kalendern, ${HOURS_SV.format(e.enteredHours)} tim angivna)`)
    .join(', ')
  const en = entries
    .map((e) => `${e.employee} (${HOURS_EN.format(e.calendarHours)} h in the calendar, ${HOURS_EN.format(e.enteredHours)} h entered)`)
    .join(', ')
  return {
    sv:
      `Lönen räknas på timmarna i kalendern, inte på det totala antalet timmar som angetts: ${sv}. ` +
      'Det angivna antalet har ersatts av kalenderns. Stämmer inte kalendern, rätta den och beräkna om.',
    en:
      `Pay is calculated from the hours in the calendar, not from the total entered: ${en}. ` +
      "The entered total has been replaced by the calendar's. If the calendar is wrong, correct it and recalculate.",
  }
}

/**
 * The calendar's sum an earlier calculation stored in hours_worked is no
 * total anyone entered: once every worked day it added up has left the
 * window, the calculation pays none of it and clears it. Named when the run
 * then pays the employee no hours at all (late days carried to it can be
 * the same hours on their real dates), because the payslip page showed
 * those hours as the period's total until then.
 */
export function calendarHoursGoneWarning(entries: readonly CalendarHoursGone[]): BilingualWarning | null {
  if (entries.length === 0) return null
  const sv = entries.map((e) => `${e.employee} (${HOURS_SV.format(e.hours)} tim)`).join(', ')
  const en = entries.map((e) => `${e.employee} (${HOURS_EN.format(e.hours)} h)`).join(', ')
  return {
    sv:
      `Timmar som räknades från kalendern vid förra beräkningen finns inte längre bland dagarna som den här lönekörningen läser, så de betalas inte: ${sv}. ` +
      'Ska de betalas här, för in dem i kalendern igen eller ange dem som ett totalt antal timmar och beräkna om.',
    en:
      `Hours taken from the calendar at the last calculation are no longer among the days this salary run reads, so they are not paid: ${en}. ` +
      'If they should be paid here, enter them in the calendar again or as a total number of hours, and recalculate.',
  }
}
