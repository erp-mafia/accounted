/**
 * The arbetsgivaravgifter on semesterlön for pay that carries none.
 *
 * The lagstadgade arbetsgivaravgifter are part of the semesterlöneskuld (K2
 * punkt 17.10), and none are owed on the vacation pay of somebody whose pay
 * is no underlag for them. Three answers say so: the employee's
 * idrottsersättning tick (sports-compensation.ts), an A1 certificate from
 * another country (foreign-social-insurance.ts), and the review step's
 * avgiftsunderlag of 0 kr on the payslip (adjustedToNoAvgiftUnderlag).
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { addDaysIso } from '@/lib/dates/iso'
import { multiplyOre } from '@/lib/money'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { ID_READ_CHUNK } from '@/lib/supabase/read-in-slices'
import { chunk } from '@/lib/utils'
import { adjustedToNoAvgiftUnderlag, type AvgiftUnderlagColumns } from './declared-avgifter'
import { payslipPaidDays, type RunDeviationSource } from './deviation-period'
import { FOREIGN_SOCIAL_INSURANCE_CATEGORY, certificateCoverage, certificateValidOn } from './foreign-social-insurance'
import { foreignSocialInsuranceRows } from './foreign-social-insurance-read'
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
  salary_type: string
  salary_run: RunDeviationSource & { id: string; payment_date: string; status: string }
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

/** Whether the payslip was paid without avgifter: adjusted to an avgiftsunderlag of 0 kr, or covered by an A1 certificate. */
export function paidWithoutAvgifter(row: AvgiftUnderlagColumns): boolean {
  return adjustedToNoAvgiftUnderlag(row) || row.avgifter_category === FOREIGN_SOCIAL_INSURANCE_CATEGORY
}

/** The first day from `from` on that no payslip pays for. */
function firstUnpaidDay(payslips: LiabilityPayslip[], from: string): string {
  let day = from
  for (const { start, end } of payslips.map((row) => payslipPaidDays(row.salary_type, row.salary_run)).sort((a, b) => a.start.localeCompare(b.start))) {
    if (start <= day && day <= end) day = addDaysIso(end, 1)
  }
  return day
}

/**
 * Whether the payslips without avgifter account for all the vacation owed: neither
 * vacation nor pay was brought in on the opening balance or the employee card,
 * the employment did not begin before a cutover, and they pay for every day
 * from its first to the end of the last month that has ended on the date. The
 * date's own month is asked for once it has ended: its pay may come later. A 0
 * on the opening balance is not an answer: a field left empty is stored as 0
 * too.
 */
function earnedOnPayslips(
  card: EarlierVacation,
  opening: OpeningVacation | undefined,
  payslips: LiabilityPayslip[],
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
  const unpaid = firstUnpaidDay(payslips, card.employment_start)
  return unpaid > card.employment_start && unpaid >= `${addDaysIso(asOfDate, 1).slice(0, 7)}-01`
}

