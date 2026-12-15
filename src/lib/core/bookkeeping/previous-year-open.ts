import type { SupabaseClient } from '@supabase/supabase-js'
import { resolvePreviousFiscalPeriod, type PreviousPeriodAnchor } from './period-service'
import { resolvePeriodLockForDate } from './period-status'

/** The räkenskapsår before the one being closed, while it still takes verifikat. */
export interface OpenPreviousYear {
  id: string
  period_start: string
  period_end: string
}

/**
 * The year before `period` when it still takes verifikat, so its result and
 * its closing balances can still change; null when it does not, or when there
 * is none. "Takes verifikat" is the write verdict for that year's last day
 * (period-status.ts): a closed year, a locked year and a company lock date on
 * or after that day all refuse it. The previous year is the adjacent one only
 * (resolvePreviousFiscalPeriod); a first year, or one after a gap, has none.
 *
 * 'unknown' when the lock state could not be read. Throws when the previous
 * year could not.
 */
export async function previousYearStillOpen(
  supabase: SupabaseClient,
  companyId: string,
  period: PreviousPeriodAnchor,
): Promise<OpenPreviousYear | null | 'unknown'> {
  const previous = await resolvePreviousFiscalPeriod<OpenPreviousYear>(
    supabase,
    companyId,
    period,
    'id, period_start, period_end',
  )
  if (!previous) return null
  const { status } = await resolvePeriodLockForDate(supabase, companyId, previous.period_end)
  if (status.lookup_failed) return 'unknown'
  return status.status === 'open' ? previous : null
}
