/**
 * Shared salary-run roster commands: attach/remove an employee on a DRAFT run.
 *
 * Single source of truth consumed by the internal dashboard routes
 * (app/api/salary/runs/[id]/employees/**) and the v1 REST routes. Attaching
 * copies the employee's pay config onto salary_run_employees and seeds the
 * base salary line item. In a draft the calculation prices the employee's
 * live pay type, rate, degree and tax table; the row's monthly salary is the
 * one per-run figure (a salary typed in the run), and on an ordinary draft it
 * follows a corrected employee salary until one is typed
 * (followEmployeeSalaryInDraftRuns). A correction keeps the salary its month
 * was paid. An approved or booked run keeps what it was calculated with.
 *
 * Result-object convention mirrors lib/salary/run-calculation.ts.
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import { createLogger } from '@/lib/logger'
import { multiplyOre, roundOre } from '@/lib/money'
import { isMissingColumnError } from '@/lib/pending-operations/agent-reason'
import { degreeAdjustedMonthlySalary } from '@/lib/salary/work-schedule'
import { runDeviationWindow } from '@/lib/salary/deviation-period'
import { HOURS_WORKED_MAX, SALARY_OVERRIDE_MAX } from '@/lib/api/schemas'
import {
  refreshRunEmployeeSalaryType,
  rowsTheSwapTakesOver,
  rowTheSwapTakesOverMessage,
  runMonthlySalaryFor,
  type SwappedPayslipRow,
} from '@/lib/salary/base-salary-line'
import { calculationClearedColumn, invalidateRunCalculation, invalidateRunCalculationAgain } from '@/lib/salary/invalidate-calculation'
import { baseSalaryLineType, payslipLineFlags, pricedPayType, pricedRateAndDegree } from '@/lib/salary/line-item-roles'
import { onlyOpenRuns, runNoLongerOpen, whileRunOpen } from '@/lib/salary/open-run'
import { lateDayReaderRunIds, lateDaysCarriedTo } from '@/lib/salary/late-days'
import { isSalaryExtraRunsEnabled } from '@/lib/env/salary-extra-runs-switch'
import { findRosterClashes, readSiblingRuns, rosterClashDetails } from '@/lib/salary/extra-runs'
import { isExternalPayLinesRun } from '@/lib/salary/external-pay-lines'
import { withoutCalendarSum } from '@/lib/salary/entered-hours-warnings'

const log = createLogger('salary/run-employees')

export type RunEmployeeResult<T> =
  | { ok: true; data: T }
  | { ok: false; code: string; details?: Record<string, unknown> }

export interface SalaryRunEmployeeRow {
  id: string
  salary_run_id: string
  employee_id: string
  company_id: string
  employment_degree: number
  monthly_salary: number
  salary_type: string
  hours_worked: number | null
  tax_table_number: number | null
  tax_column: number | null
  created_at: string
  updated_at: string
}

interface DraftRunGate {
  id: string
  status: string
  period_year: number
  period_month: number
  payment_date?: string
  deviation_period_start?: string | null
  deviation_period_end?: string | null
  corrects_run_id?: string | null
  external_pay_lines?: boolean
}

async function assertRunDraftForRoster(
  supabase: SupabaseClient,
  companyId: string,
  salaryRunId: string,
): Promise<RunEmployeeResult<DraftRunGate>> {
  const { data: run, error } = await supabase
    .from('salary_runs')
    // Every column, so the gate needs no column that may not exist yet
    // (external_pay_lines is absent until migration 20261210220000 is applied).
    .select('*')
    .eq('id', salaryRunId)
    .eq('company_id', companyId)
    .maybeSingle()

  if (error) {
    return { ok: false, code: 'INTERNAL_ERROR', details: { message: error.message } }
  }
  if (!run) {
    return { ok: false, code: 'SALARY_RUN_NOT_FOUND' }
  }
  if ((run as { status: string }).status !== 'draft') {
    return {
      ok: false,
      code: 'SALARY_RUN_EMPLOYEES_NOT_DRAFT',
      details: { current_status: (run as { status: string }).status },
    }
  }
  return { ok: true, data: run as DraftRunGate }
}

export async function addEmployeeToRun(
  supabase: SupabaseClient,
  args: {
    companyId: string
    salaryRunId: string
    employeeId: string
    hoursWorked?: number | null
    /** Validate + resolve only; return the would-be snapshot without writing. */
    dryRun?: boolean
  },
): Promise<RunEmployeeResult<SalaryRunEmployeeRow | (Omit<SalaryRunEmployeeRow, 'id' | 'created_at' | 'updated_at'> & { id: null })>> {
  const gate = await assertRunDraftForRoster(supabase, args.companyId, args.salaryRunId)
  if (!gate.ok) return gate

  const { data: employee, error: empError } = await supabase
    .from('employees')
    .select(
      'id, employment_degree, monthly_salary, hourly_rate, salary_type, employment_type, tax_table_number, tax_column',
    )
    .eq('id', args.employeeId)
    .eq('company_id', args.companyId)
    .eq('is_active', true)
    .maybeSingle()

  if (empError) {
    return { ok: false, code: 'INTERNAL_ERROR', details: { message: empError.message } }
  }
  if (!employee) {
    return { ok: false, code: 'EMPLOYEE_NOT_FOUND' }
  }

  const { data: existing, error: dupError } = await supabase
    .from('salary_run_employees')
    .select('id')
    .eq('salary_run_id', args.salaryRunId)
    .eq('employee_id', args.employeeId)
    .maybeSingle()

  if (dupError) {
    return { ok: false, code: 'INTERNAL_ERROR', details: { message: dupError.message } }
  }
  if (existing) {
    return {
      ok: false,
      code: 'SALARY_RUN_EMPLOYEE_DUPLICATE',
      details: { salary_run_employee_id: (existing as { id: string }).id },
    }
  }

  // Several runs in one month (extra-runs.ts): a person is on one run per
  // payout month and period, so an employee another such run has is refused.
  if (isSalaryExtraRunsEnabled(args.companyId) && gate.data.payment_date) {
    const siblings = await readSiblingRuns(supabase, args.companyId, {
      id: gate.data.id,
      period_year: gate.data.period_year,
      period_month: gate.data.period_month,
      payment_date: gate.data.payment_date,
      corrects_run_id: gate.data.corrects_run_id ?? null,
    })
    if (!siblings.ok) return { ok: false, code: 'INTERNAL_ERROR', details: { message: 'sibling run read failed' } }
    const clashes = await findRosterClashes(supabase, args.companyId, siblings.runs, [args.employeeId])
    if (!clashes.ok) return { ok: false, code: 'INTERNAL_ERROR', details: { message: 'sibling roster read failed' } }
    if (clashes.clashes.length > 0) {
      return { ok: false, code: 'SALARY_RUN_EMPLOYEE_IN_OTHER_RUN', details: rosterClashDetails(clashes.clashes) }
    }
  }

  const emp = employee as {
    id: string
    employment_degree: number
    monthly_salary: number | null
    hourly_rate: number | null
    salary_type: string
    employment_type: string
    tax_table_number: number | null
    tax_column: number | null
  }

  const snapshot = {
    salary_run_id: args.salaryRunId,
    employee_id: emp.id,
    company_id: args.companyId,
    employment_degree: emp.employment_degree,
    monthly_salary: runMonthlySalaryFor(emp),
    salary_type: emp.salary_type,
    hours_worked: args.hoursWorked ?? null,
    tax_table_number: emp.tax_table_number,
    tax_column: emp.tax_column,
  }

  if (args.dryRun) {
    return { ok: true, data: { ...snapshot, id: null } }
  }

  const { data: sre, error: sreError } = await whileRunOpen(supabase.from('salary_run_employees').insert(snapshot))
    .select()
    .single()

  if (sreError) {
    // Race with a concurrent attach: the pre-flight passed but the insert
    // tripped the unique constraint.
    if ((sreError as { code?: string }).code === '23505') {
      return { ok: false, code: 'SALARY_RUN_EMPLOYEE_DUPLICATE' }
    }
    const status = runNoLongerOpen(sreError)
    if (status) return { ok: false, code: 'SALARY_RUN_EMPLOYEES_NOT_DRAFT', details: { current_status: status } }
    return { ok: false, code: 'INTERNAL_ERROR', details: { message: sreError.message } }
  }

  // A run whose pay lines are given (external-pay-lines.ts) gets no seeded
  // line: the caller's rows are the whole payslip, and a seeded Grundlön would
  // be paid on top of the one it sends.
  if (isExternalPayLinesRun(gate.data)) {
    return { ok: true, data: sre as unknown as SalaryRunEmployeeRow }
  }

  // Seed the base salary line so the run displays a sensible gross before
  // the first :calculate.
  const baseSalaryType = baseSalaryLineType(emp.salary_type)
  const baseAmount =
    emp.salary_type === 'monthly'
      ? degreeAdjustedMonthlySalary(emp.monthly_salary, emp.employment_degree)
      : multiplyOre(emp.hourly_rate || 0, args.hoursWorked || 0)

  const { error: lineError } = await whileRunOpen(supabase.from('salary_line_items').insert({
    salary_run_employee_id: (sre as { id: string }).id,
    company_id: args.companyId,
    item_type: baseSalaryType,
    description: emp.salary_type === 'monthly' ? 'Grundlön' : 'Timlön',
    quantity: emp.salary_type === 'hourly' ? args.hoursWorked ?? null : null,
    unit_price: emp.salary_type === 'hourly' ? emp.hourly_rate : null,
    amount: baseAmount,
    ...payslipLineFlags(baseSalaryType),
    account_number: null,
    sort_order: 0,
  }))

  if (lineError) {
    // No payslip without its Grundlön or Timlön row: a change of pay type
    // reads that row to tell a row typed as pay on top from the display it
    // writes (base-salary-line.ts rowsTheSwapTakesOver), and a retry of the
    // add would answer SALARY_RUN_EMPLOYEE_DUPLICATE. The row goes again, as
    // a run whose roster failed to seed does (create-run.ts), but only as
    // this add wrote it: a command that wrote to the payslip meanwhile (a
    // line, this month's salary) cleared its calculation and so moved
    // updated_at, and what it wrote is kept.
    const inserted = sre as { id: string; updated_at: string }
    await whileRunOpen(
      supabase
        .from('salary_run_employees')
        .delete()
        .eq('id', inserted.id)
        .eq('company_id', args.companyId)
        .eq('updated_at', inserted.updated_at),
    )
    return { ok: false, code: 'INTERNAL_ERROR', details: { message: lineError.message } }
  }

  return { ok: true, data: sre as unknown as SalaryRunEmployeeRow }
}

