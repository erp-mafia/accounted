/**
 * The run page's view of "filed outside Accounted": the AGI period's deadline
 * and whether its mark stands for this run's pay (agiPeriodMarkedFiled, the
 * rule of the payroll checklist). A mark is never a kvittens: it stamps no
 * declaration and no run, it only stops the page asking for the filing.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { agiPeriodDeadline, agiPeriodMarkedFiled } from '@/lib/deadlines/agi-period-filed'
import { agiReportingPeriod } from '@/lib/deadlines/agi-reporting-period'

export interface RunAgiPeriodMark {
  deadline_id: string
  /** The deadline is ticked, whether or not the tick covers this run's pay. */
  is_completed: boolean
  marked: boolean
}

interface MarkableRun {
  status: string
  agi_generated_at: string | null
  agi_submitted_at: string | null
  is_correction: boolean | null
  paid_at: string | null
  payment_date: string | null
  period_year: number
  period_month: number
}

/**
 * Null when there is nothing to mark: the run is not a booked, paid run with
 * an unfiled AGI, it is a correction (which declares the month anew), or the
 * company has no AGI deadline for the period. An unread answer is an error.
 */
export async function readRunAgiPeriodMark(
  supabase: SupabaseClient,
  companyId: string,
  run: MarkableRun,
): Promise<{ ok: true; mark: RunAgiPeriodMark | null } | { ok: false; error: unknown }> {
  if (run.status !== 'booked' || !run.agi_generated_at || run.agi_submitted_at || run.is_correction || !run.paid_at) {
    return { ok: true, mark: null }
  }
  const period = agiReportingPeriod(run)
  const found = await agiPeriodDeadline(supabase, companyId, period)
  if (!found.ok) return found
  if (!found.deadline) return { ok: true, mark: null }
  const marked = await agiPeriodMarkedFiled(supabase, companyId, period, run.paid_at)
  if (!marked.ok) return marked
  const { id, is_completed } = found.deadline
  return { ok: true, mark: { deadline_id: id, is_completed, marked: marked.marked } }
}
