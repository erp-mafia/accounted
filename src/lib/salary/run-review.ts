/**
 * Kontroll: a salary run as a person (or an agent) checks it before approval
 * (payroll plan, phase 1, step 4). Per employee: what changed since the last
 * booked run and why, what to look at before approving, and whether someone
 * marked the payslip checked.
 *
 *   reasons   the run's own provenance: a new employee; a salary, degree or
 *             tax table other than last month's; the absence, vacation and
 *             worked hours in the run's avvikelseperiod; OB and övertid;
 *             pay inputs from other systems; one-off lines typed on the
 *             payslip
 *   warnings  blocking ones (no calculation, a negative net, the same rules
 *             as approval: lib/salary/approve-run.ts) and the rest: no
 *             payable bank account, F-skatt not verified, no e-mail, no tax
 *             table, an hourly employee with no hours, reports from the
 *             employee that still wait for a decision, employment ending in
 *             the period, idrottsersättning that has reached the year's limit,
 *             an A1 certificate that does not cover the days the pay is for
 *   checked   a mark per payslip (salary_payslip_checks) for the net it was
 *             checked at: a payslip whose net has moved reads unchecked
 *
 * Read by the run page (GET /api/salary/runs/:id/kontroll) and the operation
 * salary-runs.review.get (v1 and MCP). Nothing here writes; the checks are
 * written by setPayslipCheck.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { roundOre, sumOre } from '@/lib/money'
import { employeeBankDetailsRemark } from '@/lib/payments/bank-account'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { effectiveNetPayout } from './payment/effective-net'
import { payslipPaidDays, runDeviationWindow } from './deviation-period'
import type { AbsenceType } from './absence-types'
import { lateDayReaderRunIds } from './late-days'
import { loadRunAbsence } from './derive-absence-line-items'
import { loadRunWorkedHours } from './worked-days'
import { pricedPayType } from './line-item-roles'
import { getCompanyEntityType } from '@/lib/company/context'
import { paysSportsCompensation } from '@/lib/company/entity-type'
import { needsTaxTable } from './tax-table-rule'
import { SPORTS_COMPENSATION_CATEGORY, reachesSportsCompensationLimit, sportsCompensationLimit } from './sports-compensation'
import { sportsCompensationYearPay } from './sports-compensation-year'
import { certificateCoverage } from './foreign-social-insurance'
import { foreignSocialInsuranceRows } from './foreign-social-insurance-read'
import { PRE_APPROVAL_STATUSES } from './calculation-state'
import { adjustedToNoAvgiftUnderlag, isFSkattPayslip } from './declared-avgifter'
import { isNoUnderlagCategory } from './no-underlag-category'

export type ReviewReason =
  | { code: 'new_employee' }
  | { code: 'salary_changed'; from: number; to: number }
  | { code: 'degree_changed'; from: number; to: number }
  | { code: 'tax_table_changed'; from: number | null; to: number | null }
  | { code: 'absence'; absence_type: Exclude<AbsenceType, 'vacation'>; days: number }
  | { code: 'vacation'; days: number }
  | { code: 'worked_hours'; hours: number }
  | { code: 'premiums'; amount: number }
  | { code: 'pay_inputs'; count: number; amount: number }
  | { code: 'one_off'; amount: number }

export type ReviewWarning =
  | { code: 'not_calculated'; blocking: true }
  | { code: 'negative_net'; blocking: true; net: number }
  | { code: 'bank_details'; blocking: false }
  | { code: 'f_skatt_not_verified'; blocking: false }
  | { code: 'email_missing'; blocking: false }
  | { code: 'tax_table_missing'; blocking: false }
  | { code: 'hourly_no_hours'; blocking: false }
  | { code: 'reports_waiting'; blocking: false; count: number }
  | { code: 'employment_ends'; blocking: false; date: string }
  | { code: 'sports_compensation_limit'; blocking: false; paid: number; limit: number }
  | { code: 'sports_compensation_earlier'; blocking: false; exempt: number; limit: number }
  | { code: 'a1_certificate_expired'; blocking: false; to: string }
  | { code: 'a1_certificate_partly'; blocking: false; from: string; to: string }

export interface ReviewEmployee {
  employee_id: string
  name: string
  gross: number
  net: number
  /** Last booked run's gross and net for the employee, or null when they were not on it. */
  previous: { gross: number; net: number } | null
  /** gross minus the previous gross; the whole gross for a new employee. */
  change: number
  reasons: ReviewReason[]
  warnings: ReviewWarning[]
  checked: { at: string; by: string | null } | null
}