export interface SetRunSalaryData {
  salary_run_employee_id: string
  employee_id: string
  salary_type: string
  employment_degree: number
  previous_monthly_salary: number
  monthly_salary: number
  /** Hourly employees: the per-run hours before and after this change. */
  previous_hours_worked: number | null
  hours_worked: number | null
  /** Hourly employees: the rate the Timlön display line is priced at. */
  hourly_rate: number | null
}

/**
 * Set THIS RUN's base salary for one employee (salary_run_employees.monthly_salary),
 * leaving the employee master record untouched. Draft runs only. 0 is valid
 * (an intentional nollkörning). The calculation engine reads this per-run value,
 * so the displayed 'Grundlön' line refresh here is display-only; a recalculation
 * derives gross from the column, never from the line.
 */
export async function setRunEmployeeSalary(
  supabase: SupabaseClient,
  args: {
    companyId: string
    salaryRunId: string
    employeeId: string
    /** Monthly-paid employees: this run's gross base salary. */
    monthlySalary?: number
    /** Hourly-paid employees: this run's hours (only when the period has no
     * calendar days, which the calculation would otherwise derive from). */
    hoursWorked?: number
    /** Validate + resolve only; return the would-be change without writing. */
    dryRun?: boolean
  },
): Promise<RunEmployeeResult<SetRunSalaryData>> {
  const hasMonthly = args.monthlySalary !== undefined
  const hasHours = args.hoursWorked !== undefined
  if (hasMonthly === hasHours) {
    return {
      ok: false,
      code: 'VALIDATION_ERROR',
      details: { message: 'Pass exactly one of monthly_salary or hours_worked' },
    }
  }
  // Single enforcement point for the bounds: the cookie route's Zod schema,
  // the v1 body schema and the MCP tool all funnel through here. The salary
  // cap also keeps roundOre far away from Infinity (1e307 * 100 overflows).
  if (
    hasMonthly &&
    (!Number.isFinite(args.monthlySalary) ||
      (args.monthlySalary as number) < 0 ||
      (args.monthlySalary as number) > SALARY_OVERRIDE_MAX)
  ) {
    return {
      ok: false,
      code: 'VALIDATION_ERROR',
      details: { field: 'monthly_salary', max: SALARY_OVERRIDE_MAX },
    }
  }
  if (
    hasHours &&
    (!Number.isFinite(args.hoursWorked) ||
      (args.hoursWorked as number) < 0 ||
      (args.hoursWorked as number) > HOURS_WORKED_MAX)
  ) {
    return {
      ok: false,
      code: 'VALIDATION_ERROR',
      details: { field: 'hours_worked', max: HOURS_WORKED_MAX },
    }
  }
  const gate = await assertRunDraftForRoster(supabase, args.companyId, args.salaryRunId)
  if (!gate.ok) return gate
  // A run whose pay lines are given (external-pay-lines.ts) is paid from its
  // Grundlön or Timlön rows, never from this figure, and the line rewrite
  // below would overwrite the rows the other system sent.
  if (isExternalPayLinesRun(gate.data)) {
    return { ok: false, code: 'SALARY_RUN_PAY_LINES_GIVEN' }
  }

  const { data: sre, error: sreError } = await supabase
    .from('salary_run_employees')
    // Every column, so the read needs none that may not exist yet: the code
    // can reach production before migration 20261214221000 adds
    // priced_hourly_rate and priced_employment_degree.
    .select('*, employee:employees(salary_type, employment_type, employment_degree)')
    .eq('salary_run_id', args.salaryRunId)
    .eq('employee_id', args.employeeId)
    .eq('company_id', args.companyId)
    .maybeSingle()

  if (sreError) {
    return {
      ok: false,
      code: 'INTERNAL_ERROR',
      details: { message: sreError.message, code: sreError.code },
    }
  }
  if (!sre) {
    return { ok: false, code: 'SALARY_RUN_EMPLOYEE_NOT_FOUND' }
  }

  const row = sre as {
    id: string
    employee_id: string
    salary_type: string
    employment_degree: number
    monthly_salary: number
    hours_worked: number | null
    priced_hourly_rate?: number | null
    priced_employment_degree?: number | null
    employee?: { salary_type?: string | null; employment_type?: string | null; employment_degree?: number | null } | null
  }
  // The rate and degree the calculation prices the row on, as the display
  // lines below show them: on a correction the paid payslip's saved ones.
  const pricedWith = (employeeHourlyRate: number | null) =>
    pricedRateAndDegree(gate.data, row, {
      hourly_rate: employeeHourlyRate,
      employment_degree: Number(row.employee?.employment_degree ?? row.employment_degree),
    })

  // The run is a draft (gated above), and the calculation prices the
  // employee's LIVE pay type: the row's salary_type is only the snapshot
  // taken when the employee joined the run. Check against the live type, so
  // an employee moved from hourly to monthly pay since then is not refused
  // the field that matches how they are paid now (agent feedback seq 869949).
  // A correction keeps the pay type its month was paid on (pricedPayType).
  const salaryType = pricedPayType(gate.data, row.salary_type, row.employee?.salary_type) ?? row.salary_type
  const snapshotStale = salaryType !== row.salary_type

  // The field must match how the employee is paid: a monthly figure on an
  // hourly row would be ignored by the engine (hourly gross = rate x hours)
  // and hours on a monthly row would never price anything.
  if ((hasMonthly && salaryType !== 'monthly') || (hasHours && salaryType !== 'hourly')) {
    return {
      ok: false,
      code: 'SALARY_RUN_SALARY_FIELD_MISMATCH',
      details: { salary_type: salaryType },
    }
  }

  // The swap below would take over a Grundlön or Timlön row typed as pay on
  // top under the old pay type, and the line write after it would price it
  // as the base: refused by name, as the calculation refuses it.
  if (snapshotStale) {
    const { data: lines, error: linesError } = await supabase
      .from('salary_line_items')
      .select('id, item_type, description, calculation_source, source_benefit_id, source_recurring_line_id, source_pay_input_id')
      .eq('salary_run_employee_id', row.id)
      .eq('company_id', args.companyId)
      .in('item_type', ['monthly_salary', 'hourly_salary'])
    if (linesError) {
      return { ok: false, code: 'INTERNAL_ERROR', details: { message: linesError.message, code: linesError.code } }
    }
    const takenOver = rowsTheSwapTakesOver((lines ?? []) as Array<SwappedPayslipRow & { id: string }>, row.salary_type, salaryType)
    if (takenOver.length > 0) {
      const messages = takenOver.map(rowTheSwapTakesOverMessage)
      return {
        ok: false,
        code: 'VALIDATION_ERROR',
        details: {
          reason: 'pay_type_swap_takes_over_line',
          message: messages.map((message) => message.sv).join(' '),
          message_en: messages.map((message) => message.en).join(' '),
          salary_line_item_ids: takenOver.map((li) => li.id),
        },
      }
    }
  }

  const monthly = hasMonthly ? roundOre(args.monthlySalary as number) : row.monthly_salary
  const hours = hasHours ? roundOre(args.hoursWorked as number) : row.hours_worked
  let hourlyRate: number | null = null

  if (hasHours) {
    // Calendar days win at calculation time (run-calculation derives
    // hours_worked from salary_worked_days in the run's avvikelseperiod), so
    // a per-run override would be silently discarded. Refuse on any calendar
    // row, even a zero-hour one: once the period is kept in the calendar the
    // calendar is the source of truth, and the next row entered there would
    // replace this override without warning.
    const window = runDeviationWindow(gate.data)
    const { data: workedDays, error: workedError } = await supabase
      .from('salary_worked_days')
      .select('hours')
      .eq('company_id', args.companyId)
      .eq('employee_id', args.employeeId)
      .gte('work_date', window.start)
      .lte('work_date', window.end)
    if (workedError) {
      return { ok: false, code: 'INTERNAL_ERROR', details: { message: workedError.message } }
    }
    const calendarRows = (workedDays ?? []) as Array<{ hours: number | string }>
    if (calendarRows.length > 0) {
      const calendarHours = calendarRows.reduce((sum, d) => roundOre(sum + Number(d.hours)), 0)
      return {
        ok: false,
        code: 'SALARY_RUN_HOURS_FROM_CALENDAR',
        details: { calendar_hours: calendarHours, period_start: window.start, period_end: window.end },
      }
    }

    const { data: employee, error: empError } = await supabase
      .from('employees')
      .select('hourly_rate')
      .eq('id', args.employeeId)
      .eq('company_id', args.companyId)
      .maybeSingle()
    if (empError) {
      return { ok: false, code: 'INTERNAL_ERROR', details: { message: empError.message } }
    }
    hourlyRate = pricedWith((employee as { hourly_rate: number | null } | null)?.hourly_rate ?? null).hourlyRate
    // Without a rate the calculation refuses the row anyway; accepting the
    // hours here would write a zero Timlön line and report success.
    if (hourlyRate === null || !Number.isFinite(Number(hourlyRate))) {
      return { ok: false, code: 'SALARY_RUN_HOURLY_RATE_MISSING', details: { employee_id: args.employeeId } }
    }
  }

  const data: SetRunSalaryData = {
    salary_run_employee_id: row.id,
    employee_id: row.employee_id,
    salary_type: salaryType,
    employment_degree: pricedWith(null).employmentDegree,
    previous_monthly_salary: row.monthly_salary,
    monthly_salary: monthly,
    previous_hours_worked: row.hours_worked,
    hours_worked: hours,
    hourly_rate: hourlyRate,
  }

  if (args.dryRun) {
    return { ok: true, data }
  }

  // This month's salary or hours is an input: approve and book refuse the row
  // until a calculation has run against it.
  const invalidated = await invalidateRunCalculation(supabase, args.companyId, { salaryRunEmployeeId: row.id })
  if (invalidated) return invalidated

  // Refresh the stale snapshot and swap the Grundlön/Timlön display line
  // before the write below prices it.
  if (snapshotStale) {
    const { error: refreshError } = await refreshRunEmployeeSalaryType(supabase, {
      companyId: args.companyId,
      salaryRunEmployeeId: row.id,
      salaryType,
      // A monthly figure is written right below; hourly pay has none.
      monthlySalary: hasMonthly ? monthly : 0,
      amount: 0,
      quantity: null,
      unitPrice: null,
    })
    if (refreshError) {
      const status = runNoLongerOpen(refreshError)
      if (status) return { ok: false, code: 'SALARY_RUN_EMPLOYEES_NOT_DRAFT', details: { current_status: status } }
      // The swap can have written part of its rows.
      await invalidateRunCalculationAgain(supabase, args.companyId, { salaryRunEmployeeId: row.id })
      return {
        ok: false,
        code: 'INTERNAL_ERROR',
        details: { message: refreshError.message, code: refreshError.code },
      }
    }
  }

  // Two literal payloads (not one conditional expression) so the
  // no-phantom-columns scanner can resolve every column statically. The
  // row's calculation goes in the same statement: a calculation that ran
  // since the clear above saved the row, and an approval must not take the
  // new salary with the old figures. Hours written here are entered, also
  // when they equal the calendar's sum a calculation stored before
  // (entered-hours-warnings.ts).
  let { error: updError } = hasHours
    ? await whileRunOpen(
        supabase
          .from('salary_run_employees')
          .update({ hours_worked: hours, hours_worked_from_calendar: false, ...calculationClearedColumn() })
          .eq('id', row.id)
          .eq('company_id', args.companyId),
      )
    : await whileRunOpen(
        supabase
          .from('salary_run_employees')
          .update({ monthly_salary: monthly, ...calculationClearedColumn() })
          .eq('id', row.id)
          .eq('company_id', args.companyId),
      )
  // The code can reach production before the migration that adds
  // hours_worked_from_calendar (the migration job does not wait for the
  // deploy): until then the hours are written without it, as before. The
  // refused write wrote nothing. The run's record is then all that says a
  // row's hours are the calendar's sum, so it stops naming this row: the
  // total written here is entered, also one equal to that sum.
  if (hasHours && isMissingColumnError(updError)) {
    ;({ error: updError } = await whileRunOpen(
      supabase
        .from('salary_run_employees')
        .update({ hours_worked: hours, ...calculationClearedColumn() })
        .eq('id', row.id)
        .eq('company_id', args.companyId),
    ))
    if (!updError) await forgetCalendarSum(supabase, args.companyId, args.salaryRunId, row.id)
  }

  if (updError) {
    const status = runNoLongerOpen(updError)
    if (status) return { ok: false, code: 'SALARY_RUN_EMPLOYEES_NOT_DRAFT', details: { current_status: status } }
    // The pay-type swap above has written whatever this update answers.
    if (snapshotStale) await invalidateRunCalculationAgain(supabase, args.companyId, { salaryRunEmployeeId: row.id })
    return {
      ok: false,
      code: 'INTERNAL_ERROR',
      details: { message: updError.message, code: updError.code },
    }
  }

  // Keep the displayed 'Grundlön' line consistent before the next calculation.
  // Display-only: the engine recomputes baseSalary from monthly_salary at calc
  // time, and the next calculation rewrites this row anyway, so a failure here
  // must not fail the request: the salary write above has already committed,
  // and reporting failure for an applied change is worse than a briefly stale
  // display row (matches the pre-refactor route behavior).
  if (hasMonthly) {
    const baseAmount = degreeAdjustedMonthlySalary(monthly, data.employment_degree)
    await whileRunOpen(
      supabase
        .from('salary_line_items')
        .update({ amount: baseAmount })
        .eq('salary_run_employee_id', row.id)
        .eq('company_id', args.companyId)
        .eq('item_type', 'monthly_salary'),
    )
  } else {
    const baseAmount = multiplyOre(hourlyRate || 0, hours || 0)
    await whileRunOpen(
      supabase
        .from('salary_line_items')
        .update({ amount: baseAmount, quantity: hours, unit_price: hourlyRate })
        .eq('salary_run_employee_id', row.id)
        .eq('company_id', args.companyId)
        .eq('item_type', 'hourly_salary'),
    )
  }

  await invalidateRunCalculationAgain(supabase, args.companyId, { salaryRunEmployeeId: row.id })
  return { ok: true, data }
}

