/**
 * What the firm earned for each hour it worked for a client, over whole
 * months that have ended. Pure: the reads are in load-earned.ts.
 *
 * Earned = what the client's invoices give for the period's work, plus what
 * is still to be invoiced for it.
 * - An invoice counts as it stands (excluding VAT), so a discount given on
 *   the draft counts too. One whose work spans several periods is split: its
 *   fixed price by the month, the rest by its hours.
 * - A fixed price not yet invoiced counts by the month: a quarter's price is
 *   a third per month.
 * - Hours not yet invoiced count at the price their invoice would have.
 *
 * Hours = every hour worked for the client, also those nobody bills: an hour
 * given away is what the figure is there to show.
 */
import { addDaysIso, addMonthsIso } from '@/lib/dates/iso'
import { roundOre, sumOre } from '@/lib/money'
import { sumHours } from '../hours'
import {
  activityKey,
  coveredBy,
  hourlyPriceOf,
  INTERVAL_MONTHS,
  intervalOf,
  rebill,
  type AgreementTerms,
  type BillBasis,
  type BilledInterval,
  type FirmPrices,
  type UnbilledHours,
} from './compute'

/** Whole months: the first day of the first, the last day of the last. */
export interface MonthPeriod {
  from: string
  to: string
}

export const EARNED_PRESETS = ['month', 'quarter', 'year', '12m'] as const
export type EarnedPreset = (typeof EARNED_PRESETS)[number]

/** The last month, quarter or twelve months that have ended, or the ended months of the year; in January the year before. */
export function endedPeriod(preset: EarnedPreset, today: string): MonthPeriod {
  const thisMonth = `${today.slice(0, 7)}-01`
  const to = addDaysIso(thisMonth, -1)
  if (preset === 'month') return { from: addMonthsIso(thisMonth, -1), to }
  if (preset === '12m') return { from: addMonthsIso(thisMonth, -12), to }
  if (preset === 'year') return { from: `${to.slice(0, 4)}-01-01`, to }
  const quarter = `${today.slice(0, 4)}-${String(Math.floor((Number(today.slice(5, 7)) - 1) / 3) * 3 + 1).padStart(2, '0')}-01`
  return { from: addMonthsIso(quarter, -3), to: addDaysIso(quarter, -1) }
}

/** The last day of a month, YYYY-MM. */
export const lastDayOf = (month: string): string => addDaysIso(addMonthsIso(`${month}-01`, 1), -1)

export const MAX_MONTHS = 24

/** Why months asked for by name cannot be counted: what the firm earned in a month is known when it has ended. */
export function monthsProblem(period: MonthPeriod, today: string): { field: 'from' | 'to'; sv: string; en: string } | null {
  if (period.to >= `${today.slice(0, 7)}-01`) return { field: 'to', sv: 'Välj månader som har tagit slut.', en: 'to must be a month that has ended.' }
  if (period.from > period.to) return { field: 'from', sv: 'Första månaden måste komma före den sista.', en: 'from must not be after to.' }
  if (addMonthsIso(period.from, MAX_MONTHS) <= period.to) return { field: 'from', sv: `Välj högst ${MAX_MONTHS} månader.`, en: `At most ${MAX_MONTHS} months at a time.` }
  return null
}

/** The first days of the months from one day to another. */
function monthsOf(period: MonthPeriod): string[] {
  const months: string[] = []
  for (let month = `${period.from.slice(0, 7)}-01`; month <= period.to; month = addMonthsIso(month, 1)) months.push(month)
  return months
}

const within = (day: string, period: MonthPeriod) => day >= period.from && day <= period.to

/** An invoice of hours, a fixed price or both, as it stands: SEK excluding VAT. */
export interface EarnedInvoice {
  /** Null for one in another currency that has no rate yet: what its client earned is then not known. */
  amount: number | null
  hours: ReadonlyArray<Pick<UnbilledHours, 'activity' | 'worked_on' | 'billable_hours'>>
  intervals: readonly BilledInterval[]
}

