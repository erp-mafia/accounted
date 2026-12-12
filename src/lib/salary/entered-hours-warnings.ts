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
 * Pure: run-calculation.ts decides who is named, this says it.
 */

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
