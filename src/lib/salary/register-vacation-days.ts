/**
 * Vacation days from the payroll calendar (salary_absence_days with
 * absence_type 'vacation': reported by the employee and approved, or entered
 * by the employer) counted as semesterdagar for one payslip.
 *
 * The calendar holds the weekdays somebody is away; this module says how many
 * days of vacation they are. The salary calculation puts that number on a
 * vacation line of its own and prices it like a line entered by hand
 * (lib/salary/vacation-days-pay.ts). Pure: the rows come from
 * loadRunAbsence and loadVacationWeekRows (derive-absence-line-items.ts).
 *
 * Statute: Semesterlagen (1977:480), riksdagen.se, read 2026-12-13.
 *
 *   3 a §: vacation is whole days, so a row is one day whatever hours it
 *     holds (a partial day is refused when it is registered, absence.ts).
 *     Saturdays, Sundays, public holidays and Midsummer, Christmas and New
 *     Year's Eve are not semesterdagar and count as no day. Weekend workers
 *     can have weekend days counted (9 § tredje stycket); whether they should
 *     depends on the schedule, so the row is left out and the caller says so,
 *     never counted on a guess.
 *   12 a §: somebody who works fewer than five days a week gets leave as long
 *     as a full-timer's. A day off then uses more than one paid day
 *     (lib/salary/vacation-net-days.ts), so a whole week off must count as
 *     the days they work in it: never as the five weekdays the calendar holds.
 *     For a part of a week the calendar cannot tell which days they work: the
 *     days count as registered and the caller asks for a check.
 *   15 §: a day of sickness, or of leave under 17 a and 17 b §§, during the
 *     vacation is not a semesterdag when the employee asks for that without
 *     delay. Whether they asked is not in the calendar, so a date that
 *     carries both vacation and other absence is refused by name and never
 *     resolved here. Late absence on a day an earlier run already counted as
 *     vacation can no longer be refused away: the caller says so.
 */

import { addDaysIso } from '@/lib/dates/iso'
import { isoWeekday, startOfIsoWeek } from '@/lib/forecast/calendar'
import { isSwedishHolidayISO } from '@/lib/tax/swedish-holidays'
import type { AbsenceDay } from './derive-absence-line-items'
import { describeLateDates, isWorkday } from './late-days'
import type { VacationPayReason } from './vacation-days-pay'
import { roundPaidDays } from './vacation-net-days'
import { DEFAULT_WORKDAYS_PER_WEEK } from './work-schedule'

/** The work week when it is shorter than five days, else null: a five-day week counts every day as it is. */
function shortWeek(workdaysPerWeek: number | null | undefined): number | null {
  const days = Number(workdaysPerWeek)
  return days > 0 && days < DEFAULT_WORKDAYS_PER_WEEK ? days : null
}

/**
 * Whether `weekdays` days off in one week are the whole work week: all five
 * weekdays, or more than the employee works in any week (3.5 days a week is
 * up to four days in one week).
 */
function coversWorkWeek(weekdays: number, workWeek: number): boolean {
  return weekdays > Math.min(4, Math.ceil(workWeek))
}

/** Monday to Friday of the ISO week that starts on `monday`. */
function weekdaysOf(monday: string): string[] {
  return [0, 1, 2, 3, 4].map((n) => addDaysIso(monday, n))
}

/**
 * The weeks (their Mondays) where the number of vacation days cannot be told
 * for somebody who works fewer than five days a week: more weekdays are
 * reported than they work, and one of the week's weekdays is a holiday. The
 * holiday may be a day they work or a day they are free anyway, so the week
 * is one day more or less. Without a holiday the answer is the work week.
 */
export function undeterminedVacationWeeks(
  dates: readonly string[],
  workdaysPerWeek: number | null | undefined,
): string[] {
  const workWeek = shortWeek(workdaysPerWeek)
  if (workWeek === null) return []
  const reported = new Set(dates)
  const mondays = [...new Set([...reported].map(startOfIsoWeek))].sort()
  return mondays.filter((monday) => {
    const weekdays = weekdaysOf(monday)
    return (
      coversWorkWeek(weekdays.filter((date) => reported.has(date)).length, workWeek) &&
      weekdays.some((date) => isSwedishHolidayISO(date))
    )
  })
}

