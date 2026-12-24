/**
 * What a client pays for its hours, by the agreement: the lines of the next
 * invoice and what they add up to. Pure: the page, the API and the invoice
 * draft all show this one answer.
 *
 *   hourly  every hour at its price.
 *   fixed   the fixed price per interval, and by the hour on top the
 *           activities the agreement prices of their own.
 *   capped  as fixed, but only included_hours of an interval are covered:
 *           the hours above them are billed by the hour.
 *
 * Intervals are whole months counted from starts_on. One is billed when it
 * has ended by `through`, once; hours in an interval that has not ended wait
 * for it. Hours before starts_on are billed by the hour. Hours logged late,
 * into an interval already billed, count against what it covers.
 */
import { computeLineNet } from '@/lib/bookkeeping/invoice-line-amounts'
import { addDaysIso, addMonthsIso } from '@/lib/dates/iso'
import { roundOre, sumOre } from '@/lib/money'
import { sumHours } from '../hours'

export const AGREEMENT_MODELS = ['hourly', 'fixed', 'capped'] as const
export type AgreementModel = (typeof AGREEMENT_MODELS)[number]
export const BILLING_INTERVALS = ['month', 'quarter', 'year'] as const
export type BillingInterval = (typeof BILLING_INTERVALS)[number]
export const LINE_GROUPINGS = ['activity', 'person', 'day'] as const
export type LineGrouping = (typeof LINE_GROUPINGS)[number]

export const INTERVAL_MONTHS: Record<BillingInterval, number> = { month: 1, quarter: 3, year: 12 }

export interface AgreementTerms {
  model: AgreementModel
  hourly_rate: number | null
  fixed_price: number | null
  billing_interval: BillingInterval | null
  included_hours: number | null
  activity_prices: ReadonlyArray<{ activity: string; hourly_rate: number | null }>
  starts_on: string
}

/** Hours to bill that are on no invoice yet. */
export interface UnbilledHours {
  id: string
  user_id: string | null
  activity: string | null
  worked_on: string
  billable_hours: number
}

/** An article of the firm priced by the hour, named as an activity. */
export interface HourArticle {
  id: string
  type: string | null
  name: string
  hourly_rate: number
  vat_rate: number
  revenue_account: string | null
}

/** The firm's own prices, used where the agreement says none. */
export interface FirmPrices {
  /** By activityKey(). */
  articles: ReadonlyMap<string, HourArticle>
  default_hourly_rate: number | null
}

export interface BilledInterval {
  start: string
  end: string
}

/** One line of the invoice. A fixed price has its interval; hours have what they were, on which days, by whom. */
export interface BillLine {
  kind: 'fixed' | 'hours'
  from: string
  to: string
  activity: string | null
  user_id: string | null
  /** Hours above what a fixed price covers. */
  above_included: boolean
  hours: number
  unit_price: number
  amount: number
  article: HourArticle | null
}

export interface ClientBill {
  lines: BillLine[]
  /** The fixed-price intervals the invoice bills. */
  intervals: BilledInterval[]
  /** The hours the invoice takes, covered ones included. */
  entry_ids: string[]
  hours: number
  /** Of them, the hours a fixed price covers. */
  included_hours: number
  /** What the hours are worth at their hourly prices; null when one of them has none. */
  value: number | null
  amount: number
  /** Hours held back until their interval ends, and when it does. */
  waiting: { hours: number; until: string } | null
  /** Activities without any price: the invoice cannot be made until they have one (null: hours without an activity). */
  unpriced: Array<string | null>
}

/** Activities are the same whatever their case. */
export const activityKey = (activity: string): string => activity.trim().toLocaleLowerCase('sv')

/** One client: the company, or for a customer outside Accounted its name, whatever its case. */
export const clientKey = (client: { company_id?: string | null; client_name?: string | null }): string =>
  client.company_id ? client.company_id.toLowerCase() : `name:${(client.client_name ?? '').trim().toLocaleLowerCase('sv')}`