export interface RunReview {
  salary_run_id: string
  status: string
  previous_run: { salary_run_id: string; period_year: number; period_month: number } | null
  /** Sorted by the size of the change, the largest first. */
  employees: ReviewEmployee[]
  checked: number
  total: number
  blocking: number
  warnings: number
}

// ── Pure: what the loader read, turned into the review ───────────────

export interface ReviewEmployeeFacts {
  employee_id: string
  name: string
  sre: {
    gross_salary: number
    net_salary: number
    tax_withheld: number
    tax_withheld_override: number | null
    monthly_salary: number | null
    employment_degree: number | null
    tax_table_number: number | null
    hours_worked: number | null
    calculated: boolean
  }
  employee: {
    clearing_number: string | null
    bank_account_number: string | null
    email: string | null
    f_skatt_status: string | null
    /** The pay type the payslip is priced on (pricedPayType): on a correction the payslip's own. */
    salary_type: string | null
    tax_table_number: number | null
    is_sidoinkomst: boolean | null
    jamkning_percentage: number | null
    employment_end: string | null
  } | null
  previous: {
    gross_salary: number
    net_salary: number
    tax_withheld: number
    tax_withheld_override: number | null
    monthly_salary: number | null
    employment_degree: number | null
    tax_table_number: number | null
  } | null
  lines: Array<{ item_type: string; amount: number; quantity: number | null; from_pay_input: boolean; calculated: boolean }>
  absence: Array<{ absence_type: AbsenceType; days: number }>
  worked_hours: number
  reports_waiting: number
  /**
   * Only for an employee paid idrottsersättning in this run (`current`) or
   * without avgifter earlier in the year (`exempt`): the year's pay with this
   * payslip, and the prisbasbelopp the run was calculated with.
   */
  sports_compensation?: { current: boolean; paid: number; exempt: number; prisbasbelopp: number } | null
  /**
   * The A1 certificate of an employee whose pay in this run carries avgifter
   * because it has run out before the days the pay is for, or covers only some
   * of them (foreign-social-insurance.ts).
   */
  a1_certificate?: { coverage: 'expired' | 'part'; from: string; to: string } | null
  check: { checked_at: string; checked_by: string | null; checked_net: number } | null
}

const PREMIUM_TYPES = new Set(['ob_weekday_evening', 'ob_weekend', 'ob_night', 'ob_holiday', 'overtime', 'overtime_50', 'overtime_100'])
const ONE_OFF_TYPES = new Set(['bonus', 'commission', 'other', 'correction'])

