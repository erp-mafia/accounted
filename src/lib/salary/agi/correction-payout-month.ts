/**
 * Whether a correction run may be paid out in another month than the run it
 * corrects.
 *
 * A correction declares its pay again for the same redovisningsperiod, where
 * its individuppgifter replace the filed ones. The period follows the payout
 * month (agi-reporting-period.ts), so a correction moved to another month
 * declares there instead, as a first declaration, and nothing takes the filed
 * individuppgifter back: Skatteverket then has the same pay twice, and charges
 * tax and avgifter for both months.
 *
 * Pay that really went out in the other month is moved in two steps the
 * generator already handles: a correction in the filed month without the
 * employees withdraws their individuppgifter (planIndividuppgifter), and the
 * run of the other month pays them.
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import { agiReportingPeriod, type AgiReportingPeriod } from '@/lib/deadlines/agi-reporting-period'
import { AGI_AT_SKATTEVERKET_STATUSES } from '../late-days'
import { filedIndividuppgifter, type AGIStoredDeclaration } from './xml-generator'

type CorrectedRun = { payment_date: string; period_year: number; period_month: number }
type MonthDeclaration = AGIStoredDeclaration & { salary_run_id: string | null; salary_run_ids: string[] | null }

/**
 * The month in which the pay this run corrects is at Skatteverket, when the
 * new payout date would declare it in another month. Null when nothing
 * stands in the way: the month is the same, or its declaration was never
 * sent, holds nobody, or is about another run's pay. A month filed outside
 * Accounted is not known here: what is on file there cannot be withdrawn from
 * here either (filedIndividuppgifter).
 */
export async function monthCorrectedPayIsFiledIn(
  supabase: SupabaseClient,
  companyId: string,
  run: { id: string; corrects_run_id: string },
  paymentDate: string,
): Promise<{ ok: true; period: AgiReportingPeriod | null } | { ok: false; message: string }> {
  const { data: corrected, error } = await supabase
    .from('salary_runs')
    .select('payment_date, period_year, period_month')
    .eq('id', run.corrects_run_id)
    .eq('company_id', companyId)
    .maybeSingle()
  if (error) return { ok: false, message: error.message }
  if (!corrected) return { ok: true, period: null }

  const period = agiReportingPeriod(corrected as CorrectedRun)
  const next = agiReportingPeriod({ ...(corrected as CorrectedRun), payment_date: paymentDate })
  if (next.periodYear === period.periodYear && next.periodMonth === period.periodMonth) return { ok: true, period: null }

  const { data: row, error: rowError } = await supabase
    .from('agi_declarations')
    .select('salary_run_id, salary_run_ids, status, xml_content, individuppgifter')
    .eq('company_id', companyId)
    .eq('period_year', period.periodYear)
    .eq('period_month', period.periodMonth)
    .maybeSingle()
  if (rowError) return { ok: false, message: rowError.message }
  const declaration = row as MonthDeclaration | null
  if (!declaration) return { ok: true, period: null }

  // Awaiting signature counts as filed: signing it is one click away.
  const atSkatteverket = AGI_AT_SKATTEVERKET_STATUSES.includes(declaration.status) ? true : undefined
  if (filedIndividuppgifter(declaration, atSkatteverket).length === 0) return { ok: true, period: null }

  const covered = [declaration.salary_run_id, ...(declaration.salary_run_ids ?? [])]
  if (declaration.salary_run_id === null || covered.includes(run.corrects_run_id) || covered.includes(run.id)) {
    return { ok: true, period }
  }
  // Held by a run that was itself corrected: an earlier link of this chain.
  const { data: holder, error: holderError } = await supabase
    .from('salary_runs')
    .select('status')
    .eq('id', declaration.salary_run_id)
    .eq('company_id', companyId)
    .maybeSingle()
  if (holderError) return { ok: false, message: holderError.message }
  return { ok: true, period: (holder as { status: string } | null)?.status === 'corrected' ? period : null }
}
