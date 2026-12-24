/**
 * Hours in the byrå's time register: what a person may type, how hours add
 * up, and the share of the worked hours that is billed. Hours are decimals
 * with two places (public.byra_time_entries), so the rows of a client add up
 * to exactly the hours its invoice shows.
 */
import { parseDecimalInput, roundDecimals } from '@/lib/money'

/** Most hours one entry holds: a day (the table's CHECK). */
export const MAX_ENTRY_HOURS = 24

const CLOCK = /^(\d{1,2}):([0-5]\d)$/
const MINUTES = /^(\d{1,4})\s*(?:m|min|minuter|minutes)$/i

/**
 * The hours a person typed: a decimal ("1,5", "1.5"), hours and minutes
 * ("1:30") or minutes ("45 min"), rounded to two places. Null when it is not
 * hours one entry can hold: more than a day, nothing, or not a number.
 */
export function parseHoursInput(input: string): number | null {
  const text = input.trim()
  const clock = CLOCK.exec(text)
  const minutes = MINUTES.exec(text)
  const hours = clock ? Number(clock[1]) + Number(clock[2]) / 60 : minutes ? Number(minutes[1]) / 60 : parseDecimalInput(text.replace(/\s*h$/i, ''))
  if (hours === null) return null
  const rounded = roundDecimals(hours, 2)
  return rounded > 0 && rounded <= MAX_ENTRY_HOURS ? rounded : null
}

const inLocale = (locale: string) => new Intl.NumberFormat(locale === 'en' ? 'en-GB' : 'sv-SE', { maximumFractionDigits: 2 })
const SV = inLocale('sv')
const EN = inLocale('en')

/** Hours as shown and as typed back: "1,5" in Swedish, "1.5" in English, no trailing zeros. */
export function formatHours(hours: number, locale: string): string {
  return (locale === 'en' ? EN : SV).format(hours)
}

/** The sum of hours, without the binary drift of adding decimals. */
export function sumHours(hours: readonly number[]): number {
  return roundDecimals(
    hours.reduce((sum, h) => sum + h, 0),
    2,
  )
}

/**
 * The billable share: hours to bill of hours worked, in whole percent. Worked
 * hours are client and internal hours; absence is not work and is left out.
 * Null with no worked hours, where there is no share.
 */
export function billableShare(billable: number, worked: number): number | null {
  return worked > 0 ? Math.round((100 * billable) / worked) : null
}

/**
 * The hours to bill after the worked hours change: they follow the worked
 * hours until someone sets them apart (nothing billed, or another number).
 */
export function billableAfter(before: { hours: number; billable_hours: number }, hours: number): number {
  return before.billable_hours === before.hours ? hours : before.billable_hours
}