/** One employee's review from what the loader read. `period` bounds the employment-end warning. */
export function reviewEmployee(facts: ReviewEmployeeFacts, period: { start: string; end: string }): ReviewEmployee {
  const { sre, employee, previous } = facts
  const net = roundOre(effectiveNetPayout(sre))
  const gross = roundOre(sre.gross_salary)
  const previousNet = previous ? roundOre(effectiveNetPayout(previous)) : null

  const reasons: ReviewReason[] = []
  if (!previous) reasons.push({ code: 'new_employee' })
  else {
    if (employee?.salary_type !== 'hourly' && previous.monthly_salary != null && sre.monthly_salary != null && Number(previous.monthly_salary) !== Number(sre.monthly_salary)) {
      reasons.push({ code: 'salary_changed', from: Number(previous.monthly_salary), to: Number(sre.monthly_salary) })
    }
    if (previous.employment_degree != null && sre.employment_degree != null && Number(previous.employment_degree) !== Number(sre.employment_degree)) {
      reasons.push({ code: 'degree_changed', from: Number(previous.employment_degree), to: Number(sre.employment_degree) })
    }
    if ((previous.tax_table_number ?? null) !== (sre.tax_table_number ?? null)) {
      reasons.push({ code: 'tax_table_changed', from: previous.tax_table_number ?? null, to: sre.tax_table_number ?? null })
    }
  }
  for (const a of facts.absence) {
    if (a.days <= 0) continue
    const type = a.absence_type
    reasons.push(type === 'vacation' ? { code: 'vacation', days: a.days } : { code: 'absence', absence_type: type, days: a.days })
  }
  if (employee?.salary_type === 'hourly' && facts.worked_hours > 0) reasons.push({ code: 'worked_hours', hours: roundOre(facts.worked_hours) })
  const premiums = sumOre(facts.lines.filter((l) => PREMIUM_TYPES.has(l.item_type)).map((l) => l.amount))
  if (premiums !== 0) reasons.push({ code: 'premiums', amount: premiums })
  const inputs = facts.lines.filter((l) => l.from_pay_input)
  if (inputs.length > 0) reasons.push({ code: 'pay_inputs', count: inputs.length, amount: sumOre(inputs.map((l) => l.amount)) })
  const oneOff = sumOre(facts.lines.filter((l) => !l.from_pay_input && !l.calculated && ONE_OFF_TYPES.has(l.item_type)).map((l) => l.amount))
  if (oneOff !== 0) reasons.push({ code: 'one_off', amount: oneOff })

  const warnings: ReviewWarning[] = []
  if (!sre.calculated) warnings.push({ code: 'not_calculated', blocking: true })
  else if (net < 0) warnings.push({ code: 'negative_net', blocking: true, net })
  if (employee) {
    if (net > 0 && employeeBankDetailsRemark(facts.name, employee.clearing_number, employee.bank_account_number)) {
      warnings.push({ code: 'bank_details', blocking: false })
    }
    if (employee.f_skatt_status === 'not_verified') warnings.push({ code: 'f_skatt_not_verified', blocking: false })
    if (!employee.email) warnings.push({ code: 'email_missing', blocking: false })
    const withheldByTable = needsTaxTable({
      f_skatt_status: employee.f_skatt_status ?? 'a_skatt',
      is_sidoinkomst: employee.is_sidoinkomst,
      sports_compensation: facts.sports_compensation?.current === true,
    })
    if (withheldByTable && employee.jamkning_percentage == null && (sre.tax_table_number ?? employee.tax_table_number) == null) {
      warnings.push({ code: 'tax_table_missing', blocking: false })
    }
    if (employee.salary_type === 'hourly' && facts.worked_hours <= 0 && !(Number(sre.hours_worked) > 0)) {
      warnings.push({ code: 'hourly_no_hours', blocking: false })
    }
    if (employee.employment_end && employee.employment_end >= period.start && employee.employment_end <= period.end) {
      warnings.push({ code: 'employment_ends', blocking: false, date: employee.employment_end })
    }
  }
  if (facts.reports_waiting > 0) warnings.push({ code: 'reports_waiting', blocking: false, count: facts.reports_waiting })
  const sports = facts.sports_compensation
  if (sports && reachesSportsCompensationLimit(sports.paid, sports.prisbasbelopp)) {
    const limit = sportsCompensationLimit(sports.prisbasbelopp)
    if (sports.current) warnings.push({ code: 'sports_compensation_limit', blocking: false, paid: sports.paid, limit })
    else if (sports.exempt > 0) {
      warnings.push({ code: 'sports_compensation_earlier', blocking: false, exempt: sports.exempt, limit })
    }
  }

  const certificate = facts.a1_certificate
  if (certificate?.coverage === 'expired') warnings.push({ code: 'a1_certificate_expired', blocking: false, to: certificate.to })
  if (certificate?.coverage === 'part') {
    warnings.push({ code: 'a1_certificate_partly', blocking: false, from: certificate.from, to: certificate.to })
  }

  // A check holds for the net it was made at, on a calculated payslip.
  const check = facts.check
  const checked = check && sre.calculated && roundOre(Number(check.checked_net)) === net ? { at: check.checked_at, by: check.checked_by } : null

  return {
    employee_id: facts.employee_id,
    name: facts.name,
    gross,
    net,
    previous: previous ? { gross: roundOre(previous.gross_salary), net: previousNet! } : null,
    change: roundOre(gross - (previous ? previous.gross_salary : 0)),
    reasons,
    warnings,
    checked,
  }
}

