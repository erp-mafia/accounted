import type { SupabaseClient } from '@supabase/supabase-js'
import { requireFiscalPeriod } from '@/lib/bookkeeping/fiscal-period-row'

/**
 * The fiscal year a report is asked for, scoped to the company: what the
 * chosen date range is checked against (parseReportDateRange). A year the
 * company does not have throws PERIOD_NOT_FOUND (404) and a failed read
 * throws the database's error, so a report never goes on without its year
 * and drops the range.
 */
export async function readReportPeriod(
  supabase: SupabaseClient,
  companyId: string,
  periodId: string,
): Promise<{ period_start: string; period_end: string }> {
  const periodRead = await supabase
    .from('fiscal_periods')
    .select('period_start, period_end')
    .eq('id', periodId)
    .eq('company_id', companyId)
    .single()
  return requireFiscalPeriod(periodRead)
}
