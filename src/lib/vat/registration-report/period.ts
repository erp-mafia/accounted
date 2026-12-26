import { calculatePeriodDates } from '@/lib/reports/period-dates'
import type { MomsPeriod } from '@/types'

/**
 * How often the country's VAT return is filed when its authority has not told
 * the company something else: every month in France (form 3310-CA3-SD, I),
 * every quarter elsewhere. Client-safe: the picker starts on the same one.
 */
export function registrationPeriodType(country: string): MomsPeriod {
  return country === 'FR' ? 'monthly' : 'quarterly'
}

/** The last period number of a year, by how often the return is filed. */
export const PERIODS_PER_YEAR: Readonly<Record<MomsPeriod, number>> = { monthly: 12, quarterly: 4, yearly: 1 }

/** The more often filed of two. */
export const moreOften = (a: MomsPeriod, b: MomsPeriod): MomsPeriod => (PERIODS_PER_YEAR[a] > PERIODS_PER_YEAR[b] ? a : b)

/** The last day of each period a return is filed for, of those that end from one day to another, in order. */
export function filingEnds(periodType: MomsPeriod, from: string, to: string): string[] {
  const ends: string[] = []
  for (let year = Number(from.slice(0, 4)); year <= Number(to.slice(0, 4)); year++) {
    for (let period = 1; period <= PERIODS_PER_YEAR[periodType]; period++) ends.push(calculatePeriodDates(periodType, year, period).end)
  }
  return ends.filter((end) => end >= from && end <= to)
}
