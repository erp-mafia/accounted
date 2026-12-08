/**
 * A service period printed without its year ("1 mars - 30 juni", "Period:
 * mars - juni"), given the year the document implies (#4669). The accrual
 * suggested from the stated period (lib/bookkeeping/accruals/stated-period.ts)
 * needs two calendar dates, and the reading was told both to write every date
 * as YYYY-MM-DD and never to infer the period from the invoice date, so such a
 * period came back empty, or with a year the model picked by itself.
 *
 * Two layers, as for the email's dates (./email-date-context.ts). The model
 * never picks a year: a boundary printed without one comes back in an ISO 8601
 * form without a year (SERVICE_PERIOD_RULE), --MM-DD for a day and --MM for a
 * whole month, whose start is its first day and whose end is its last, known
 * only once the year is (February). Code then gives it a year, the same way
 * every time:
 *
 *   - When the other boundary prints its year ("1 mars - 30 juni 2027"), the
 *     start falls in the end's year, or the year before when it would
 *     otherwise come after the end ("1 november - 28 februari 2027" starts
 *     2026-11-01); the end falls in the start's year, or the year after.
 *   - When neither does, the invoice date settles it among the period in the
 *     invoice's year, the year before and the year after (an end before its
 *     start ends the following year), in this order: the period that starts
 *     on the invoice date or within PREPAID_DAYS after it (billed in advance:
 *     an invoice of 20 February for "1 mars - 28 februari" is for the year
 *     ahead, not the one it falls in); else the period the invoice date lies
 *     in; else the period that ended within ARREARS_DAYS before it (billed
 *     afterwards: an invoice of 5 July for "1 mars - 30 juni" is for this
 *     year's). Starts are a year apart, so each step finds one period at most.
 *
 * No period is better than a wrong one. Without an invoice date, with an
 * invoice date that no period starts near, holds or ended near, or when a
 * printed day does not exist in the year it lands in (29 February outside a
 * leap year), the boundary without a year is left empty, and with it the
 * suggestion: a person fills the period in by hand. A boundary printed with
 * its year is never changed, and a reading without a boundary in a form
 * without a year is returned as it is.
 */
import { addDaysIso, addMonthsIso, previousMonthEndIso } from '@/lib/dates/iso'
import { isSaneDateString } from '@/lib/invariants/iso-date'

/** The system prompt's rule for the service period. Static, so the prompt stays one cacheable text. */
export const SERVICE_PERIOD_RULE =
  'only when the document explicitly states the period the charge covers ("Avtalsperiod", "Period", "Avser perioden", "Försäkringstid", "Subscription period", coverage dates). ' +
  'Never infer the period from invoice/due dates, and never add a year the document does not print with a boundary. ' +
  'A boundary printed with its year is YYYY-MM-DD, a month printed with its year taking its first resp. last day. ' +
  'A boundary printed without its year is written in the ISO 8601 form without a year, and the system gives it its year: a day as --MM-DD, a month printed without a day as --MM. ' +
  '"1 mars - 30 juni" is --03-01 and --06-30; "mars - juni" is --03 and --06; "1 mars - 30 juni 2027" is --03-01 and 2027-06-30; "mars - juni 2027" is --03 and 2027-06-30; "2027-03-01 - 2027-06-30" is 2027-03-01 and 2027-06-30.'

/** How long before its start a period may be billed in advance. */
export const PREPAID_DAYS = 92
/** How long after its end a period may be billed afterwards. */
export const ARREARS_DAYS = 92