export function buildRunReview(args: {
  run: { id: string; status: string }
  previousRun: RunReview['previous_run']
  employees: ReviewEmployeeFacts[]
  period: { start: string; end: string }
}): RunReview {
  const employees = args.employees
    .map((facts) => reviewEmployee(facts, args.period))
    .sort((a, b) => Math.abs(b.change) - Math.abs(a.change) || a.name.localeCompare(b.name, 'sv'))
  const all = employees.flatMap((e) => e.warnings)
  return {
    salary_run_id: args.run.id,
    status: args.run.status,
    previous_run: args.previousRun,
    employees,
    checked: employees.filter((e) => e.checked).length,
    total: employees.length,
    blocking: all.filter((w) => w.blocking).length,
    warnings: all.filter((w) => !w.blocking).length,
  }
}

// ── The read ─────────────────────────────────────────────────────────

type RunRow = {
  id: string
  corrects_run_id: string | null
  status: string
  period_year: number
  period_month: number
  deviation_period_start: string | null
  deviation_period_end: string | null
  payment_date: string
  calculation_params: { prisbasbelopp?: number } | null
}

type RosterRow = {
  id: string
  employee_id: string
  gross_salary: number
  net_salary: number
  tax_withheld: number
  tax_withheld_override: number | null
  monthly_salary: number | null
  employment_degree: number | null
  tax_table_number: number | null
  hours_worked: number | null
  salary_type: string | null
  avgifter_category: string | null
  avgifter_basis: number | null
  avgifter_basis_override: number | null
  taxable_income: number | null
  employee: (ReviewEmployeeFacts['employee'] & { first_name: string; last_name: string }) | null
}

function monthBounds(year: number, month: number): { start: string; end: string } {
  const start = `${year}-${String(month).padStart(2, '0')}-01`
  const end = new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10)
  return { start, end }
}

/**
 * The run's review, read on the caller's client. Null when the company has
 * no such run. Throws on a read error.
 */
