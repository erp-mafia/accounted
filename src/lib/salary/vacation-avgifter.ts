/**
 * The arbetsgivaravgifter on semesterlön for pay that carries none.
 *
 * The lagstadgade arbetsgivaravgifter are part of the semesterlöneskuld (K2
 * punkt 17.10), and none are owed on the vacation pay of somebody whose pay
 * is no underlag for them. Two answers say so: the employee's
 * idrottsersättning tick (sports-compensation.ts), and the review step's
 * avgiftsunderlag of 0 kr on the payslip (adjustedToNoAvgiftUnderlag).
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { addDaysIso, addMonthsIso } from '@/lib/dates/iso'
import { multiplyOre } from '@/lib/money'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { ID_READ_CHUNK } from '@/lib/supabase/read-in-slices'
import { chunk } from '@/lib/utils'
import { adjustedToNoAvgiftUnderlag, type AvgiftUnderlagColumns } from './declared-avgifter'
import { isAdvanceOnlyOpening } from './opening-row'
import { sportsCompensationEmployeeIds } from './sports-compensation-year'
import { YTD_COUNTED_STATUSES } from './ytd'

/**
 * The avgifter a payslip's semesteravsättning carries
 * (salary_run_employees.vacation_accrual_avgifter): the engine's figure, or
 * none when the payslip's avgiftsunderlag is adjusted to 0 kr. Written by the
 * calculation and by the adjustment, so a booked payslip keeps the figure it
 * was booked with.
 */
export function vacationAccrualAvgifter(
  row: AvgiftUnderlagColumns & { vacation_accrual: number; avgifter_rate: number },
): number {
  if (adjustedToNoAvgiftUnderlag(row)) return 0
  return multiplyOre(Number(row.vacation_accrual) || 0, Number(row.avgifter_rate) || 0)
}

interface LiabilityPayslip extends AvgiftUnderlagColumns {
  employee_id: string
  salary_run: { id: string; payment_date: string; status: string }
}

/** Where an employee's vacation can come from besides the payslips here. */
interface EarlierVacation {
  /** employees.employment_start and vacation_days_saved. */
  employment_start: string
  vacation_days_saved: number | null
}

interface OpeningVacation {
  employee_id: string
  cutover_date: string
  advance_only?: boolean | null
  ytd_gross: number | null
  vacation_paid_days_remaining: number | null
  vacation_extra_paid_days_remaining: number | null
  vacation_saved_days_by_year: Record<string, number> | null
  opening_semester_liability: number | null
  opening_semester_liability_avgifter: number | null
}

/**
 * Whether the adjusted payslips account for all the vacation owed: neither
 * vacation nor pay was brought in on the opening balance or the employee card,
 * the employment did not begin before a cutover, and there is one in every
 * month from the one after the employment began (pay in arrears) to the date's
 * own, or the one before when the date's month has not ended. A 0 on the
 * opening balance is not an answer: a field left empty is stored as 0 too.
 */
function earnedOnPayslips(
  card: EarlierVacation,
  opening: OpeningVacation | undefined,
  paidMonths: Set<string>,
  asOfDate: string,
): boolean {
  const broughtIn = [
    card.vacation_days_saved,
    opening?.ytd_gross,
    opening?.vacation_paid_days_remaining,
    opening?.vacation_extra_paid_days_remaining,
    opening?.opening_semester_liability,
    opening?.opening_semester_liability_avgifter,
    ...Object.values(opening?.vacation_saved_days_by_year ?? {}),
  ]
  if (broughtIn.some((amount) => Number(amount) > 0)) return false
  if (opening && !isAdvanceOnlyOpening(opening) && opening.cutover_date > card.employment_start) return false
  const firstOpenMonth = addDaysIso(asOfDate, 1).slice(0, 7)
  let month = addMonthsIso(`${card.employment_start.slice(0, 7)}-01`, 1)
  while (month.slice(0, 7) < firstOpenMonth) {
    if (!paidMonths.has(month.slice(0, 7))) return false
    month = addMonthsIso(month, 1)
  }
  return true
}