/** The interval a day falls in, counted from starts_on; null before it. */
export function intervalOf(terms: Pick<AgreementTerms, 'billing_interval' | 'starts_on'>, day: string): BilledInterval | null {
  if (!terms.billing_interval || day < terms.starts_on) return null
  const step = INTERVAL_MONTHS[terms.billing_interval]
  const monthsIn = (Number(day.slice(0, 4)) - Number(terms.starts_on.slice(0, 4))) * 12 + Number(day.slice(5, 7)) - Number(terms.starts_on.slice(5, 7))
  const start = addMonthsIso(terms.starts_on, Math.floor(monthsIn / step) * step)
  return { start, end: addDaysIso(addMonthsIso(start, step), -1) }
}

/** The intervals that have ended by `through` and touch none already billed, oldest first. */
export function dueIntervals(terms: AgreementTerms, billed: readonly BilledInterval[], through: string): BilledInterval[] {
  const due: BilledInterval[] = []
  if (terms.model === 'hourly') return due
  for (let next = intervalOf(terms, terms.starts_on); next && next.end <= through; next = intervalOf(terms, addDaysIso(next.end, 1))) {
    const { start, end } = next
    if (!billed.some((done) => done.start <= end && done.end >= start)) due.push(next)
  }
  return due
}

/** The hourly price of an activity: the agreement's for it, the agreement's, the firm's article for it, the firm's. */
export function hourlyPriceOf(terms: AgreementTerms | null, firm: FirmPrices, activity: string | null): number | null {
  const key = activity === null ? null : activityKey(activity)
  const own = key === null ? undefined : terms?.activity_prices.find((price) => activityKey(price.activity) === key)
  return own?.hourly_rate ?? terms?.hourly_rate ?? (key === null ? undefined : firm.articles.get(key)?.hourly_rate) ?? firm.default_hourly_rate
}

/** The interval whose fixed price covers the hours, or null when they are billed by the hour. */
export function coveredBy(terms: AgreementTerms | null, row: Pick<UnbilledHours, 'activity' | 'worked_on'>): BilledInterval | null {
  if (!terms || terms.model === 'hourly') return null
  const key = row.activity === null ? null : activityKey(row.activity)
  return key !== null && terms.activity_prices.some((price) => activityKey(price.activity) === key) ? null : intervalOf(terms, row.worked_on)
}

interface PricedHours {
  entry: UnbilledHours
  hours: number
  above: boolean
}

const groupKey = (row: PricedHours, by: LineGrouping, price: number, article: HourArticle | null): string =>
  JSON.stringify([
    row.above,
    by === 'person' ? row.entry.user_id : by === 'day' ? row.entry.worked_on : null,
    row.entry.activity === null ? null : activityKey(row.entry.activity),
    price,
    article?.id ?? null,
  ])

