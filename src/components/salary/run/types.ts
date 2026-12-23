import type { RunAgiPeriodMark } from '@/lib/salary/agi/period-mark'
import { formatCurrency } from '@/lib/utils'
import type { SalaryRun } from '@/types'

/** Latest-attempt payslip delivery counts, from GET /api/salary/runs/[id]. */
export interface PayslipDeliveriesSummary {
  sent: number
  failed: number
  /** Of failed, the emails that may have arrived: the mail provider gave no clear answer. */
  unconfirmed?: number
  skipped: number
  last_sent_at: string | null
}

/** Effective per-employee totals of the latest booked run before this period. */
export interface PreviousRunDiff {
  id: string
  period_year: number
  period_month: number
  by_employee: Record<string, { gross: number; tax: number; net: number }>
}

/** The run payload as the detail GET returns it (additive fields). */
export type RunDetail = SalaryRun & {
  arbetsgivare?: string | null
  previous_run?: PreviousRunDiff | null
  corrected_by_run_id?: string | null
  payslip_deliveries_summary?: PayslipDeliveriesSummary
  /** The AGI period's deadline, when the run's filing can be marked by hand. */
  agi_period_mark?: RunAgiPeriodMark | null
}

export function periodLabelOf(run: Pick<SalaryRun, 'period_year' | 'period_month'>): string {
  return `${run.period_year}-${String(run.period_month).padStart(2, '0')}`
}

/**
 * Every amount on the run page: always two decimals, "14 313,70 kr", the öre
 * the payslip and the verifikat carry. formatCurrency's default drops
 * trailing zeros, which printed employer fees as "14 313,7 kr" (crm#1001).
 */
export function formatRunAmount(amount: number): string {
  return formatCurrency(amount, 'SEK', { minimumFractionDigits: 2 })
}