const sum = (values: readonly number[]): number => values.reduce((total, value) => total + value, 0)

/**
 * The part of an invoice that is for the period's work: its fixed price by the
 * month, as before it was invoiced, and the rest by the hours billed by the
 * hour, at their prices. The parts of all periods make up the whole invoice.
 */
export function invoicedInPeriod(invoice: EarnedInvoice & { amount: number }, terms: AgreementTerms | null, prices: FirmPrices, period: MonthPeriod): number {
  const months = invoice.intervals.flatMap((interval) => monthsOf({ from: interval.start, to: interval.end }))
  const ofMonths = months.length > 0 ? months.filter((month) => within(month, period)).length / months.length : 0
  const agreed = terms?.fixed_price ? terms.fixed_price * invoice.intervals.length : invoice.amount
  const fixed = months.length > 0 ? Math.min(invoice.amount, agreed) : 0

  const byTheHour = invoice.hours.filter((row) => !coveredBy(terms, row))
  const rows = (byTheHour.length > 0 ? byTheHour : invoice.hours).map((row) => ({ ...row, price: hourlyPriceOf(terms, prices, row.activity) }))
  const priced = rows.every((row) => row.price !== null)
  const weight = (some: typeof rows) => sum(some.map((row) => row.billable_hours * (priced ? row.price! : 1)))
  const all = weight(rows)
  const ofHours = all > 0 ? weight(rows.filter((row) => within(row.worked_on, period))) / all : ofMonths
  return roundOre(fixed * ofMonths + (invoice.amount - fixed) * ofHours)
}

/** The fixed price of the period's months that are on no invoice, whether or not their interval has ended. */
function unbilledFixedPrice(terms: AgreementTerms, billed: readonly BilledInterval[], period: MonthPeriod): number {
  if (terms.model === 'hourly' || !terms.billing_interval) return 0
  const months = monthsOf(period).filter((month) => month >= terms.starts_on && !billed.some((interval) => month >= interval.start && month <= interval.end))
  return roundOre(((terms.fixed_price ?? 0) * months.length) / INTERVAL_MONTHS[terms.billing_interval])
}

/** Hours worked for a client, billed or not. */
export interface WorkedHours {
  activity: string | null
  worked_on: string
  hours: number
  billable_hours: number
}

export interface EarnedClientInput {
  /** What the client's bill is worked out from, with the hours on no invoice yet, also those before the period. */
  basis: BillBasis
  entries: readonly UnbilledHours[]
  invoices: readonly EarnedInvoice[]
  /** The period's hours. */
  worked: readonly WorkedHours[]
}

export interface Earned {
  hours: number
  amount: number
  /** Null with no hours worked, or while some of the hours have no price, or an invoice in another currency no rate. */
  per_hour: number | null
}

export interface EarnedClient extends Earned {
  /** Activities whose hours have no price yet (null: hours without an activity). */
  unpriced: Array<string | null>
  activities: EarnedActivity[]
}

export interface EarnedActivity extends Earned {
  activity: string | null
}

const perHour = (amount: number, hours: number): number | null => (hours > 0 ? roundOre(amount / hours) : null)

/**
 * What each activity earned of a client's amount. Hours billed by the hour
 * earned their price; what is left of the amount is the fixed price's, and
 * goes to the hours it covers, in proportion to them. With no covered hours,
 * or an amount below the hourly prices (a discount), all share by their price.
 */