/**
 * The employees whose semesterlöneskuld carries no avgifter on the date: paid
 * idrottsersättning today, or paid every month since the employment began on
 * payslips adjusted to an avgiftsunderlag of 0 kr.
 *
 * Everything else keeps them on the whole liability, since the adjustment
 * says nothing about vacation it did not earn: it is made payslip by payslip,
 * does not say why, and is also made for pay under 1 000 kr in the year (SAL
 * 2 kap. 14 §). So they stay with one payslip that is not adjusted, a month
 * without pay included, and with vacation earned outside the payslips
 * (earnedOnPayslips).
 *
 * An adjusted payslip counts when its run is booked and paid by the date, or
 * is the run being booked (`inFlightRunId`). One that is not adjusted counts
 * before it is booked, and after the date once its run is approved: the
 * liability is paid out later, with the avgifter owed then. Callers read this
 * after the payroll they value, so a run booked in between can keep the
 * avgifter, never drop them.
 */
export async function vacationWithoutAvgifterIds(
  supabase: SupabaseClient,
  companyId: string,
  asOfDate: string,
  inFlightRunId?: string,
): Promise<Set<string>> {
  const ids = await sportsCompensationEmployeeIds(supabase, companyId)

  const adjusted = await fetchAllRows<{ employee_id: string }>(({ from, to }) =>
    supabase
      .from('salary_run_employees')
      .select('employee_id, avgifter_basis_override')
      .eq('company_id', companyId)
      .eq('avgifter_basis_override', 0)
      .order('id', { ascending: true })
      .range(from, to),
  )
  const candidates = [...new Set(adjusted.map((row) => row.employee_id))]

  const keeps = ({ salary_run: run, ...row }: LiabilityPayslip) =>
    !adjustedToNoAvgiftUnderlag(row) &&
    run.status !== 'corrected' &&
    (run.payment_date <= asOfDate || (YTD_COUNTED_STATUSES as readonly string[]).includes(run.status))
  const counts = ({ salary_run: run, ...row }: LiabilityPayslip) =>
    adjustedToNoAvgiftUnderlag(row) &&
    (run.id === inFlightRunId || (run.status === 'booked' && run.payment_date <= asOfDate))

  // Decided from this read alone: every payslip of those with one adjusted.
  for (const slice of chunk(candidates, ID_READ_CHUNK)) {
    const payslips = await fetchAllRows<LiabilityPayslip>(({ from, to }) =>
      supabase
        .from('salary_run_employees')
        .select(
          'employee_id, avgifter_basis, avgifter_category, avgifter_basis_override, salary_run:salary_runs!inner(id, payment_date, status)',
        )
        .eq('company_id', companyId)
        .in('employee_id', slice)
        .order('id', { ascending: true })
        .range(from, to) as unknown as PromiseLike<{ data: LiabilityPayslip[] | null; error: { message: string } | null }>,
    )
    const kept = new Set(payslips.filter(keeps).map((row) => row.employee_id))
    const paidMonths = new Map<string, Set<string>>()
    for (const { employee_id: id, salary_run: run } of payslips.filter(counts)) {
      if (kept.has(id)) continue
      paidMonths.set(id, (paidMonths.get(id) ?? new Set()).add(run.payment_date.slice(0, 7)))
    }
    if (paidMonths.size === 0) continue

    const { data: openings, error: openingError } = await supabase
      .from('employee_opening_balances')
      // Every column: advance_only may not exist yet (lib/salary/opening-row.ts).
      .select('*')
      .eq('company_id', companyId)
      .in('employee_id', [...paidMonths.keys()])
    if (openingError) throw openingError
    const { data: cards, error: cardError } = await supabase
      .from('employees')
      .select('id, employment_start, vacation_days_saved')
      .eq('company_id', companyId)
      .in('id', [...paidMonths.keys()])
    if (cardError) throw cardError
    const openingOf = new Map(((openings ?? []) as OpeningVacation[]).map((row) => [row.employee_id, row]))
    for (const card of (cards ?? []) as Array<EarlierVacation & { id: string }>) {
      const months = paidMonths.get(card.id)
      if (months && earnedOnPayslips(card, openingOf.get(card.id), months, asOfDate)) ids.add(card.id)
    }
  }
  return ids
}
