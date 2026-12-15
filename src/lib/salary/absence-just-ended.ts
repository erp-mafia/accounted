/**
 * Whether a person's sick or vab report has just ended, so that they are
 * asked if they are back: the one rule behind the question on the employee's
 * own page (app/anstalld) and the morning mail that points to it
 * (./absence-back-question-mail.ts). A sick report is made for a day at a
 * time, with nobody asked how long it will be, so the day after is when the
 * answer is known.
 *
 * Pure, with nothing a browser cannot load.
 */
import { addDaysIso } from '@/lib/dates/iso'
import { isWorkday } from './workday'

/** The fields of an absence report the rule reads. */
export interface AbsenceToAskAbout {
  absence_type: string
  date_from: string
  date_to: string
  status: string
}

/** How many working days may have passed since the report ended for the page still to ask. */
const ASKED_WORKDAYS_SINCE = 3
/** Never further back than this, whatever the calendar holds. */
export const ASKED_DAYS_BACK = 14

const stands = (report: AbsenceToAskAbout) => report.status !== 'withdrawn' && report.status !== 'rejected'
const sickOrVab = (report: AbsenceToAskAbout) => report.absence_type === 'sick' || report.absence_type === 'vab'

/** The working days strictly between two days. */
export function workdaysBetween(from: string, to: string): number {
  let count = 0
  for (let day = addDaysIso(from, 1); day < to; day = addDaysIso(day, 1)) {
    if (isWorkday(day)) count += 1
  }
  return count
}

/**
 * The sick or vab report that ended on one of the last few working days,
 * when the person may be back or still away: they are then asked. At most
 * three working days may lie between its last day and today, and a day
 * nobody works (a weekend, a public holiday) is not counted: a Thursday is
 * asked about on the Monday, and the day before Christmas on the first
 * working day after it. Nothing is asked when the days since are accounted
 * for already: an absence of any kind stands for today or a day between, or
 * a day since has worked time reported (the person has evidently been
 * back). So answering "still away" can report every day since the report
 * ended without writing over anything.
 */
export function absenceJustEnded<T extends AbsenceToAskAbout>(reports: readonly T[], today: string, workedDays: readonly string[] = []): T | null {
  const earliest = addDaysIso(today, -ASKED_DAYS_BACK)
  const ended = reports
    .filter(
      (report) =>
        stands(report) &&
        sickOrVab(report) &&
        report.date_to < today &&
        report.date_to >= earliest &&
        workdaysBetween(report.date_to, today) <= ASKED_WORKDAYS_SINCE,
    )
    .sort((a, b) => (a.date_to < b.date_to ? 1 : -1))[0]
  if (!ended) return null
  for (let day = addDaysIso(ended.date_to, 1); day <= today; day = addDaysIso(day, 1)) {
    const away = reports.some((report) => stands(report) && report.date_from <= day && day <= report.date_to)
    if (away || workedDays.includes(day)) return null
  }
  return ended
}
