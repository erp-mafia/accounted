/**
 * Dates of the Uppgifter page in the person's language: weekday and month names, day
 * headings, the week's range and when a task was ticked. Calendar dates
 * (YYYY-MM-DD) are read in UTC, so no zone moves a day; a tick's time is the
 * Swedish clock's.
 */
import { addDaysIso } from '@/lib/dates/iso'

/** A Monday, for the weekday names. */
const A_MONDAY = '2026-11-23'

/**
 * One form of date in both languages, built once: an Intl.DateTimeFormat costs
 * far more to build than to use, and the week view formats dates on every row
 * of every render.
 */
function inBothLanguages(options: Intl.DateTimeFormatOptions): (locale: string) => Intl.DateTimeFormat {
  const sv = new Intl.DateTimeFormat('sv-SE', options)
  const en = new Intl.DateTimeFormat('en-GB', options)
  return (locale) => (locale === 'en' ? en : sv)
}

const WEEKDAY = inBothLanguages({ weekday: 'long', timeZone: 'UTC' })
const SHORT_WEEKDAY = inBothLanguages({ weekday: 'short', timeZone: 'UTC' })
const MONTH = inBothLanguages({ month: 'long', timeZone: 'UTC' })
const SHORT_MONTH = inBothLanguages({ month: 'short', timeZone: 'UTC' })
const DAY_HEADING = inBothLanguages({ weekday: 'long', day: 'numeric', month: 'short', timeZone: 'UTC' })
const DAY_HEADING_YEAR = inBothLanguages({ weekday: 'long', day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' })
const SHORT_DATE = inBothLanguages({ day: 'numeric', month: 'short', timeZone: 'UTC' })
const SHORT_DATE_YEAR = inBothLanguages({ day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' })
const TICKED_AT = inBothLanguages({
  day: 'numeric',
  month: 'short',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
  timeZone: 'Europe/Stockholm',
})

const utcDay = (iso: string) => new Date(`${iso}T00:00:00Z`)
/** The text with its first letter in capitals: Swedish weekday names are written in lower case. */
export const capitalize = (text: string) => text.charAt(0).toLocaleUpperCase() + text.slice(1)

/** The name of ISO weekday 1 (Monday) to 7 (Sunday): "torsdag", "Thursday". */
export function weekdayName(weekday: number, locale: string): string {
  return WEEKDAY(locale).format(utcDay(addDaysIso(A_MONDAY, weekday - 1)))
}

/** A day's short weekday, capitalized: "Tors", "Thu". */
export function shortWeekday(date: string, locale: string): string {
  return capitalize(SHORT_WEEKDAY(locale).format(utcDay(date)))
}

/** The name of month 1 (January) to 12 (December): "februari", "February". */
export function monthName(month: number, locale: string): string {
  return MONTH(locale).format(utcDay(`2026-${String(month).padStart(2, '0')}-01`))
}

/** Its short name, without the full stop Swedish writes: "feb", "Feb". */
export function shortMonthName(month: number, locale: string): string {
  return SHORT_MONTH(locale).format(utcDay(`2026-${String(month).padStart(2, '0')}-01`)).replace('.', '')
}

/** A yearly task can be late for a year, so a date in another year than `today` names its year. */
const inAnotherYear = (date: string, today?: string) => today !== undefined && date.slice(0, 4) !== today.slice(0, 4)

/** A day's heading: "Torsdag 26 nov.", "Thursday 26 Nov"; given today, with the year when it is another. */
export function dayHeading(date: string, locale: string, today?: string): string {
  return capitalize((inAnotherYear(date, today) ? DAY_HEADING_YEAR : DAY_HEADING)(locale).format(utcDay(date)))
}

/** A short calendar date: "26 nov.", "26 Nov"; given today, with the year when it is another. */
export function shortDate(date: string, locale: string, today?: string): string {
  return (inAnotherYear(date, today) ? SHORT_DATE_YEAR : SHORT_DATE)(locale).format(utcDay(date))
}

/** The days of a week: "23 nov. - 29 nov.". */
export function weekRange(weekStart: string, weekEnd: string, locale: string): string {
  return `${shortDate(weekStart, locale)} - ${shortDate(weekEnd, locale)}`
}

/** When a task was ticked, on the Swedish clock: "26 nov. 14:02". */
export function tickedAt(at: string, locale: string): string {
  return TICKED_AT(locale).format(new Date(at))
}

/** The week number of an ISO week label: 48 for 2026-W48. */
export function weekNumber(weekLabel: string): number {
  return Number(weekLabel.slice(weekLabel.indexOf('W') + 1))
}
