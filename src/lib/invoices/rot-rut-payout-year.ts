import { isPastDue } from '@/lib/dates/iso'
import { getRotRutBegaranLastDay } from '@/lib/tax/deadline-config'

/**
 * The payment year "Begär utbetalning" opens on: the one whose last day for a
 * begäran comes first and has not passed (getRotRutBegaranLastDay). A payout
 * not requested by then is lost, and a file holds one payment year, so in
 * January last year's invoices come before those of the year that has begun.
 * With every last day passed, the newest year. `paymentDays` are the listed
 * invoices' payment dates (YYYY-MM-DD); '' when nothing is listed.
 */
export function payoutYearToOpenOn(paymentDays: readonly string[], today: string): string {
  const years = Array.from(new Set(paymentDays.map((day) => day.slice(0, 4)))).sort()
  const canBeRequested = (year: string) => {
    const lastDay = getRotRutBegaranLastDay(Number(year))
    return lastDay !== null && !isPastDue(lastDay, today)
  }
  return years.find(canBeRequested) ?? years.at(-1) ?? ''
}