export function billClient(input: {
  terms: AgreementTerms | null
  firm: FirmPrices
  entries: readonly UnbilledHours[]
  billedIntervals?: readonly BilledInterval[]
  /** Capped agreements: hours already on an invoice, for what an interval has left. */
  billedHours?: ReadonlyArray<Pick<UnbilledHours, 'activity' | 'worked_on' | 'billable_hours'>>
  through: string
  groupBy?: LineGrouping
}): ClientBill {
  const { terms, firm, through } = input
  const groupBy = input.groupBy ?? 'activity'
  const used = new Map<string, number>()
  if (terms?.model === 'capped') {
    for (const row of input.billedHours ?? []) {
      const interval = coveredBy(terms, row)
      if (interval) used.set(interval.start, sumHours([used.get(interval.start) ?? 0, row.billable_hours]))
    }
  }

  const byTheHour: PricedHours[] = []
  const taken: UnbilledHours[] = []
  const covered: number[] = []
  const waiting: UnbilledHours[] = []
  const waitingUntil: string[] = []
  const entries = input.entries
    .filter((row) => row.worked_on <= through && row.billable_hours > 0)
    .sort((a, b) => a.worked_on.localeCompare(b.worked_on) || a.id.localeCompare(b.id))
  for (const entry of entries) {
    const interval = coveredBy(terms, entry)
    if (!interval) {
      taken.push(entry)
      byTheHour.push({ entry, hours: entry.billable_hours, above: false })
      continue
    }
    if (interval.end > through) {
      waiting.push(entry)
      waitingUntil.push(interval.end)
      continue
    }
    taken.push(entry)
    const before = used.get(interval.start) ?? 0
    const left = terms?.model === 'capped' ? Math.max(0, sumHours([terms.included_hours ?? 0, -before])) : Infinity
    const inside = Math.min(left, entry.billable_hours)
    const above = sumHours([entry.billable_hours, -inside])
    used.set(interval.start, sumHours([before, entry.billable_hours]))
    if (inside > 0) covered.push(inside)
    if (above > 0) byTheHour.push({ entry, hours: above, above: true })
  }

  const unpriced = new Map<string | null, string | null>()
  const groups = new Map<string, { line: Omit<BillLine, 'amount'>; hours: number[] }>()
  for (const row of byTheHour) {
    const { activity } = row.entry
    const price = hourlyPriceOf(terms, firm, activity)
    if (price === null) {
      unpriced.set(activity === null ? null : activityKey(activity), activity)
      continue
    }
    const article = activity === null ? null : (firm.articles.get(activityKey(activity)) ?? null)
    const key = groupKey(row, groupBy, price, article)
    const group = groups.get(key)
    if (group) {
      group.hours.push(row.hours)
      group.line.to = row.entry.worked_on
      continue
    }
    groups.set(key, {
      hours: [row.hours],
      line: {
        kind: 'hours',
        from: row.entry.worked_on,
        to: row.entry.worked_on,
        activity,
        user_id: groupBy === 'person' ? row.entry.user_id : null,
        above_included: row.above,
        hours: 0,
        unit_price: price,
        article,
      },
    })
  }

  const intervals = terms ? dueIntervals(terms, input.billedIntervals ?? [], through) : []
  const lines: BillLine[] = [
    ...intervals.map((interval): BillLine => {
      const price = roundOre(terms!.fixed_price ?? 0)
      return { kind: 'fixed', from: interval.start, to: interval.end, activity: null, user_id: null, above_included: false, hours: 0, unit_price: price, amount: price, article: null }
    }),
    ...[...groups.values()].map(({ line, hours }): BillLine => {
      const total = sumHours(hours)
      return { ...line, hours: total, amount: computeLineNet(total, line.unit_price) }
    }),
  ]

  const values = taken.map((entry) => {
    const price = hourlyPriceOf(terms, firm, entry.activity)
    return price === null ? null : computeLineNet(entry.billable_hours, price)
  })
  return {
    lines,
    intervals,
    entry_ids: taken.map((entry) => entry.id),
    hours: sumHours(taken.map((entry) => entry.billable_hours)),
    included_hours: sumHours(covered),
    value: values.includes(null) ? null : sumOre(values as number[]),
    amount: sumOre(lines.map((line) => line.amount)),
    // Days in order, so the first interval to end is the first of them.
    waiting: waitingUntil[0] ? { hours: sumHours(waiting.map((entry) => entry.billable_hours)), until: waitingUntil[0] } : null,
    unpriced: [...unpriced.values()],
  }
}

/** What a client's bill is worked out from beside its hours. */
export interface BillBasis {
  terms: AgreementTerms | null
  billedIntervals: BilledInterval[]
  billedHours: Array<Pick<UnbilledHours, 'activity' | 'worked_on' | 'billable_hours'>>
}

/** The bill of a client for the hours chosen, or all of them, with its lines grouped as asked. */
export function rebill(
  client: { basis: BillBasis; entries: readonly UnbilledHours[] },
  firm: FirmPrices,
  options: { through: string; entryIds?: ReadonlySet<string>; groupBy: LineGrouping },
): ClientBill {
  const { entryIds } = options
  return billClient({
    ...client.basis,
    firm,
    entries: entryIds ? client.entries.filter((entry) => entryIds.has(entry.id)) : client.entries,
    through: options.through,
    groupBy: options.groupBy,
  })
}