/** A register row of one of the weeks the payslip's vacation falls in, whichever run reads it. */
export interface VacationWeekRow extends AbsenceDay {
  carried_to_run_id?: string | null
  created_at?: string | null
}

export interface RegisterVacationInput {
  /** The rows the run reads, of every type, its late days among them (EmployeeAbsenceRows.periodDays). */
  periodDays: readonly AbsenceDay[]
  /** The late days among periodDays. */
  lateDays: readonly AbsenceDay[]
  /**
   * Every row of the same weeks, also the ones other runs read
   * (vacationWeekDates): a week that two runs share is still one week.
   */
  weekRows?: readonly VacationWeekRow[]
  workdaysPerWeek: number | null | undefined
  employmentStart?: string | null
  employmentEnd?: string | null
}

/** Vacation counted from the calendar, with what the calculation should tell about it. */
export interface CountedVacationDays {
  ok: true
  /** Days off to count, in days of the employee's own schedule. */
  daysOff: number
  /** The dates they are, sorted. */
  dates: string[]
  /** The late days among them. */
  lateDates: string[]
  /** Vacation registered on a Saturday or Sunday, which counts no day. */
  weekendDates: string[]
  /** Vacation before the first or after the last day of employment, which counts no day. */
  outsideEmployment: string[]
  /**
   * The dates of `dates` in a week only partly taken off by somebody who
   * works fewer than five days a week. They count as registered, right only
   * when each is a day the employee would have worked.
   */
  partWeekDates: string[]
  /**
   * Late absence of another type on a date an earlier run already counted as
   * vacation (15 §).
   */
  lateOverVacation: string[]
}

export type RegisterVacationDays = CountedVacationDays | { ok: false; reason: VacationPayReason }

/**
 * The weekdays whose rows counting needs besides the run's own: the week of
 * every vacation day for a week shorter than five days (two runs may share
 * it), and the dates of the late days, which an earlier run may have read
 * something else on. Empty when the run's own rows are enough.
 */
export function vacationWeekDates(
  rows: { periodDays: readonly AbsenceDay[]; lateDays: readonly AbsenceDay[] },
  workdaysPerWeek: number | null | undefined,
): string[] {
  const dates = new Set(rows.lateDays.map((d) => d.absence_date))
  if (shortWeek(workdaysPerWeek) !== null) {
    for (const day of rows.periodDays) {
      if (day.absence_type !== 'vacation') continue
      for (const date of weekdaysOf(startOfIsoWeek(day.absence_date))) dates.add(date)
    }
  }
  return [...dates].sort()
}

