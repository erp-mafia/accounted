/**
 * The month's draft salary run, created by itself before payday (payroll
 * plan, phase 1): a company that turns it on (company_settings.
 * salary_auto_run_days_before) gets the draft run for its next payday's month
 * that many days before salary_pay_day, when it has none. The daily job
 * (app/api/salary/auto-runs/cron) calls createDueAutoRuns.
 *
 * Only a draft, seeded like the Löner page's start button: nothing is
 * calculated, approved, paid or booked by itself. It is created as the person
 * who turned the setting on or last changed it (salary_auto_run_by); a company
 * whose person no longer writes in it, whose payroll package is off, which is
 * archived or which has no active employee gets nothing, and a run that exists
 * (started by hand, or yesterday) is left as it is.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import type { Logger } from '@/lib/logger'
import { addDaysIso } from '@/lib/dates/iso'
import { packageStartRefusal } from '@/lib/modules/package-gate'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { createSalaryRunWithEmployees, SalaryRunExistsError } from './create-run'
import { SalaryDeviationPeriodError } from './deviation-period'
import { defaultRunPaymentDate, type RunPeriod } from './next-run-period'

/** The roles that write in a company (company_members.role). */
const WRITER_ROLES: ReadonlySet<string> = new Set(['owner', 'admin', 'member'])

/**
 * The run due today for a payday on `payDay` with the run created `daysBefore`
 * days ahead, or null. The payday is this month's, or next month's once this
 * month's has passed; the run is due from `daysBefore` days before it up to
 * the payday itself, so a day the job did not run is made up the next day.
 */
export function dueAutoRun(
  today: string,
  payDay: number,
  daysBefore: number,
): { period: RunPeriod; paymentDate: string } | null {
  const [year, month] = today.split('-').map(Number)
  let period: RunPeriod = { period_year: year, period_month: month }
  let paymentDate = defaultRunPaymentDate(period, payDay)
  if (paymentDate < today) {
    period = month === 12 ? { period_year: year + 1, period_month: 1 } : { period_year: year, period_month: month + 1 }
    paymentDate = defaultRunPaymentDate(period, payDay)
  }
  return today >= addDaysIso(paymentDate, -daysBefore) ? { period, paymentDate } : null
}

export type AutoRunOutcome =
  | 'created'
  | 'not_due'
  | 'exists'
  | 'no_person'
  | 'person_cannot_write'
  | 'package_off'
  | 'no_employees'
  | 'archived'
  | 'refused'

interface AutoRunSetting {
  company_id: string
  salary_pay_day: number | null
  salary_auto_run_days_before: number
  salary_auto_run_by: string | null
}

/** What one company's turn did, and the run it created. */
export async function autoRunForCompany(
  supabase: SupabaseClient,
  setting: AutoRunSetting,
  today: string,
): Promise<{ outcome: AutoRunOutcome; salaryRunId?: string }> {
  const due = dueAutoRun(today, setting.salary_pay_day ?? 25, setting.salary_auto_run_days_before)
  if (!due) return { outcome: 'not_due' }
  const companyId = setting.company_id

  const { data: existing, error: existingError } = await supabase
    .from('salary_runs')
    .select('id')
    .eq('company_id', companyId)
    .eq('period_year', due.period.period_year)
    .eq('period_month', due.period.period_month)
    .neq('status', 'corrected')
    .limit(1)
  if (existingError) throw existingError
  if ((existing ?? []).length > 0) return { outcome: 'exists' }

  if (!setting.salary_auto_run_by) return { outcome: 'no_person' }
  const [company, member, employees] = await Promise.all([
    supabase.from('companies').select('archived_at').eq('id', companyId).maybeSingle(),
    supabase.from('company_members').select('role').eq('company_id', companyId).eq('user_id', setting.salary_auto_run_by).maybeSingle(),
    supabase.from('employees').select('id', { count: 'exact', head: true }).eq('company_id', companyId).eq('is_active', true),
  ])
  if (company.error) throw company.error
  if (member.error) throw member.error
  if (employees.error) throw employees.error
  if ((company.data as { archived_at: string | null } | null)?.archived_at) return { outcome: 'archived' }
  const role = (member.data as { role: string } | null)?.role
  if (!role || !WRITER_ROLES.has(role)) return { outcome: 'person_cannot_write' }
  if ((employees.count ?? 0) === 0) return { outcome: 'no_employees' }
  if (await packageStartRefusal(supabase, companyId, 'payroll')) return { outcome: 'package_off' }

  try {
    const run = await createSalaryRunWithEmployees(supabase, companyId, setting.salary_auto_run_by, {
      periodYear: due.period.period_year,
      periodMonth: due.period.period_month,
      paymentDate: due.paymentDate,
    })
    return { outcome: 'created', salaryRunId: String(run.run.id) }
  } catch (err) {
    // Started by hand between the read and the write: nothing to do.
    if (err instanceof SalaryRunExistsError) return { outcome: 'exists' }
    // The month's avvikelseperiod meets another run's: the person starts it.
    if (err instanceof SalaryDeviationPeriodError) return { outcome: 'refused' }
    throw err
  }
}

/** Every company that turned the automatic run on: the rows the daily job walks. */
export async function readAutoRunSettings(supabase: SupabaseClient): Promise<AutoRunSetting[]> {
  return fetchAllRows<AutoRunSetting>(({ from, to }) =>
    supabase
      .from('company_settings')
      .select('company_id, salary_pay_day, salary_auto_run_days_before, salary_auto_run_by')
      .not('salary_auto_run_days_before', 'is', null)
      .order('company_id')
      .range(from, to),
  )
}

/** One company's turn in the daily job, logged without the person's id. */
export function logAutoRun(log: Logger, companyId: string, result: { outcome: AutoRunOutcome; salaryRunId?: string }): void {
  if (result.outcome === 'created') log.info('automatic salary run created', { companyId, salaryRunId: result.salaryRunId })
  else if (result.outcome !== 'not_due' && result.outcome !== 'exists') log.warn('automatic salary run not created', { companyId, outcome: result.outcome })
}
