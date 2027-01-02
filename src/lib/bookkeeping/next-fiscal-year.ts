/**
 * The räkenskapsår a booking needs and the company has not recorded yet.
 *
 * ensureFiscalPeriod is the bank door's: it fills every missing year up to a
 * bank row's date. openNextFiscalYear is every other booking door's, and
 * narrower: it opens only the one year fiscalYearOpenedBy allows, only for a
 * person who may at that door (FiscalYearDoor), and none for a verifikat the
 * company's lock date refuses.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { isBookkeepingWriterRole, isInvoicerRole } from '@/lib/auth/invoicer-role'
import { getActor } from '@/lib/bookkeeping/actor-context'
import { BookkeepingDatabaseError } from '@/lib/bookkeeping/errors'
import {
  fiscalYearOpenedBy,
  missingFiscalYears,
  scheduledFiscalYear,
  type FiscalYearRange,
} from '@/lib/bookkeeping/suggest-fiscal-period'
import { fiscalYearLockedToCalendar, resolveCompanyEntityType } from '@/lib/company/entity-type'
import { insertFiscalYearAfter } from '@/lib/core/bookkeeping/period-service'
import { resolvePeriodStatusForDate } from '@/lib/core/bookkeeping/period-status'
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
  // read-error-ignored: a fast path only; unread, the read of every recorded year below decides, and it answers true for any year that holds the date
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
 * The door a year is opened at. At every one, a person who keeps the books
 * opens it. At the issue of a customer invoice or its credit note
 * ('customer_invoice') two more do: the invoicing role, and the recurring
 * invoice run for the person who set the schedule up
 * (CommitActor.opensFiscalYearFor). Both write through a service client,
 * which the database's own role check on fiscal_periods lets through, so the
 * person's role is checked here.
 */
export type FiscalYearDoor = 'books' | 'customer_invoice'

/** The person a year is opened for at `door`: who acts, or whom a scheduled run names. Null opens none. */
function yearOpener(door: FiscalYearDoor): string | null {
  const actor = getActor()
  if (!actor || actor.type === 'system') return null
  if (actor.type === 'cron') return (door === 'customer_invoice' && actor.opensFiscalYearFor) || null
  return actor.userId ?? null
}

/**
 * What a booking dated `date`, which found no open year, has before it: the
 * räkenskapsår it opens; 'recorded' when the latest year holds the date by now
 * (a booking made at the same moment opened it), so the caller looks again; or
 * null. Null is a date outside the year that follows the latest one
 * (fiscalYearOpenedBy), or nobody who may open it at this door
 * (FiscalYearDoor): a viewer, someone who has left the company, a system run,
 * and every scheduled run but the one named there. Reads only.
 */
export async function missingYearAt(
  supabase: SupabaseClient,
  companyId: string,
  date: string,
  door: FiscalYearDoor = 'books',
): Promise<FiscalYearRange | 'recorded' | null> {
  const userId = yearOpener(door)
  if (!userId) return null

  // Two rows tell a company's only year from its latest one.
  const { data, error } = await supabase
    .from('fiscal_periods')
    .select('period_start, period_end')
    .eq('company_id', companyId)
    .order('period_end', { ascending: false })
    .limit(2)
  if (error) return null
  const latest = data ?? []
  if (latest.length > 0 && latest[0].period_start <= date && date <= latest[0].period_end) return 'recorded'

  const today = todayIsoStockholm()
  const year = fiscalYearOpenedBy(date, latest, today, true)
  if (!year) return null
  // A year a calendar-year form does not open, no form does. The other way round
  // the form decides (a first year shorter than twelve months), and is read only there.
  const anyForm = fiscalYearOpenedBy(date, latest, today, false)
  if (!anyForm && !fiscalYearLockedToCalendar(await resolveCompanyEntityType(supabase, companyId))) return null

  const { data: member, error: memberError } = await supabase
    .from('company_members')
    .select('role')
    .eq('company_id', companyId)
    .eq('user_id', userId)
    .maybeSingle()
  // As the failed read above: no year is opened on a role nobody read.
  if (memberError) return null
  const mayOpen = isBookkeepingWriterRole(member?.role) || (door === 'customer_invoice' && isInvoicerRole(member?.role))
  return mayOpen ? year : null
}

/** The räkenskapsår a booking on `date` opens, or null. Reads only: a preview names it. */
export async function fiscalYearToOpen(
  supabase: SupabaseClient,
  companyId: string,
  date: string,
  door: FiscalYearDoor = 'books',
): Promise<FiscalYearRange | null> {
  const year = await missingYearAt(supabase, companyId, date, door)
  return year === 'recorded' ? null : year
}

/**
 * The lock date can cover a day in a year nobody has opened yet. Refused
 * before the year is created, so that a refused booking leaves no year behind,
 * with the error enforce_company_lock_date gives the posting in a year that is
 * there, in the trigger's words: every door answers the two alike.
 */
async function refuseLockedDay(supabase: SupabaseClient, companyId: string, date: string): Promise<void> {
  const { status, lock_date, lookup_failed } = await resolvePeriodStatusForDate(supabase, companyId, date)
  if (lookup_failed) throw new BookkeepingDatabaseError('find_fiscal_period', 'the lock date could not be read')
  if (status !== 'open') {
    const refusal = `Bokföringen är låst t.o.m. ${lock_date}. Kan inte skapa verifikation med datum ${date}.`
    throw new BookkeepingDatabaseError('create_draft_entry', refusal, 'P0001')
  }
}

/**
 * Open the year missingYearAt answers. True when the caller should look the
 * date up again: the year was opened here, or a booking made at the same
 * moment opened it, before this one looked or while it wrote. Throws
 * PERIOD_LOCKED for a day the lock date covers, unless nothing is posted there.
 */
export async function openNextFiscalYear(
  supabase: SupabaseClient,
  companyId: string,
  date: string,
  door: FiscalYearDoor = 'books',
  { posts = true }: { posts?: boolean } = {},
): Promise<boolean> {
  const userId = yearOpener(door)
  const year = userId ? await missingYearAt(supabase, companyId, date, door) : null
  if (!userId || !year) return false
  if (year !== 'recorded') {
    if (posts) await refuseLockedDay(supabase, companyId, date)
    await ensureFiscalPeriod(supabase, userId, companyId, date)
  }
  return true
}
