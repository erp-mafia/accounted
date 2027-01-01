import { formatCurrency } from '@/lib/utils'
import type { SalaryRun } from '@/types'
import type { AgiFilingMark } from '@/lib/deadlines/agi-period-filed'

/** Latest-attempt payslip delivery counts, from GET /api/salary/runs/[id]. */
export interface PayslipDeliveriesSummary {
  sent: number
  failed: number
  /** Of failed, the emails that may have arrived: the mail provider gave no clear answer. */
  unconfirmed?: number
  skipped: number
  /** The names of those the payslip did not reach: refused at the send, or bounced after it. */
  not_reached?: string[]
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
  /** The run that corrects this one: null when none does, left out when it could not be read. */
  corrected_by_run_id?: string | null
  payslip_deliveries_summary?: PayslipDeliveriesSummary
  /** The month's mark as filed outside Accounted; null when there is none to show or set. */
  agi_filing_mark?: AgiFilingMark | null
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