export async function loadRunReview(supabase: SupabaseClient, companyId: string, runId: string): Promise<RunReview | null> {
  const { data: runData, error: runError } = await supabase
    .from('salary_runs')
    .select('id, corrects_run_id, status, period_year, period_month, deviation_period_start, deviation_period_end, payment_date, calculation_params')
    .eq('company_id', companyId)
    .eq('id', runId)
    .maybeSingle()
  if (runError) throw runError
  if (!runData) return null
  const run = runData as RunRow
  const window = runDeviationWindow(run)
  // The registers as the calculation reads them (late-days.ts): a day in the
  // window that no later run carries, and a late day carried to this run.
  const readerRunIds = await lateDayReaderRunIds(supabase, companyId, run)

  const roster = await fetchAllRows<RosterRow>(({ from, to }) =>
    supabase
      .from('salary_run_employees')
      .select(
        'id, employee_id, gross_salary, net_salary, tax_withheld, tax_withheld_override, monthly_salary, employment_degree, tax_table_number, hours_worked, salary_type, avgifter_category, avgifter_basis, avgifter_basis_override, taxable_income, employee:employees(first_name, last_name, clearing_number, bank_account_number, email, f_skatt_status, salary_type, tax_table_number, is_sidoinkomst, jamkning_percentage, employment_end)',
      )
      .eq('company_id', companyId)
      .eq('salary_run_id', runId)
      .order('id')
      .range(from, to) as unknown as PromiseLike<{ data: RosterRow[] | null; error: { message: string } | null }>,
  )
  const employeeIds = roster.map((r) => r.employee_id)
  const sreIds = roster.map((r) => r.id)
  // The prisbasbelopp is the one the run was calculated with.
  const prisbasbelopp = Number(run.calculation_params?.prisbasbelopp) || null
  const sportsIds = roster.filter((r) => r.avgifter_category === SPORTS_COMPENSATION_CATEGORY).map((r) => r.employee_id)

  const [uncalculated, previous, lines, absence, worked, absenceReports, hourReports, payInputReports, checks, sportsYear, certificates] = await Promise.all([
    fetchAllRows<{ employee_id: string }>(({ from, to }) =>
      supabase
        .from('salary_run_employees')
        .select('employee_id')
        .eq('company_id', companyId)
        .eq('salary_run_id', runId)
        .is('calculation_breakdown', null)
        .order('id')
        .range(from, to),
    ),
    // The latest booked run before this period: the run page's comparison.
    (async () => {
      const { data: prev, error } = await supabase
        .from('salary_runs')
        .select('id, period_year, period_month')
        .eq('company_id', companyId)
        .eq('status', 'booked')
        .or(`period_year.lt.${run.period_year},and(period_year.eq.${run.period_year},period_month.lt.${run.period_month})`)
        .order('period_year', { ascending: false })
        .order('period_month', { ascending: false })
        .limit(1)
        .maybeSingle()
      if (error) throw error
      if (!prev) return null
      const p = prev as { id: string; period_year: number; period_month: number }
      const rows = await fetchAllRows<NonNullable<ReviewEmployeeFacts['previous']> & { employee_id: string }>(({ from, to }) =>
        supabase
          .from('salary_run_employees')
          .select('employee_id, gross_salary, net_salary, tax_withheld, tax_withheld_override, monthly_salary, employment_degree, tax_table_number')
          .eq('company_id', companyId)
          .eq('salary_run_id', p.id)
          .order('id')
          .range(from, to),
      )
      return { run: p, byEmployee: new Map(rows.map((r) => [r.employee_id, r])) }
    })(),
    sreIds.length === 0
      ? Promise.resolve([])
      : fetchAllRows<{ salary_run_employee_id: string; item_type: string; amount: number; quantity: number | null; source_pay_input_id: string | null; calculation_source: string | null; source_premium_rule_id: string | null }>(({ from, to }) =>
          supabase
            .from('salary_line_items')
            .select('salary_run_employee_id, item_type, amount, quantity, source_pay_input_id, calculation_source, source_premium_rule_id')
            .eq('company_id', companyId)
            .in('salary_run_employee_id', sreIds)
            .order('id')
            .range(from, to),
        ),
    loadRunAbsence(supabase, {
      companyId,
      employeeIds,
      periodStart: window.start,
      periodEnd: window.end,
      withContext: false,
      readerRunIds,
    }),
    loadRunWorkedHours(supabase, { companyId, employeeIds, window, readerRunIds }),
    supabase
      .from('employee_absence_requests')
      .select('employee_id')
      .eq('company_id', companyId)
      .in('status', ['pending', 'approving']),
    supabase
      .from('employee_worked_hours_reports')
      .select('employee_id')
      .eq('company_id', companyId)
      .in('status', ['pending', 'approving']),
    supabase
      .from('employee_pay_input_reports')
      .select('employee_id')
      .eq('company_id', companyId)
      .in('status', ['pending', 'approving']),
    supabase
      .from('salary_payslip_checks')
      .select('employee_id, checked_at, checked_by, checked_net')
      .eq('company_id', companyId)
      .eq('salary_run_id', runId),
    getCompanyEntityType(supabase, companyId).then((entityType) =>
      sportsCompensationYearPay(supabase, {
        companyId,
        // As in the calculation: nobody else's earlier pay where the legal form never pays it.
        employeeIds: paysSportsCompensation(entityType) ? employeeIds : sportsIds,
        currentIds: sportsIds,
        paymentDate: run.payment_date,
        excludeRunIds: [runId, ...(run.corrects_run_id ? [run.corrects_run_id] : [])],
      }),
    ),
    foreignSocialInsuranceRows(supabase, companyId),
  ])
  for (const r of [absenceReports, hourReports, payInputReports, checks]) if (r.error) throw r.error

  const uncalculatedIds = new Set(uncalculated.map((r) => r.employee_id))
  const sreToEmployee = new Map(roster.map((r) => [r.id, r.employee_id]))
  const linesBy = new Map<string, ReviewEmployeeFacts['lines']>()
  for (const l of lines) {
    const employeeId = sreToEmployee.get(l.salary_run_employee_id)
    if (!employeeId) continue
    const list = linesBy.get(employeeId) ?? []
    list.push({
      item_type: l.item_type,
      amount: Number(l.amount),
      quantity: l.quantity == null ? null : Number(l.quantity),
      from_pay_input: l.source_pay_input_id != null,
      // Lines the calculation derived itself (premium rules, vacation pay,
      // absence deductions): not something a person typed on the payslip.
      calculated: l.calculation_source != null || l.source_premium_rule_id != null,
    })
    linesBy.set(employeeId, list)
  }
  const absenceBy = new Map<string, Map<AbsenceType, Set<string>>>()
  for (const [employeeId, rows] of absence) {
    const types = new Map<AbsenceType, Set<string>>()
    for (const day of rows.periodDays) {
      const dates = types.get(day.absence_type) ?? new Set<string>()
      dates.add(day.absence_date)
      types.set(day.absence_type, dates)
    }
    absenceBy.set(employeeId, types)
  }
  const hoursBy = worked
  const reportsBy = new Map<string, number>()
  for (const r of [absenceReports, hourReports, payInputReports].flatMap((reports) => (reports.data ?? []) as Array<{ employee_id: string }>)) {
    reportsBy.set(r.employee_id, (reportsBy.get(r.employee_id) ?? 0) + 1)
  }
  const checksBy = new Map(((checks.data ?? []) as Array<{ employee_id: string; checked_at: string; checked_by: string | null; checked_net: number }>).map((c) => [c.employee_id, c]))

  const sportsFacts = (row: RosterRow): ReviewEmployeeFacts['sports_compensation'] => {
    const year = sportsYear.get(row.employee_id)
    if (!year || prisbasbelopp === null) return null
    return {
      current: row.avgifter_category === SPORTS_COMPENSATION_CATEGORY,
      paid: roundOre(year.paid + (Number(row.taxable_income) || 0)),
      exempt: year.exempt,
      prisbasbelopp,
    }
  }

  const certificateFacts = (row: RosterRow): ReviewEmployeeFacts['a1_certificate'] => {
    const employee = certificates.get(row.employee_id)
    if (!employee || isNoUnderlagCategory(row.avgifter_category) || isFSkattPayslip(row) || adjustedToNoAvgiftUnderlag(row)) return null
    const own = certificateCoverage(employee, payslipPaidDays(row.salary_type ?? row.employee?.salary_type, run))
    // Its own days are covered and the calculation still counted avgifter: it
    // pays for other days too (otherDaysPaidFor). Before approval only: a
    // change of the dates clears the calculation until then, not after.
    const paysForMore =
      own === 'whole' &&
      (PRE_APPROVAL_STATUSES as readonly string[]).includes(run.status) &&
      !uncalculatedIds.has(row.employee_id) &&
      Number(row.avgifter_basis) > 0
    const coverage = paysForMore ? 'part' : own
    if (coverage !== 'expired' && coverage !== 'part') return null
    return { coverage, from: employee.foreign_social_insurance_from, to: employee.foreign_social_insurance_to }
  }

  const employees: ReviewEmployeeFacts[] = roster.map((row) => {
    const name = row.employee ? `${row.employee.first_name} ${row.employee.last_name}`.trim() : row.employee_id
    const types = absenceBy.get(row.employee_id)
    return {
      employee_id: row.employee_id,
      name,
      sre: {
        gross_salary: Number(row.gross_salary),
        net_salary: Number(row.net_salary),
        tax_withheld: Number(row.tax_withheld),
        tax_withheld_override: row.tax_withheld_override == null ? null : Number(row.tax_withheld_override),
        monthly_salary: row.monthly_salary,
        employment_degree: row.employment_degree,
        tax_table_number: row.tax_table_number,
        hours_worked: row.hours_worked,
        calculated: !uncalculatedIds.has(row.employee_id),
      },
      // Paid the way the calculation prices the payslip: a correction on the
      // pay type its month was paid on, not the employee's today (pricedPayType).
      employee: row.employee
        ? { ...row.employee, salary_type: pricedPayType(run, row.salary_type, row.employee.salary_type) }
        : null,
      previous: previous?.byEmployee.get(row.employee_id) ?? null,
      lines: linesBy.get(row.employee_id) ?? [],
      absence: types ? [...types].map(([absence_type, dates]) => ({ absence_type, days: dates.size })) : [],
      worked_hours: hoursBy.get(row.employee_id) ?? 0,
      reports_waiting: reportsBy.get(row.employee_id) ?? 0,
      sports_compensation: sportsFacts(row),
      a1_certificate: certificateFacts(row),
      check: checksBy.get(row.employee_id) ?? null,
    }
  })

  return buildRunReview({
    run,
    previousRun: previous
      ? { salary_run_id: previous.run.id, period_year: previous.run.period_year, period_month: previous.run.period_month }
      : null,
    employees,
    period: monthBounds(run.period_year, run.period_month),
  })
}

