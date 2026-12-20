/**
 * A new verifikat's date against where the person is working: a notice beside
 * the form, never a refusal. The date alone decides the räkenskapsår, and a
 * new verifikat opens on today's date when there is no better one
 * (suggested-voucher-date.ts), so with last year picked in the sidebar it can
 * land in this year and be missing from the list the person returns to.
 *
 * Silent when the date was stated by what is being booked (a bank row, a
 * skattekonto row, an order, a momsperiod): that date is the event's own, not
 * one the person can have mistyped.
 *
 * At most one notice: another räkenskapsår says more than another month.
 */
import { fiscalYearShortName } from './suggest-fiscal-period'
import type { FiscalPeriod } from '@/types'

type NamedPeriod = Pick<FiscalPeriod, 'id' | 'name'>

export type VoucherDateNotice =
  | { kind: 'other_year'; year: string; working: string }
  | { kind: 'other_month'; previous: string; current: string }

export function voucherDateNotice(input: {
  entryDate: string
  /** The date came with what is being booked, unchanged by the person. */
  dateIsStated: boolean
  /** The räkenskapsår holding the date; null when none does (the form says that itself). */
  datePeriod: NamedPeriod | null | undefined
  /** The räkenskapsår picked in the sidebar; null for all years. */
  workingPeriod: NamedPeriod | null | undefined
  /** Month (YYYY-MM) of the verifikat booked before this one (lastPostedMonth). */
  previousMonth?: string | null
}): VoucherDateNotice | null {
  const { entryDate, dateIsStated, datePeriod, workingPeriod, previousMonth } = input
  if (dateIsStated || !entryDate || !datePeriod) return null
  if (workingPeriod && workingPeriod.id !== datePeriod.id) {
    return {
      kind: 'other_year',
      year: fiscalYearShortName(datePeriod.name),
      working: fiscalYearShortName(workingPeriod.name),
    }
  }
  const month = entryDate.slice(0, 7)
  if (previousMonth && previousMonth !== month) {
    return { kind: 'other_month', previous: previousMonth, current: month }
  }
  return null
}

/**
 * The month of the last verifikat booked on a date the person chose, per
 * company, until the page is loaded anew (a company switch does that). Kept
 * here and not in the form: every verifikat gets a new form, so a value in
 * its own state was gone before the next verifikat could be compared with it.
 */
const postedMonths = new Map<string, string>()

export function rememberPostedMonth(companyId: string | null | undefined, entryDate: string): void {
  if (companyId && entryDate) postedMonths.set(companyId, entryDate.slice(0, 7))
}

export function lastPostedMonth(companyId: string | null | undefined): string | null {
  return (companyId && postedMonths.get(companyId)) || null
}