/** The vacation days one payslip counts from the calendar, or why they cannot be counted. */
export function registerVacationDays(input: RegisterVacationInput): RegisterVacationDays {
  const employedOn = (date: string) =>
    (!input.employmentStart || date >= input.employmentStart) && (!input.employmentEnd || date <= input.employmentEnd)
  const isVacation = (row: AbsenceDay) => row.absence_type === 'vacation'
  const weekRows = input.weekRows ?? []

  const registered = input.periodDays.filter(isVacation).map((d) => d.absence_date).sort()
  const own = new Set(registered.filter(employedOn))
  const ownWorkdays = [...own].filter(isWorkday)

  const otherAbsence = new Set([...input.periodDays, ...weekRows].filter((d) => !isVacation(d)).map((d) => d.absence_date))
  const doubled = ownWorkdays.filter((date) => otherAbsence.has(date))
  if (doubled.length > 0) return { ok: false, reason: doubleDayReason(doubled) }

  // Every vacation day of the weeks, one per date: the rows of the weeks
  // where they were read (the run's own are among them), else the run's own.
  const lateVacation = new Set(input.lateDays.filter(isVacation).map((d) => d.absence_date))
  const vacation = new Map<string, { date: string; late: boolean; createdAt: string }>()
  for (const date of own) vacation.set(date, { date, late: lateVacation.has(date), createdAt: '' })
  for (const row of weekRows) {
    if (!isVacation(row) || !employedOn(row.absence_date)) continue
    vacation.set(row.absence_date, {
      date: row.absence_date,
      late: lateVacation.has(row.absence_date) || Boolean(row.carried_to_run_id),
      createdAt: row.created_at ?? '',
    })
  }

  const undetermined = undeterminedVacationWeeks([...vacation.keys()], input.workdaysPerWeek).filter((monday) =>
    ownWorkdays.some((date) => startOfIsoWeek(date) === monday),
  )
  if (undetermined.length > 0) return { ok: false, reason: holidayWeekReason(undetermined) }

  // Every run that reads a part of a week counts in the same order, the days
  // of the week's own run first and late days after them as they came in, so
  // the parts add up to the work week and no more.
  const counted = [...vacation.values()]
    .filter(({ date }) => isWorkday(date))
    .sort(
      (a, b) =>
        Number(a.late) - Number(b.late) ||
        (a.late ? a.createdAt.localeCompare(b.createdAt) : 0) ||
        a.date.localeCompare(b.date),
    )
  const weekTotal = new Map<string, number>()
  for (const { date } of counted) {
    const monday = startOfIsoWeek(date)
    weekTotal.set(monday, (weekTotal.get(monday) ?? 0) + 1)
  }
  const workWeek = shortWeek(input.workdaysPerWeek)
  const weekCap = (monday: string) => {
    const total = weekTotal.get(monday) ?? 0
    return workWeek !== null && coversWorkWeek(total, workWeek) ? workWeek : total
  }
  const usedInWeek = new Map<string, number>()
  let daysOff = 0
  for (const { date } of counted) {
    const monday = startOfIsoWeek(date)
    const before = usedInWeek.get(monday) ?? 0
    const after = Math.min(weekCap(monday), before + 1)
    usedInWeek.set(monday, after)
    if (own.has(date)) daysOff += after - before
  }

  const partWeek = (date: string) =>
    workWeek !== null && weekdaysOf(startOfIsoWeek(date)).some((weekday) => !vacation.has(weekday))
  return {
    ok: true,
    daysOff: roundPaidDays(daysOff),
    dates: ownWorkdays,
    lateDates: ownWorkdays.filter((date) => lateVacation.has(date)),
    weekendDates: [...own].filter((date) => isoWeekday(date) > 5),
    outsideEmployment: registered.filter((date) => !employedOn(date) && isWorkday(date)),
    partWeekDates: ownWorkdays.filter(partWeek),
    lateOverVacation: [...new Set(input.lateDays.filter((d) => !isVacation(d)).map((d) => d.absence_date))]
      .filter((date) => isWorkday(date) && vacation.has(date) && !own.has(date))
      .sort(),
  }
}

function doubleDayReason(dates: readonly string[]): VacationPayReason {
  const days = describeLateDates(dates)
  return {
    sv:
      `${days} har både semester och annan frånvaro i lönekalendern. Semester är hela dagar, så ta bort den ena. ` +
      'En dag med sjukdom, eller med VAB eller föräldraledighet som är semesterlönegrundande, räknas inte som semesterdag när ' +
      'den anställde har begärt det utan dröjsmål (Semesterlagen 15 §). Beräkna sedan om.',
    en:
      `${days.replaceAll(' till ', ' to ')} carries both vacation and other absence in the payroll calendar. Vacation is whole days, so remove one of them. ` +
      'A day of sickness, or of leave for a sick child or parental leave that earns vacation pay, is not a vacation day when the ' +
      'employee asked for that without delay (Semesterlagen 15 §). Then calculate again.',
  }
}

function holidayWeekReason(mondays: readonly string[]): VacationPayReason {
  return {
    sv:
      `semestern i veckan från ${mondays.join(', ')} täcker fler vardagar än den anställde arbetar per vecka, och veckan har en helgdag, ` +
      'så antalet semesterdagar går inte att avgöra. Ta bort semestern i lönekalendern på de dagar den anställde inte skulle ha arbetat, och beräkna om.',
    en:
      `the vacation in the week from ${mondays.join(', ')} covers more weekdays than the employee works per week, and the week has a public holiday, ` +
      'so the number of vacation days cannot be told. Remove the vacation in the payroll calendar on the days the employee would not have worked, then calculate again.',
  }
}
