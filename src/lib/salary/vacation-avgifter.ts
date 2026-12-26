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
import { multiplyOre } from '@/lib/money'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { ID_READ_CHUNK } from '@/lib/supabase/read-in-slices'
import { chunk } from '@/lib/utils'
import { adjustedToNoAvgiftUnderlag, type AvgiftUnderlagColumns } from './declared-avgifter'
import { sportsCompensationEmployeeIds } from './sports-compensation-year'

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

/**
 * The employees whose semesterlöneskuld carries no avgifter on the date: paid
 * idrottsersättning today, or every payslip with pay by the date has its
 * avgiftsunderlag adjusted to 0 kr.
 *
 * Every one, never the latest alone: the adjustment is made payslip by payslip
 * and does not say why. It is also made for pay under 1 000 kr in the year
 * (SAL 2 kap. 14 §), which says nothing about the vacation pay an employee
 * with ordinary pay before it is owed. One payslip with avgifter keeps the
 * avgifter on the whole liability. A payslip without pay (a month of unpaid
 * leave) says nothing either way.
 *
 * A payslip counts when its run is booked and paid by the date, or is the run
 * being booked (`inFlightRunId`).
 */
export async function vacationWithoutAvgifterIds(
  supabase: SupabaseClient,
  companyId: string,
  asOfDate: string,
  inFlightRunId?: string,
): Promise<Set<string>> {
  const ids = await sportsCompensationEmployeeIds(supabase, companyId)

  const counts = ({ avgifter_basis: basis, salary_run: run }: LiabilityPayslip) =>
    Number(basis) > 0 && (run.id === inFlightRunId || (run.status === 'booked' && run.payment_date <= asOfDate))

  const adjusted = await fetchAllRows<LiabilityPayslip>(({ from, to }) =>
    supabase
      .from('salary_run_employees')
      .select(
        'employee_id, avgifter_basis, avgifter_category, avgifter_basis_override, salary_run:salary_runs!inner(id, payment_date, status)',
      )
      .eq('company_id', companyId)
      .eq('avgifter_basis_override', 0)
      .order('id', { ascending: true })
      .range(from, to) as unknown as PromiseLike<{ data: LiabilityPayslip[] | null; error: { message: string } | null }>,
  )
  const employeeIds = [...new Set(adjusted.filter(counts).map((row) => row.employee_id))]

  for (const slice of chunk(employeeIds, ID_READ_CHUNK)) {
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
    const withAvgifter = new Set(
      payslips.filter((row) => counts(row) && !adjustedToNoAvgiftUnderlag(row)).map((row) => row.employee_id),
    )
    for (const id of slice) if (!withAvgifter.has(id)) ids.add(id)
  }
  return ids
}