function byActivity(known: number | null, worked: readonly WorkedHours[], terms: AgreementTerms | null, prices: FirmPrices): EarnedActivity[] {
  const amount = known ?? 0
  const rows = worked.map((row) => {
    const price = coveredBy(terms, row) ? undefined : hourlyPriceOf(terms, prices, row.activity)
    return { row, covered: price === undefined, unpriced: price === null && row.billable_hours > 0, own: row.billable_hours * (price ?? 0) }
  })
  const own = sum(rows.map((row) => row.own))
  const coveredHours = sum(rows.map(({ covered, row }) => (covered ? row.hours : 0)))
  const allHours = sum(rows.map(({ row }) => row.hours))
  const shareOf = ({ row, covered, own: value }: (typeof rows)[number]): number => {
    if (coveredHours > 0 && amount >= own) return covered ? ((amount - own) * row.hours) / coveredHours : value
    return own > 0 ? (amount * value) / own : (amount * row.hours) / allHours
  }
  const groups = new Map<string | null, { activity: string | null; hours: number[]; amount: number; unpriced: boolean }>()
  for (const item of rows) {
    const { activity } = item.row
    const key = activity === null ? null : activityKey(activity)
    const group = groups.get(key) ?? { activity, hours: [], amount: 0, unpriced: false }
    group.hours.push(item.row.hours)
    group.amount += shareOf(item)
    group.unpriced ||= item.unpriced
    groups.set(key, group)
  }
  return [...groups.values()].map(({ activity, hours, amount: earned, unpriced }) => {
    const total = sumHours(hours)
    return { activity, hours: total, amount: roundOre(earned), per_hour: unpriced || known === null ? null : perHour(earned, total) }
  })
}

export function earnedByClient(client: EarnedClientInput, prices: FirmPrices, period: MonthPeriod): EarnedClient {
  const { terms, billedIntervals } = client.basis
  // To the end of the interval the period stops in, so none of its hours wait; a line per day, to take the period's.
  const through = (terms && intervalOf(terms, period.to)?.end) ?? period.to
  const bill = rebill(client, prices, { through, groupBy: 'day' })
  const amount = sumOre([
    ...client.invoices.map((invoice) => (invoice.amount === null ? 0 : invoicedInPeriod({ ...invoice, amount: invoice.amount }, terms, prices, period))),
    terms ? unbilledFixedPrice(terms, billedIntervals, period) : 0,
    ...bill.lines.filter((line) => line.kind === 'hours' && within(line.from, period)).map((line) => line.amount),
  ])
  const { unpriced } = rebill({ basis: client.basis, entries: client.entries.filter((entry) => within(entry.worked_on, period)) }, prices, { through, groupBy: 'day' })
  const hours = sumHours(client.worked.map((row) => row.hours))
  const known = client.invoices.every((invoice) => invoice.amount !== null)
  return {
    hours,
    amount,
    per_hour: known && unpriced.length === 0 ? perHour(amount, hours) : null,
    unpriced,
    activities: hours > 0 ? byActivity(known ? amount : null, client.worked, terms, prices) : [],
  }
}

/** Several clients or activities as one. Those without a price for all their hours are left out: their amount is not the whole. */
export function earnedTogether(parts: readonly Earned[]): Earned {
  const known = parts.filter((part) => part.per_hour !== null)
  const amount = sumOre(known.map((part) => part.amount))
  const hours = sumHours(known.map((part) => part.hours))
  return { hours, amount, per_hour: perHour(amount, hours) }
}

/** The clients' activities together, one row per activity. One that lacks a price somewhere has no figure per hour. */
export function activitiesTogether(clients: readonly EarnedClient[]): EarnedActivity[] {
  const groups = new Map<string | null, EarnedActivity[]>()
  for (const row of clients.flatMap((client) => client.activities)) {
    const key = row.activity === null ? null : activityKey(row.activity)
    groups.set(key, [...(groups.get(key) ?? []), row])
  }
  return [...groups.values()].map((rows) => {
    const amount = sumOre(rows.map((row) => row.amount))
    const hours = sumHours(rows.map((row) => row.hours))
    return { activity: rows[0]!.activity, hours, amount, per_hour: rows.some((row) => row.per_hour === null) ? null : perHour(amount, hours) }
  })
}

/** What gives least per hour first; what has no figure last. */
export const lowestFirst = (a: Earned, b: Earned): number => {
  if (a.per_hour === null || b.per_hour === null) return Number(a.per_hour === null) - Number(b.per_hour === null) || b.hours - a.hours
  return a.per_hour - b.per_hour || b.hours - a.hours
}
