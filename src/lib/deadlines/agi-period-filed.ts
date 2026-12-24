/**
 * Whether an AGI redovisningsperiod's first declaration is filed. It lives in
 * the deadlines block beside AGI_RECEIPT_STATUSES (agi-filed.ts), below
 * payroll and payments in the module layers (lib/modules/README.md).
 *
 * Filed means Skatteverket's kvittens for the month is on record. The
 * period's declaration carries it (AGI_RECEIPT_STATUSES) until a correction
 * takes the row over; after that agi_kvittenser keeps every kvittens, and the
 * run whose declaration was signed keeps its agi_submitted_at stamp. A
 * declaration awaiting signature is not filed: it is sent in when it is
 * signed.
 *
 * Only a kvittens counts, never an AGI deadline ticked off by hand. The AGI
 * generator reads this to leave every frånvarouppgift out of a rättelse
 * (Kontroller ba_824, lib/salary/agi/xml-generator.ts), and a first
 * declaration left without its frånvarouppgifter can never get them
 * (Teknisk beskrivning 1.1.18.2, 9.3), while a file ba_824 refuses says so at
 * upload. The late-day gate (correctionPeriodFiled, lib/salary/late-days.ts)
 * is broader on purpose: a declaration awaiting signature or a deadline
 * marked done keeps a late day out of a correction. The deadline generator
 * reads the same kvittens and receipt status for whole years at once
 * (fetchFiledAgiPeriods, lib/tax/deadline-generator.ts).
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import { addMonthsIso, previousMonthEndIso } from '@/lib/dates/iso'
import { AGI_RECEIPT_STATUSES } from './agi-filed'
import { agiReportingPeriod, formatAgiPeriodDashed, type AgiReportingPeriod } from './agi-reporting-period'

/**
 * `declaration`: the period's agi_declarations row as the caller read it, or
 * null. A receipt status on it answers without a query; an unreadable answer
 * is an error, never "not filed".
 */
export async function agiPeriodFiled(
  supabase: SupabaseClient,
  companyId: string,
  period: AgiReportingPeriod,
  declaration: { status: string } | null,
): Promise<{ ok: true; filed: boolean } | { ok: false; error: unknown }> {
  if (declaration && AGI_RECEIPT_STATUSES.includes(declaration.status)) return { ok: true, filed: true }
  // payment_date is NOT NULL, so the payout month is exactly this range
  // (as readOtherRunsPaidInPeriod reads it).
  const monthStart = `${formatAgiPeriodDashed(period)}-01`
  const monthEnd = previousMonthEndIso(addMonthsIso(monthStart, 1))
  const [kvittenser, filedRuns] = await Promise.all([
    supabase
      .from('agi_kvittenser')
      .select('id')
      .eq('company_id', companyId)
      .eq('period_year', period.periodYear)
      .eq('period_month', period.periodMonth)
      .limit(1),
    supabase
      .from('salary_runs')
      .select('period_year, period_month, payment_date')
      .eq('company_id', companyId)
      .gte('payment_date', monthStart)
      .lte('payment_date', monthEnd)
      .not('agi_submitted_at', 'is', null),
  ])
  const error = kvittenser.error ?? filedRuns.error
  if (error) return { ok: false, error }
  const runs = (filedRuns.data ?? []) as Array<{ period_year: number; period_month: number; payment_date: string }>
  const runFiled = runs.some((run) => {
    const runPeriod = agiReportingPeriod(run)
    return runPeriod.periodYear === period.periodYear && runPeriod.periodMonth === period.periodMonth
  })
  return { ok: true, filed: ((kvittenser.data ?? []) as unknown[]).length > 0 || runFiled }
}

/**
 * Whether the company has recorded that the AGI with this pay was filed
 * outside Accounted: the period's AGI deadline is marked done
 * (agi-filings.mark, or the mark in Viktiga datum), and the pay had been paid
 * out (`paidAt`, the run's paid_at) when the mark was made. Pay paid out after
 * it was not in the declaration the mark stands for, so it is still asked for;
 * marking the period again covers it.
 *
 * No kvittens stands behind a mark, so it answers one question only: whether
 * to go on asking for the filing (the payroll checklist, and the run page
 * through readAgiFilingMark). agiPeriodFiled stays the rule for what a
 * declaration may hold. A correction run declares the month anew, so its
 * caller does not ask this.
 */
export async function agiPeriodMarkedFiled(
  supabase: SupabaseClient,
  companyId: string,
  period: AgiReportingPeriod,
  paidAt: string | null,
): Promise<{ ok: true; marked: boolean } | { ok: false; error: unknown }> {
  if (!paidAt) return { ok: true, marked: false }
  const { data, error } = await supabase
    .from('deadlines')
    .select('completed_at, status_changed_at')
    .eq('company_id', companyId)
    .eq('tax_deadline_type', 'arbetsgivardeklaration')
    .eq('tax_period', formatAgiPeriodDashed(period))
    .eq('is_completed', true)
    .is('dismissed_at', null)
  if (error) return { ok: false, error }
  return { ok: true, marked: ((data ?? []) as MarkTimes[]).some((row) => markCoversPay(row, paidAt)) }
}

type MarkTimes = { completed_at: string | null; status_changed_at: string | null }

/**
 * Whether the pay was out when the mark was made. completed_at can be the
 * filing date the person gave, and status_changed_at is then the moment of the
 * mark: the later of the two is when it was made.
 */
function markCoversPay(row: MarkTimes, paidAt: string): boolean {
  const paid = Date.parse(paidAt)
  return [row.completed_at, row.status_changed_at].some((at) => at !== null && Date.parse(at) >= paid)
}

/** The month's AGI deadline as the run page shows the mark and sets it (POST /api/deadlines/:id/complete). */
export interface AgiFilingMark {
  deadline_id: string
  /** Marked as filed outside Accounted, for this pay: agiPeriodMarkedFiled's rule. */
  marked: boolean
  /** Ticked off, though maybe before this pay went out: a new mark then takes the old tick off first. */
  ticked: boolean
  /** The day on the tick: the filing date given with it, or the day it was made. */
  completed_at: string | null
}

/**
 * The mark with the deadline that carries it, for a run paid out at `paidAt`.
 * Null when there is none to show or set: the pay is not out, the company has
 * no AGI deadline for the month, or Skatteverket's kvittens confirmed it (what
 * is filed then is the kvittens' to say, never a mark's).
 */
export async function readAgiFilingMark(
  supabase: SupabaseClient,
  companyId: string,
  period: AgiReportingPeriod,
  paidAt: string | null,
): Promise<{ ok: true; mark: AgiFilingMark | null } | { ok: false; error: unknown }> {
  if (!paidAt) return { ok: true, mark: null }
  const { data, error } = await supabase
    .from('deadlines')
    .select('id, status, is_completed, completed_at, status_changed_at')
    .eq('company_id', companyId)
    .eq('tax_deadline_type', 'arbetsgivardeklaration')
    .eq('tax_period', formatAgiPeriodDashed(period))
    .is('dismissed_at', null)
    .order('due_date', { ascending: true })
  if (error) return { ok: false, error }
  const rows = (data ?? []) as Array<MarkTimes & { id: string; status: string | null; is_completed: boolean }>
  if (rows.length === 0 || rows.some((row) => row.status === 'confirmed')) return { ok: true, mark: null }
  const covering = rows.find((row) => row.is_completed && markCoversPay(row, paidAt))
  const row = covering ?? rows[0]
  return {
    ok: true,
    mark: { deadline_id: row.id, marked: covering !== undefined, ticked: row.is_completed, completed_at: row.completed_at },
  }
}