/**
 * Drop one payslip from the run's record of the calendar sums its calculation
 * stored (entered-hours-warnings.ts), held to the run as read: a run written
 * in between (a calculation saving its own record) is left as it is. Best
 * effort, after the hours are written: if it misses, the next calculation
 * names the hours it does not pay, and a total entered again is paid.
 */
async function forgetCalendarSum(
  supabase: SupabaseClient,
  companyId: string,
  salaryRunId: string,
  salaryRunEmployeeId: string,
): Promise<void> {
  // read-error-ignored: best effort after the hours are written (a stop here would invite a second write); an unread run skips the cleanup and writes nothing, and the next calculation names the hours
  const { data: run } = await supabase
    .from('salary_runs')
    .select('calculation_params, updated_at')
    .eq('id', salaryRunId)
    .eq('company_id', companyId)
    .maybeSingle()
  const read = run as { calculation_params?: unknown; updated_at?: string } | null
  const calculationParams = withoutCalendarSum(read?.calculation_params, salaryRunEmployeeId)
  if (!read?.updated_at || !calculationParams) return
  await supabase
    .from('salary_runs')
    .update({ calculation_params: calculationParams })
    .eq('id', salaryRunId)
    .eq('company_id', companyId)
    .eq('updated_at', read.updated_at)
}