/**
 * The employees whose semesterlöneskuld carries no avgifter on the date: paid
 * idrottsersättning today, covered by an A1 certificate for the whole
 * employment up to the date with no payslip that carries them, or paid for
 * every month since the employment began on payslips without avgifter
 * (paidWithoutAvgifter). A payslip a certificate covered counts while the one
 * on the card is valid: vacation taken after it is pay for days with avgifter.
 *
 * Everything else keeps them on the whole liability, since the adjustment
 * says nothing about vacation it did not earn: it is made payslip by payslip,
 * does not say why, and is also made for pay under 1 000 kr in the year (SAL
 * 2 kap. 14 §). So they stay with one payslip that carries avgifter, a month
 * without pay included, with days no payslip pays for yet, and with vacation
 * earned outside the payslips (earnedOnPayslips).
 *
 * A payslip without avgifter counts when its run is booked and paid by the
 * date, or is the run being booked (`inFlightRunId`). One with avgifter counts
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
  const certificates = [...(await foreignSocialInsuranceRows(supabase, companyId)).values()]
  const validOnDate = new Set(certificates.filter((employee) => certificateValidOn(employee, asOfDate)).map((employee) => employee.id))
  const certified = certificates
    .filter((employee) => certificateCoverage(employee, { start: employee.employment_start, end: asOfDate }) === 'whole')
    .map((employee) => employee.id)

  const adjusted = await fetchAllRows<{ employee_id: string }>(({ from, to }) =>
    supabase
      .from('salary_run_employees')
      .select('employee_id, avgifter_category, avgifter_basis_override')
      .eq('company_id', companyId)
      // Written out, not built from FOREIGN_SOCIAL_INSURANCE_CATEGORY: the schema test reads the columns of a literal only.
      .or('avgifter_basis_override.eq.0,avgifter_category.eq.foreign_social_insurance')
      .order('id', { ascending: true })
      .range(from, to),
  )
  const candidates = [...new Set([...certified, ...adjusted.map((row) => row.employee_id)])]

  const keeps = ({ salary_run: run, ...row }: LiabilityPayslip) =>
    !paidWithoutAvgifter(row) &&
    run.status !== 'corrected' &&
    (run.payment_date <= asOfDate || (YTD_COUNTED_STATUSES as readonly string[]).includes(run.status))
  const counts = ({ salary_run: run, ...row }: LiabilityPayslip) =>
    paidWithoutAvgifter(row) &&
    (row.avgifter_category !== FOREIGN_SOCIAL_INSURANCE_CATEGORY || validOnDate.has(row.employee_id)) &&
    (run.id === inFlightRunId || (run.status === 'booked' && run.payment_date <= asOfDate))

  // Decided from this read alone: every payslip of those with a certificate or one without avgifter.
  for (const slice of chunk(candidates, ID_READ_CHUNK)) {
    const payslips = await fetchAllRows<LiabilityPayslip>(({ from, to }) =>
      supabase
        .from('salary_run_employees')
        .select(
          'employee_id, salary_type, avgifter_basis, avgifter_category, avgifter_basis_override, salary_run:salary_runs!inner(id, payment_date, status, period_year, period_month, deviation_period_start, deviation_period_end)',
        )
        .eq('company_id', companyId)
        .in('employee_id', slice)
        .order('id', { ascending: true })
        .range(from, to) as unknown as PromiseLike<{ data: LiabilityPayslip[] | null; error: { message: string } | null }>,
    )
    const kept = new Set(payslips.filter(keeps).map((row) => row.employee_id))
    // Not a payslip without pay, or one that is not calculated yet.
    const charged = new Set(payslips.filter((row) => keeps(row) && Number(row.avgifter_basis) > 0).map((row) => row.employee_id))
    for (const id of slice) if (certified.includes(id) && !charged.has(id)) ids.add(id)
    const adjustedOf = new Map<string, LiabilityPayslip[]>()
    for (const payslip of payslips.filter(counts)) {
      const id = payslip.employee_id
      if (!kept.has(id)) adjustedOf.set(id, [...(adjustedOf.get(id) ?? []), payslip])
    }
    if (adjustedOf.size === 0) continue

    const { data: openings, error: openingError } = await supabase
      .from('employee_opening_balances')
      // Every column: advance_only may not exist yet (lib/salary/opening-row.ts).
      .select('*')
      .eq('company_id', companyId)
      .in('employee_id', [...adjustedOf.keys()])
    if (openingError) throw openingError
    const { data: cards, error: cardError } = await supabase
      .from('employees')
      .select('id, employment_start, vacation_days_saved')
      .eq('company_id', companyId)
      .in('id', [...adjustedOf.keys()])
    if (cardError) throw cardError
    const openingOf = new Map(((openings ?? []) as OpeningVacation[]).map((row) => [row.employee_id, row]))
    for (const card of (cards ?? []) as Array<EarlierVacation & { id: string }>) {
      const paid = adjustedOf.get(card.id)
      if (paid && earnedOnPayslips(card, openingOf.get(card.id), paid, asOfDate)) ids.add(card.id)
    }
  }
  return ids
}
