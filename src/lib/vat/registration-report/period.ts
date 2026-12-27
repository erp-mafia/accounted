import { calculatePeriodDates } from '@/lib/reports/period-dates'
import type { MomsPeriod } from '@/types'

/**
 * How often the country's VAT return is filed when nothing else is agreed with
 * its authority: every month in France, where a company with under EUR 4,000
 * of VAT a year may file every quarter (notice to form 3310-CA3-SD), and every
 * quarter elsewhere. Client-safe: the picker starts on the same one.
 */
export function registrationPeriodType(country: string): MomsPeriod {
  return country === 'FR' ? 'monthly' : 'quarterly'
}

/** The last period number of a year, by how often the return is filed. */
export const PERIODS_PER_YEAR: Readonly<Record<MomsPeriod, number>> = { monthly: 12, quarterly: 4, yearly: 1 }

/**
 * How often the report takes the return to be filed, which no setting says: as
 * often as it is asked for, and never less often than is usual in the country.
 */
export function assumedFiling(country: string, asked: MomsPeriod): MomsPeriod {
  const usual = registrationPeriodType(country)
  return PERIODS_PER_YEAR[asked] > PERIODS_PER_YEAR[usual] ? asked : usual
}

/** The period of the report that holds a day. */
export function periodHolding(period_type: MomsPeriod, day: string) {
  const year = Number(day.slice(0, 4))
  const period = Math.ceil(Number(day.slice(5, 7)) * PERIODS_PER_YEAR[period_type] / 12)
  return { period_type, year, period, ...calculatePeriodDates(period_type, year, period) }
}

/** The last day of each period a return is filed for, of those that end from one day to another, in order. */
export function filingEnds(periodType: MomsPeriod, from: string, to: string): string[] {
  const ends: string[] = []
  for (let year = Number(from.slice(0, 4)); year <= Number(to.slice(0, 4)); year++) {
    for (let period = 1; period <= PERIODS_PER_YEAR[periodType]; period++) ends.push(calculatePeriodDates(periodType, year, period).end)
  }
  return ends.filter((end) => end >= from && end <= to)
}