/**
 * Carry a corrected monthly salary from the employee to the DRAFT runs that
 * still start from the old one (crm#1337). A draft row whose monthly salary
 * equals the employee's previous salary has had no salary of its own typed
 * in the run, so it takes the new one; a row with any other figure was set
 * in the run deliberately (a different month, a nollkörning) and is kept.
 * Without this the run kept the figure the employee was added with, and
 * the run and the employee card disagreed until the run row was edited by
 * hand. Hourly rows are left out: they have no monthly salary, and a row
 * whose pay type changed takes the employee's at its next calculation.
 *
 * Compare-and-set in one statement, so a salary typed in the run meanwhile
 * is never overwritten. The caller has cleared the calculation
 * (updateEmployee: invalidate-calculation.ts), as a per-run salary edit
 * clears it, so booking needs a recalculation first. Approved and booked
 * runs are never touched, and neither is a correction draft: its rows hold
 * the salary the corrected month was paid, as its pay type is the one that
 * month was paid on (line-item-roles.ts pricedPayType), and a salary saved on
 * the card since is how the employee is paid from a later month. The
 * corrected month's salary is changed on the correction itself
 * (setRunEmployeeSalary).
 */
export async function followEmployeeSalaryInDraftRuns(
  supabase: SupabaseClient,
  args: {
    companyId: string
    employeeId: string
    previous: { salary_type?: unknown; monthly_salary?: unknown }
    current: { salary_type?: unknown; monthly_salary?: unknown; employment_degree?: unknown }
  },
): Promise<RunEmployeeResult<{ salary_run_employee_ids: string[] }>> {
  const none = { ok: true as const, data: { salary_run_employee_ids: [] } }
  if (args.current.salary_type !== 'monthly') return none
  const previousSalary = roundOre(Number(args.previous.monthly_salary) || 0)
  const salary = roundOre(Number(args.current.monthly_salary) || 0)
  if (salary === previousSalary || salary <= 0) return none

  const { data: drafts, error: draftError } = await supabase
    .from('salary_runs')
    .select('*')
    .eq('company_id', args.companyId)
    .eq('status', 'draft')
  if (draftError) {
    return { ok: false, code: 'INTERNAL_ERROR', details: { message: draftError.message } }
  }
  // A run whose pay lines are given pays the Grundlön the other system sent:
  // following the card would overwrite that row (external-pay-lines.ts). A
  // correction keeps the salary its month was paid.
  const draftRunIds = ((drafts ?? []) as Array<{ id: string; external_pay_lines?: boolean; corrects_run_id?: string | null }>)
    .filter((r) => !isExternalPayLinesRun(r) && !r.corrects_run_id)
    .map((r) => r.id)
  if (draftRunIds.length === 0) return none

  // A draft approved since the read above is left as it is (onlyOpenRuns);
  // the row's calculation goes with the salary, in the same statement.
  const { data: followed, error: followError } = await onlyOpenRuns(
    supabase
      .from('salary_run_employees')
      .update({ monthly_salary: salary, ...calculationClearedColumn() })
      .eq('company_id', args.companyId)
      .eq('employee_id', args.employeeId)
      .in('salary_run_id', draftRunIds)
      .eq('salary_type', 'monthly')
      .eq('monthly_salary', previousSalary),
  ).select('id')
  if (followError) {
    return { ok: false, code: 'INTERNAL_ERROR', details: { message: followError.message } }
  }
  const ids = ((followed ?? []) as Array<{ id: string }>).map((r) => r.id)
  if (ids.length === 0) return none

  // The Grundlön display line, as the per-run salary edit keeps it. Display
  // only (the calculation prices the row's monthly salary and rewrites this
  // line), so a failure here does not undo the salary that now follows.
  const degree = args.current.employment_degree == null ? null : Number(args.current.employment_degree)
  await onlyOpenRuns(
    supabase
      .from('salary_line_items')
      .update({ amount: degreeAdjustedMonthlySalary(salary, Number.isFinite(degree) ? degree : null) })
      .in('salary_run_employee_id', ids)
      .eq('company_id', args.companyId)
      .eq('item_type', 'monthly_salary'),
  )

  return { ok: true, data: { salary_run_employee_ids: ids } }
}

