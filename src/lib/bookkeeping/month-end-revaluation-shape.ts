import type { SupabaseClient } from '@supabase/supabase-js'
import { addDaysIso } from '@/lib/dates/iso'
import { BookkeepingDatabaseError, type BookkeepingOperation } from '@/lib/bookkeeping/errors'

/**
 * The shape of a month end's currency revaluation and its återföring
 * (currency-revaluation-monthly.ts), read from one verifikat and its fiscal
 * year. A leaf: engine.ts reads it to keep the pair's drafts out of the
 * generic commit and a half's storno on its own date, the storno service to
 * refuse a rättelse of a half, and the monthly revaluation, which imports the
 * engine, reads it too. In SQL the inline rättelse functions and
 * delete_last_voucher read is_month_end_revaluation_half, the same rule
 * (migration 20261210021600).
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

/**
 * Whether a verifikat has a month end's shape in the fiscal year it is booked
 * in (hasMonthEndRevaluationShape). Reads the year only for a
 * currency_revaluation; every other verifikat answers false with no read. A
 * failed read throws BookkeepingDatabaseError under `operation`: an unknown
 * is never let through. The ordinary commit refuses a draft of this shape
 * (engine.ts), so neither half is posted alone.
 */
export async function hasMonthEndRevaluationShapeInYear(
  supabase: SupabaseClient,
  companyId: string,
  entry: { source_type?: string | null; source_id: string | null; entry_date: string; fiscal_period_id: string },
  operation: BookkeepingOperation,
): Promise<boolean> {
  if (entry.source_type !== 'currency_revaluation') return false
  const { data: period, error } = await supabase
    .from('fiscal_periods')
    .select('period_start, period_end')
    .eq('id', entry.fiscal_period_id)
    .eq('company_id', companyId)
    .maybeSingle()
  if (error) throw new BookkeepingDatabaseError(operation, error.message, error.code)
  if (!period) return false
  return hasMonthEndRevaluationShape(entry, period as { period_start: string; period_end: string })
}

/**
 * Whether a month end's revaluation is turned back the next day by an
 * återföring that names it, posted or stornoed since: the monthly run posts
 * the two together. A revaluation on a month end with none, as the year's
 * revaluation run on a mid-year date posts it (the v1 as_of_date, the MCP
 * closing_date), is no half of a pair. A failed read throws
 * BookkeepingDatabaseError under `operation`.
 */
export async function monthEndRevaluationTurnedBack(
  supabase: SupabaseClient,
  companyId: string,
  revaluation: { id: string; entry_date: string },
  operation: BookkeepingOperation,
): Promise<boolean> {
  const { data, error } = await supabase
    .from('journal_entries')
    .select('id')
    .eq('company_id', companyId)
    .eq('source_type', 'currency_revaluation')
    .eq('source_id', revaluation.id)
    .eq('entry_date', addDaysIso(revaluation.entry_date, 1))
    .in('status', ['posted', 'reversed'])
    .limit(1)
  if (error) throw new BookkeepingDatabaseError(operation, error.message, error.code)
  return (data ?? []).length > 0
}

/**
 * Whether a booked verifikat is half of a month end's pair: a
 * currency_revaluation with the shape in its year, and for the revaluation
 * the återföring that turns it back (monthEndRevaluationTurnedBack); the
 * återföring names its revaluation. Every other verifikat answers false with
 * no read. A failed read throws BookkeepingDatabaseError under `operation`.
 */
export async function isMonthEndRevaluationHalf(
  supabase: SupabaseClient,
  companyId: string,
  entry: { id: string; source_type?: string | null; source_id: string | null; entry_date: string; fiscal_period_id: string },
  operation: BookkeepingOperation,
): Promise<boolean> {
  if (!(await hasMonthEndRevaluationShapeInYear(supabase, companyId, entry, operation))) return false
  return entry.source_id != null || monthEndRevaluationTurnedBack(supabase, companyId, entry, operation)
}
