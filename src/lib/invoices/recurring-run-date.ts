/**
 * Pure date helpers for recurring invoice schedules that are safe to import
 * from client components (no Supabase, PDF or email imports). The cron-side
 * service (recurring-schedule-service.ts) builds on the same primitives so
 * the dialog, the routes and the cron agree on what "the schedule's grid"
 * means: every run date has day = min(day_of_month, last day of that month),
 * and the month phase is fixed by the first run date.
 */

import { ISO_DATE_RE } from '@/lib/invariants'
import { todayIsoStockholm } from '@/lib/dates/iso'

/**
 * The longest interval a schedule can have: every other year. The dialog, the
 * request schemas and the cron read it here; the database holds the same cap
 * in recurring_invoice_schedules_interval_months_check.
 */
export const MAX_INTERVAL_MONTHS = 24

/** Last day of the month (1-indexed result, 0-indexed month). */
export function lastDayOfMonth(year: number, monthIndex0: number): number {
  // Day 0 of next month = last day of this month.
  return new Date(Date.UTC(year, monthIndex0 + 1, 0)).getUTCDate()
}

export function isoFromParts(year: number, monthIndex0: number, day: number): string {
  const yyyy = year.toString().padStart(4, '0')
  const mm = (monthIndex0 + 1).toString().padStart(2, '0')
  const dd = day.toString().padStart(2, '0')
  return `${yyyy}-${mm}-${dd}`
}

/** Calendar-validated parts of a yyyy-mm-dd string, or null. */
export function parseIsoDate(iso: string): { year: number; month0: number; day: number } | null {
  if (!ISO_DATE_RE.test(iso)) return null
  const year = Number(iso.slice(0, 4))
  const month0 = Number(iso.slice(5, 7)) - 1
  const day = Number(iso.slice(8, 10))
  if (month0 < 0 || month0 > 11 || day < 1 || day > lastDayOfMonth(year, month0)) return null
  return { year, month0, day }
}

/**
 * True when `iso` is a calendar-valid date whose day is exactly where the
 * schedule's day_of_month lands in that month (31 -> 28/29/30 in shorter
 * months). A run date off the grid would make the cron's "advance one
 * interval from the due date" step drift to day_of_month on the next run,
 * so both write paths refuse it instead of silently normalizing.
 */
export function runDateMatchesDayOfMonth(iso: string, dayOfMonth: number): boolean {
  const parsed = parseIsoDate(iso)
  if (!parsed) return false
  return parsed.day === Math.min(dayOfMonth, lastDayOfMonth(parsed.year, parsed.month0))
}

/**
 * The first date on or after `fromIso` that sits on the schedule grid for
 * day_of_month: this month's occurrence if it has not passed, otherwise next
 * month's (31 -> 28/29/30 in shorter months). The one definition of "the
 * first run date for a day of the month": computeInitialRunDate (create
 * route, MCP staging and commit) and the create dialog both derive from it,
 * passing Stockholm's today, or the start of a later month the user picked.
 */
export function firstRunDateOnOrAfter(fromIso: string, dayOfMonth: number): string {
  const from = parseIsoDate(fromIso)
  if (!from) throw new Error(`invalid date: ${fromIso}`)
  if (!Number.isInteger(dayOfMonth) || dayOfMonth < 1 || dayOfMonth > 31) {
    throw new Error(`invalid day_of_month: ${dayOfMonth}`)
  }
  const { year, month0, day } = from
  const thisMonthDay = Math.min(dayOfMonth, lastDayOfMonth(year, month0))
  if (day <= thisMonthDay) return isoFromParts(year, month0, thisMonthDay)
  const nextYear = month0 === 11 ? year + 1 : year
  const nextMonth0 = (month0 + 1) % 12
  return isoFromParts(
    nextYear,
    nextMonth0,
    Math.min(dayOfMonth, lastDayOfMonth(nextYear, nextMonth0)),
  )
}

/**
 * Whether a run dated `runDate` falls after the schedule's end date.
 * end_date is the last day a run may create an invoice (inclusive), so a
 * schedule ending 2027-06-30 still bills on 2027-06-30 and never on
 * 2027-07-01; null or empty is no end. The one comparison the dialog, the
 * save doors, the hourly run and the cash forecast make: a run after the end
 * creates nothing and pauses the schedule.
 */
export function runDateAfterEnd(runDate: string, endDate: string | null | undefined): boolean {
  return typeof endDate === 'string' && endDate !== '' && runDate > endDate
}

/**
 * Same year-month as `iso`, day moved onto the schedule grid for
 * day_of_month. Used by the edit dialog to keep the date field in step when
 * the user edits the day (the stored month is the schedule's phase; the
 * server recomputes a day-only edit). Returns `iso` unchanged when it is not
 * parseable.
 */
export function alignRunDateToDay(iso: string, dayOfMonth: number): string {
  const parsed = parseIsoDate(iso)
  if (!parsed) return iso
  return isoFromParts(
    parsed.year,
    parsed.month0,
    Math.min(dayOfMonth, lastDayOfMonth(parsed.year, parsed.month0)),
  )
}

/**
 * The first `count` run dates starting at `firstIso` and stepping
 * interval_months on the grid. Preview only (the cron computes each next
 * date from the actual due date); returns [] for an unparseable first date.
 */
export function projectRunDates(
  firstIso: string,
  dayOfMonth: number,
  intervalMonths: number,
  count: number,
): string[] {
  const parsed = parseIsoDate(firstIso)
  if (!parsed || count <= 0) return []
  const out: string[] = [firstIso]
  let { year, month0 } = parsed
  while (out.length < count) {
    const m = month0 + intervalMonths
    year += Math.floor(m / 12)
    month0 = m % 12
    out.push(isoFromParts(year, month0, Math.min(dayOfMonth, lastDayOfMonth(year, month0))))
  }
  return out
}

/**
 * Resolve the calendar date (yyyy-mm-dd) and hour (0-23) in Europe/Stockholm
 * for a given instant. The recurring cron runs in UTC on Vercel and the
 * dialog runs in whatever zone the browser is in, but users pick dates and a
 * send hour in Swedish local time, so every surface asks "what day and hour
 * is it in Sweden right now" through this one function. Uses Intl (DST-aware,
 * no extra dependency); hourCycle 'h23' guarantees a 0-23 hour.
 */
export function getStockholmDateHour(instant: Date): { date: string; hour: number } {
  const hour = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Stockholm', hour: '2-digit', hourCycle: 'h23' }).format(instant)
  return { date: todayIsoStockholm(instant), hour: Number(hour) }
}