export type PayslipCheckResult =
  | { ok: true; data: { checked: boolean; checked_net: number | null } }
  | { ok: false; code: 'SALARY_RUN_NOT_FOUND' | 'SALARY_PAYSLIP_CHECK_NOT_REVIEWABLE' | 'SALARY_RUN_EMPLOYEE_NOT_FOUND' | 'INTERNAL_ERROR'; details?: Record<string, unknown> }

/**
 * Mark one payslip of a calculated run checked, at its current net, or
 * unmark it. Only while the run is in draft or review: past approval the
 * figures are frozen and the mark has nothing left to help with.
 */
export async function setPayslipCheck(
  supabase: SupabaseClient,
  args: { companyId: string; userId: string; runId: string; employeeId: string; checked: boolean },
): Promise<PayslipCheckResult> {
  const { data: run, error: runError } = await supabase
    .from('salary_runs')
    .select('id, status')
    .eq('company_id', args.companyId)
    .eq('id', args.runId)
    .maybeSingle()
  if (runError) return { ok: false, code: 'INTERNAL_ERROR', details: { message: runError.message } }
  if (!run) return { ok: false, code: 'SALARY_RUN_NOT_FOUND' }
  const status = (run as { status: string }).status
  if (status !== 'draft' && status !== 'review') {
    return { ok: false, code: 'SALARY_PAYSLIP_CHECK_NOT_REVIEWABLE', details: { current_status: status } }
  }

  if (!args.checked) {
    const { error } = await supabase
      .from('salary_payslip_checks')
      .delete()
      .eq('company_id', args.companyId)
      .eq('salary_run_id', args.runId)
      .eq('employee_id', args.employeeId)
    if (error) return { ok: false, code: 'INTERNAL_ERROR', details: { message: error.message } }
    return { ok: true, data: { checked: false, checked_net: null } }
  }

  const { data: sre, error: sreError } = await supabase
    .from('salary_run_employees')
    .select('net_salary, tax_withheld, tax_withheld_override')
    .eq('company_id', args.companyId)
    .eq('salary_run_id', args.runId)
    .eq('employee_id', args.employeeId)
    .not('calculation_breakdown', 'is', null)
    .maybeSingle()
  if (sreError) return { ok: false, code: 'INTERNAL_ERROR', details: { message: sreError.message } }
  // Not on the run, or not calculated: nothing to check yet.
  if (!sre) return { ok: false, code: 'SALARY_RUN_EMPLOYEE_NOT_FOUND' }
  const net = roundOre(effectiveNetPayout(sre as { net_salary: number; tax_withheld: number; tax_withheld_override: number | null }))
  const { error } = await supabase.from('salary_payslip_checks').upsert(
    {
      salary_run_id: args.runId,
      employee_id: args.employeeId,
      company_id: args.companyId,
      checked_by: args.userId,
      checked_at: new Date().toISOString(),
      checked_net: net,
    },
    { onConflict: 'salary_run_id,employee_id' },
  )
  if (error) return { ok: false, code: 'INTERNAL_ERROR', details: { message: error.message } }
  return { ok: true, data: { checked: true, checked_net: net } }
}
