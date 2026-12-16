/**
 * The räkenskapsår a booking needs and the company has not recorded yet.
 *
 * ensureFiscalPeriod is the bank door's: it fills every missing year up to a
 * bank row's date. openNextFiscalYear is every other booking door's, and
 * narrower: it opens only the one year fiscalYearOpenedBy allows, and only
 * for a person who keeps the books.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { isBookkeepingWriterRole } from '@/lib/auth/invoicer-role'
import { getActor } from '@/lib/bookkeeping/actor-context'
import {
  fiscalYearOpenedBy,
  missingFiscalYears,
  scheduledFiscalYear,
  type FiscalYearRange,
} from '@/lib/bookkeeping/suggest-fiscal-period'
import { insertFiscalYearAfter } from '@/lib/core/bookkeeping/period-service'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { createLogger } from '@/lib/logger'

const log = createLogger('next-fiscal-year')

/**
 * More years than this between a date and the last recorded year is a
 * mistyped date, not bookkeeping left undone: BFL keeps seven.
 */
const MAX_CHAINED_FISCAL_YEARS = 10

export async function ensureFiscalPeriod(
  supabase: SupabaseClient,
  userId: string,
  companyId: string,
  date: string,
  fiscalYearStartMonth: number = 1
): Promise<boolean> {
  const { data: existing } = await supabase
    .from('fiscal_periods')
    .select('id')
    .eq('company_id', companyId)
    .lte('period_start', date)
    .gte('period_end', date)
    .eq('is_closed', false)
    .limit(1)

  if (existing && existing.length > 0) return true

  const { data: recordedRows, error: recordedError } = await supabase
    .from('fiscal_periods')
    .select('id, period_start, period_end')
    .eq('company_id', companyId)
    .order('period_start', { ascending: true })
  if (recordedError) {
    log.error('Failed to read fiscal periods:', recordedError)
    return false
  }
  const recorded = (recordedRows ?? []) as { id: string; period_start: string; period_end: string }[]

  // Pre-FY guard (issue #1825): a date before the company's first fiscal
  // period must NEVER mint a calendar-year rakenskapsar (a pre-registration
  // year would be legally wrong). Return true and let the pre-FY clamp in
  // createTransactionJournalEntry book the event on the first fiscal year's
  // first day.
  if (recorded.length > 0 && date < recorded[0].period_start) return true

  // A date in a recorded year means that year is closed: nothing to create,
  // the booking meets its lock.
  if (recorded.some((year) => year.period_start <= date && date <= year.period_end)) return true

  // Recorded years decide the next one and fiscal_year_start_month only fills
  // what nothing records. A hole wider than a year fills from its left edge,
  // up to the date: the rest of it stays as it was.
  const years =
    recorded.length > 0
      ? missingFiscalYears(date, recorded, MAX_CHAINED_FISCAL_YEARS)
      : [scheduledFiscalYear(date, fiscalYearStartMonth)]
  if (years.length === 0) {
    log.warn('Date too far past the last fiscal period to chain to', { companyId, date })
    return false
  }

  let previousId = [...recorded].reverse().find((year) => year.period_end < years[0].start)?.id ?? null
  try {
    for (const year of years) {
      previousId = (await insertFiscalYearAfter(supabase, companyId, userId, previousId, year)).id
    }
  } catch (error) {
    // A concurrent booking may have created the year, and the triggers refuse
    // what the law does: the booking then answers from what is there.
    log.error('Failed to create fiscal period:', error)
    return false
  }
  return true
}

/**
 * The räkenskapsår a booking dated `date` opens for the person now acting, or
 * null: none is missing there, the date is not in the year that follows the
 * latest one (fiscalYearOpenedBy), or nobody who keeps the books is acting. A
 * scheduled or system run opens no year, and neither does a viewer or the
 * invoicing role, whose invoices are booked through a service client the
 * database's own role check does not see. Reads only: a preview asks this.
 */
export async function fiscalYearToOpen(
  supabase: SupabaseClient,
  companyId: string,
  date: string,
): Promise<FiscalYearRange | null> {
  const actor = getActor()
  if (!actor?.userId || actor.type === 'cron' || actor.type === 'system') return null

  const { data: latest, error } = await supabase
    .from('fiscal_periods')
    .select('period_start, period_end')
    .eq('company_id', companyId)
    .order('period_end', { ascending: false })
    .limit(1)
  if (error) return null
  const year = fiscalYearOpenedBy(date, latest ?? [], todayIsoStockholm())
  if (!year) return null

  const { data: member } = await supabase
    .from('company_members')
    .select('role')
    .eq('company_id', companyId)
    .eq('user_id', actor.userId)
    .maybeSingle()
  return isBookkeepingWriterRole(member?.role) ? year : null
}

/**
 * Open the year fiscalYearToOpen answers. True when there was one to open:
 * the caller then looks the date up again, also after a failed insert, since
 * a booking made at the same moment may have opened it.
 */
export async function openNextFiscalYear(supabase: SupabaseClient, companyId: string, date: string): Promise<boolean> {
  const userId = getActor()?.userId
  if (!userId || !(await fiscalYearToOpen(supabase, companyId, date))) return false
  await ensureFiscalPeriod(supabase, userId, companyId, date)
  return true
}