/**
 * Nobody left on a calculated draft: its amounts go with the last employee.
 * Everyone still on a run is cleared when one is taken off it, so the run
 * reads as out of date until it is calculated again. The last one leaves no
 * row to say so, and the run kept the amounts of people no longer on it: it
 * was approved and marked as paid, and then could not be booked. Zero is what
 * a calculation of an empty run writes (a nollkörning). The removal stands if
 * this fails: the booking refuses amounts without anyone on the run.
 */
async function clearAmountsOfEmptiedRun(supabase: SupabaseClient, companyId: string, salaryRunId: string): Promise<void> {
  const left = await supabase
    .from('salary_run_employees')
    .select('id', { count: 'exact', head: true })
    .eq('salary_run_id', salaryRunId)
    .eq('company_id', companyId)
  if (!left.error && left.count !== 0) return
  const { error } = left.error
    ? left
    : await supabase
        .from('salary_runs')
        // effectiveRunTotals of nobody, spelled out for the column guard (tests/schema/no-phantom-columns.test.ts).
        .update({ total_gross: 0, total_tax: 0, total_net: 0, total_avgifter: 0, total_vacation_accrual: 0, total_employer_cost: 0 })
        .eq('id', salaryRunId)
        .eq('company_id', companyId)
        .eq('status', 'draft')
        .not('calculation_params', 'is', null)
  if (error) log.warn('amounts of an emptied salary run not cleared', { companyId, salaryRunId, message: error.message })
}

