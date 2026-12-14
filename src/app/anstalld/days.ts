/**
 * Calendar days for the employee's page, as ISO dates (YYYY-MM-DD). A day is
 * handled as noon UTC, so adding days and reading the weekday never crosses
 * a date line or a clock change. "Today" is never made here: the page asks
 * todayIsoStockholm().
 */
import { isSwedishHolidayISO } from '@/lib/tax/swedish-holidays'

const atNoon = (iso: string) => new Date(`${iso}T12:00:00Z`)
const toIso = (date: Date) => date.toISOString().slice(0, 10)

export function addDays(iso: string, days: number): string {
  const date = atNoon(iso)
  date.setUTCDate(date.getUTCDate() + days)
  return toIso(date)
}

/** 0 for Monday to 6 for Sunday. */
export const weekdayOf = (iso: string): number => (atNoon(iso).getUTCDay() + 6) % 7

export const isWeekend = (iso: string): boolean => weekdayOf(iso) >= 5

/** A day people ordinarily work: neither a weekend nor a Swedish public holiday. */
export const isWorkday = (iso: string): boolean => !isWeekend(iso) && !isSwedishHolidayISO(iso)

/** The Monday of the day's week. */
export const mondayOf = (iso: string): string => addDays(iso, -weekdayOf(iso))

/** The ISO week number of the day's week (the week of its Thursday). */
export function isoWeekNumber(iso: string): number {
  const thursday = atNoon(addDays(mondayOf(iso), 3))
  const firstOfYear = Date.UTC(thursday.getUTCFullYear(), 0, 1)
  return Math.floor((thursday.getTime() - firstOfYear) / (7 * 86_400_000)) + 1
}

/** The days from one day to another, both included; empty when the second is before the first. */
export function daysBetween(from: string, to: string): string[] {
  const days: string[] = []
  for (let day = from; day <= to && days.length < 400; day = addDays(day, 1)) days.push(day)
  return days
}

/** The first day of the day's month, and of the month so many months away. */
export function firstOfMonth(iso: string, monthsAway = 0): string {
  const date = atNoon(`${iso.slice(0, 7)}-01`)
  date.setUTCMonth(date.getUTCMonth() + monthsAway)
  return toIso(date)
}

/** The days of the month the day is in. */
export function daysOfMonth(iso: string): string[] {
  const first = firstOfMonth(iso)
  const next = firstOfMonth(iso, 1)
  return daysBetween(first, addDays(next, -1))
}

/** A day in words, in the reader's language: "mån 14 dec". */
export function dayInWords(iso: string, locale: string): string {
  return new Intl.DateTimeFormat(locale, { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' })
    .format(atNoon(iso))
    .replace(/\./g, '')
}

/** The weekday alone: "mån". */
export function weekdayInWords(iso: string, locale: string): string {
  return new Intl.DateTimeFormat(locale, { weekday: 'short', timeZone: 'UTC' }).format(atNoon(iso)).replace(/\./g, '')
}

/** A month in words: "december 2026". */
export function monthInWords(iso: string, locale: string): string {
  return new Intl.DateTimeFormat(locale, { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(atNoon(iso))
}

/** Minutes of a clock time (HH:MM). */
export const minutesOf = (clock: string): number => {
  const [hours, minutes] = clock.split(':').map(Number)
  return hours * 60 + minutes
}
