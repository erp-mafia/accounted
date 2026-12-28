import type { SupabaseClient } from '@supabase/supabase-js'
import { hasEnded, todayIsoStockholm } from '@/lib/dates/iso'
import { bookingDeadline } from './booking-deadline'
import { resolvePeriodLockForDate } from './period-status'

/**
 * Whether a fiscal year is still being worked on, so that a verifikat can be
 * added inside it. Once the work with a period is finished, a correction is
 * booked in the period it is found in (BFNAR 2013:2, the comment on punkt 2.17
 * and 2.18). That period can be a month there; the whole fiscal year is what
 * is asked about here.
 *
 * That a year is open here does not answer it: a year from 2010 is open the
 * moment its file is imported. So a year that has ended counts as finished
 * when it is closed or locked here, when its annual report is out for
 * signature, signed or registered, and in any case once its last month should
 * have been booked (bookingDeadline). The annual accounts may take longer (six
 * months, BFL 6 kap. 7 §), but what they add is dated on the year's last day.
 *
 * `year` is what a file says: the company's own year, when it has one, may be
 * longer. Throws on a failed read, since the answer decides what is posted.
 */
export async function isYearStillWorkedOn(
  supabase: SupabaseClient,
  companyId: string,
  year: { start: string; end: string },
): Promise<boolean> {
  const { data: own, error } = await supabase
    .from('fiscal_periods')
    .select('id, period_end')
    .eq('company_id', companyId)
    .lte('period_start', year.start)
    .gte('period_end', year.end)
    .maybeSingle()
  if (error) throw new Error(error.message)
  const today = todayIsoStockholm()
  const lastDay: string = own?.period_end ?? year.end
  if (!hasEnded(lastDay, today)) return true
  if (today > bookingDeadline(lastDay)) return false
  // Its last day decides: a company lock date earlier in the year leaves the rest of it open.
  const { status } = await resolvePeriodLockForDate(supabase, companyId, lastDay)
  if (status.lookup_failed) throw new Error('the lock date could not be read')
  if (status.status !== 'open') return false
  return !(await hasAnnualReport(supabase, companyId, year.start, own?.id))
}

/** An annual report for the year or a later one: made here, or registered as the company's cached registry answer lists it. */
async function hasAnnualReport(supabase: SupabaseClient, companyId: string, start: string, periodId?: string): Promise<boolean> {
  const { data: company, error } = await supabase
    .from('companies').select('reports:tic_snapshot->financialReports').eq('id', companyId).maybeSingle()
  if (error) throw new Error(error.message)
  const registered = (Array.isArray(company?.reports) ? company.reports : []) as Array<{ periodEnd?: string | null; isInterimReport?: boolean | null }>
  if (registered.some((report) => report.isInterimReport !== true && (report.periodEnd ?? '') >= start)) return true
  if (!periodId) return false
  const { data: versions, error: versionsError } = await supabase
    .from('annual_report_versions')
    .select('id')
    .eq('company_id', companyId)
    .eq('fiscal_period_id', periodId)
    .in('status', ['ready_for_signature', 'signed', 'filed', 'registered'])
    .limit(1)
  if (versionsError) throw new Error(versionsError.message)
  return (versions ?? []).length > 0
}
