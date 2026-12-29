import type { SupabaseClient } from '@supabase/supabase-js'
import { roundOre } from '@/lib/money'
import type { EmployeeLoginResult, ResolvedEmployment } from '@/lib/salary/employee-logins'
import { effectiveNetPayout } from '@/lib/salary/payment/effective-net'
import { PAYSLIP_GIVEN_OUT_STATUSES } from './delivery-status'
import { PAYSLIP_ISSUABLE_STATUSES } from './section-snapshot'

/** One payslip as the employee's own page lists it. */
export interface OwnPayslip {
  salary_run_id: string
  period_year: number
  period_month: number
  payment_date: string
  /** What was paid out: the Nettolön the payslip prints. */
  net_salary: number
}

/**
 * The payslips an employee sees in their own login, newest payment first.
 *
 * Only what the employer has sent them, by email or to a digital mailbox:
 * approving a run shows the employee nothing before its payslips are sent.
 * And only while the run stands as approved, paid or booked: one pulled back
 * for a new calculation is gone until it is approved again, and one replaced
 * by a correction until the correction's payslip is sent.
 *
 * A run approved again shows its new figures here without being sent again,
 * as the link the employee already holds does. Employers often approve again
 * without a new send: asking for one would lose those payslips here.
 *
 * `employment` is the signed-in person's own link (employmentOfSignedInUser).
 * The service client has no RLS, so both reads name its company and employee.
 */
export async function listOwnPayslips(
  service: SupabaseClient,
  employment: Pick<ResolvedEmployment, 'companyId' | 'employeeId'>,
): Promise<EmployeeLoginResult<OwnPayslip[]>> {
  const [deliveries, payslips] = await Promise.all([
    service
      .from('salary_payslip_deliveries')
      .select('salary_run_id')
      .eq('company_id', employment.companyId)
      .eq('employee_id', employment.employeeId)
      .in('status', [...PAYSLIP_GIVEN_OUT_STATUSES]),
    service
      .from('salary_run_employees')
      .select(
        'tax_withheld, tax_withheld_override, net_salary, salary_run:salary_runs!inner(id, period_year, period_month, payment_date, status)',
      )
      .eq('company_id', employment.companyId)
      .eq('employee_id', employment.employeeId)
      .in('salary_run.status', [...PAYSLIP_ISSUABLE_STATUSES]),
  ])
  if (deliveries.error || payslips.error) return { ok: false, code: 'INTERNAL_ERROR' }

  const sent = new Set((deliveries.data as Array<{ salary_run_id: string }>).map((d) => d.salary_run_id))
  const rows = payslips.data as unknown as Array<{
    tax_withheld: number
    tax_withheld_override: number | null
    net_salary: number
    salary_run: { id: string; period_year: number; period_month: number; payment_date: string }
  }>
  return {
    ok: true,
    data: rows
      .filter((row) => sent.has(row.salary_run.id))
      .map((row) => ({
        salary_run_id: row.salary_run.id,
        period_year: row.salary_run.period_year,
        period_month: row.salary_run.period_month,
        payment_date: row.salary_run.payment_date,
        net_salary: roundOre(effectiveNetPayout(row)),
      }))
      .sort((a, b) => b.payment_date.localeCompare(a.payment_date)),
  }
}
