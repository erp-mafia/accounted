import { addDaysIso } from '@/lib/dates/iso'

/**
 * The shape of a month end's currency revaluation and its återföring
 * (currency-revaluation-monthly.ts), read from one verifikat and its fiscal
 * year. A leaf: engine.ts reads it to keep the pair's drafts out of the
 * generic commit, and the monthly revaluation, which imports the engine,
 * reads it too.
 */

/** Whether `iso` is the last day of its month. */
export function isMonthEnd(iso: string): boolean {
  return addDaysIso(iso, 1).slice(8, 10) === '01'
}

/**
 * Whether a currency_revaluation verifikat is half of a month end's pair:
 * the revaluation (no source_id) on a month end before the year's balansdag,
 * or its återföring (naming the revaluation in source_id) on the day after a
 * month end, after the year's first day. Pure.
 *
 * The year-end close's own pair never has this shape: its revaluation is
 * dated the balansdag (ÅRL 4 kap. 13 §), and its återföring the next year's
 * first day (syncCurrencyRevaluationReversals).
 */
export function hasMonthEndRevaluationShape(
  entry: { source_id: string | null; entry_date: string },
  period: { period_start: string; period_end: string },
): boolean {
  const day = entry.entry_date
  if (day < period.period_start || day > period.period_end) return false
  return entry.source_id == null
    ? isMonthEnd(day) && day < period.period_end
    : day > period.period_start && isMonthEnd(addDaysIso(day, -1))
}