/** A day without a year, as the reading writes it. */
const YEARLESS_DAY_RE = /^--(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/
/** A month without a year or a day, as the reading writes it. */
const YEARLESS_MONTH_RE = /^--(0[1-9]|1[0-2])$/

/** A leap year: a day that is not in it is in no year (30 February). */
const LEAP_YEAR = 2024

/** How the boundaries without a year were placed: by the other boundary, by the invoice date, or not at all. */
export type ServicePeriodSettledBy = 'other_boundary' | 'invoice_date' | 'unplaced'

interface ReadPeriod {
  invoiceDate: string | null
  servicePeriodStart?: string | null
  servicePeriodEnd?: string | null
}

/** A boundary written without its year. */
interface YearlessBoundary {
  /** Its MM-DD in a leap year, to order it against the other boundary. */
  key: string
  /** The boundary in `year`, or null where its day does not exist that year (29 February). */
  inYear(year: number): string | null
}

/** A date that exists, or null. */
function existing(iso: string): string | null {
  return isSaneDateString(iso) ? iso : null
}

/**
 * The boundary a value writes without its year, or null for any other value:
 * a printed day stays that day, a month is its first day as a start and its
 * last day, in the year it lands in, as an end.
 */
function yearless(value: unknown, side: 'start' | 'end'): YearlessBoundary | null {
  if (typeof value !== 'string') return null
  const text = value.trim()
  const day = YEARLESS_DAY_RE.exec(text)
  if (day) {
    const monthDay = `${day[1]}-${day[2]}`
    return { key: monthDay, inYear: (year) => existing(`${year}-${monthDay}`) }
  }
  const month = YEARLESS_MONTH_RE.exec(text)
  if (!month) return null
  const first = (year: number) => `${year}-${month[1]}-01`
  const inYear = (year: number) =>
    existing(side === 'start' ? first(year) : previousMonthEndIso(addMonthsIso(first(year), 1)))
  return { key: (inYear(LEAP_YEAR) ?? '').slice(5), inYear }
}

/** The period the invoice date settles, by the order the module comment gives, or null. */
function periodByInvoiceDate(
  start: YearlessBoundary,
  end: YearlessBoundary,
  invoiceDate: string,
): { start: string; end: string } | null {
  const year = Number(invoiceDate.slice(0, 4))
  const candidates = [year - 1, year, year + 1].map((startYear) => {
    const endYear = end.key < start.key ? startYear + 1 : startYear
    const from = start.inYear(startYear)
    const to = end.inYear(endYear)
    // A printed 29 February outside a leap year is weighed as the 28th, so the
    // period is still compared, and refused below if it is the one chosen.
    return { start: from, end: to, from: from ?? `${startYear}-02-28`, to: to ?? `${endYear}-02-28` }
  })
  const prepaidUntil = addDaysIso(invoiceDate, PREPAID_DAYS)
  const arrearsFrom = addDaysIso(invoiceDate, -ARREARS_DAYS)
  const chosen =
    candidates.find((p) => p.from >= invoiceDate && p.from <= prepaidUntil) ??
    candidates.find((p) => p.from <= invoiceDate && invoiceDate <= p.to) ??
    candidates.find((p) => p.to < invoiceDate && p.to >= arrearsFrom)
  // The chosen period's day does not exist that year: none, never the next leap year's.
  if (!chosen?.start || !chosen.end) return null
  return { start: chosen.start, end: chosen.end }
}

/**
 * Give the reading's service period boundaries written without a year (--MM-DD,
 * --MM) their year, by the rule in the module comment. Returns the invoice
 * with full dates, or with the boundaries without a year emptied where no year
 * can be given, and how they were placed; a reading without such a boundary
 * comes back as the same object, with settledBy null.
 */
export function settleServicePeriodYears<T extends ReadPeriod>(
  invoice: T,
): { invoice: T; settledBy: ServicePeriodSettledBy | null } {
  const startYearless = yearless(invoice.servicePeriodStart, 'start')
  const endYearless = yearless(invoice.servicePeriodEnd, 'end')
  if (!startYearless && !endYearless) return { invoice, settledBy: null }

  let start: string | null = invoice.servicePeriodStart ?? null
  let end: string | null = invoice.servicePeriodEnd ?? null
  if (startYearless && endYearless) {
    const invoiceDate = invoice.invoiceDate
    const placeable =
      typeof invoiceDate === 'string' &&
      isSaneDateString(invoiceDate) &&
      startYearless.inYear(LEAP_YEAR) !== null &&
      endYearless.inYear(LEAP_YEAR) !== null
    const period = placeable ? periodByInvoiceDate(startYearless, endYearless, invoiceDate) : null
    start = period?.start ?? null
    end = period?.end ?? null
  } else if (startYearless) {
    // Only the end prints its year: the start in that year, or the year before.
    start =
      typeof end === 'string' && isSaneDateString(end)
        ? startYearless.inYear(Number(end.slice(0, 4)) - (startYearless.key > end.slice(5) ? 1 : 0))
        : null
  } else if (endYearless) {
    // Only the start prints its year: the end in that year, or the year after.
    end =
      typeof start === 'string' && isSaneDateString(start)
        ? endYearless.inYear(Number(start.slice(0, 4)) + (endYearless.key < start.slice(5) ? 1 : 0))
        : null
  }

  const placed = (!startYearless || start !== null) && (!endYearless || end !== null)
  const settledBy: ServicePeriodSettledBy = !placed
    ? 'unplaced'
    : startYearless && endYearless
      ? 'invoice_date'
      : 'other_boundary'
  return { invoice: { ...invoice, servicePeriodStart: start, servicePeriodEnd: end }, settledBy }
}