export async function removeEmployeeFromRun(
  supabase: SupabaseClient,
  args: {
    companyId: string
    salaryRunId: string
    employeeId: string
    /** Validate + resolve only; do not delete. */
    dryRun?: boolean
  },
): Promise<RunEmployeeResult<{ deleted: true; employee_id: string }>> {
  const gate = await assertRunDraftForRoster(supabase, args.companyId, args.salaryRunId)
  if (!gate.ok) return gate

  const { data: sre, error: sreError } = await supabase
    .from('salary_run_employees')
    .select('id')
    .eq('salary_run_id', args.salaryRunId)
    .eq('employee_id', args.employeeId)
    .eq('company_id', args.companyId)
    .maybeSingle()

  if (sreError) {
    return { ok: false, code: 'INTERNAL_ERROR', details: { message: sreError.message } }
  }
  if (!sre) {
    return { ok: false, code: 'SALARY_RUN_EMPLOYEE_NOT_FOUND' }
  }

  // Late days carried to this run, or to a run it corrects, are deducted and
  // declared by it alone (lib/salary/late-days.ts): without the employee on
  // it no run would take them, so they go first. Dry runs refuse alike.
  let readerRunIds: string[]
  try {
    readerRunIds = await lateDayReaderRunIds(supabase, args.companyId, gate.data)
  } catch (err) {
    return { ok: false, code: 'INTERNAL_ERROR', details: { message: err instanceof Error ? err.message : String(err) } }
  }
  const carried = await lateDaysCarriedTo(supabase, args.companyId, args.employeeId, readerRunIds)
  if (!carried.ok) return { ok: false, code: 'INTERNAL_ERROR', details: { message: carried.message } }
  if (carried.dates.length > 0) {
    return { ok: false, code: 'SALARY_RUN_EMPLOYEE_HAS_LATE_DAYS', details: { late_dates: carried.dates } }
  }

  if (args.dryRun) {
    return { ok: true, data: { deleted: true, employee_id: args.employeeId } }
  }

  // The roster is an input: the run's totals still hold this employee.
  const invalidated = await invalidateRunCalculation(supabase, args.companyId, { salaryRunId: args.salaryRunId })
  if (invalidated) return invalidated

  // Cascades to salary_line_items via ON DELETE CASCADE.
  const { error } = await whileRunOpen(
    supabase
      .from('salary_run_employees')
      .delete()
      .eq('salary_run_id', args.salaryRunId)
      .eq('employee_id', args.employeeId)
      .eq('company_id', args.companyId),
  )

  if (error) {
    const status = runNoLongerOpen(error)
    if (status) return { ok: false, code: 'SALARY_RUN_EMPLOYEES_NOT_DRAFT', details: { current_status: status } }
    return { ok: false, code: 'INTERNAL_ERROR', details: { message: error.message } }
  }
  await invalidateRunCalculationAgain(supabase, args.companyId, { salaryRunId: args.salaryRunId })
  await clearAmountsOfEmptiedRun(supabase, args.companyId, args.salaryRunId)
  return { ok: true, data: { deleted: true, employee_id: args.employeeId } }
}
