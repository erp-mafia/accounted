/**
 * long_leave = calendar_after_five_workdays on a week that is not five days,
 * through the real runSalaryCalculation. The calendar rate assumes a five-day
 * week, so leave it would price is refused by name for any other week. Nothing
 * else is: an employee without such leave is paid what the per-working-day
 * convention pays, and never stops the run for the rest of the company.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createLogger } from '@/lib/logger'
import { clearTaxTableCache } from '../tax-tables'
import { createPayrollFakeDb, type Row } from './payroll-fake-db'
import { absence, draftRun, employee, line, PAYROLL_CONFIG_2026, rosterRow, skatteverketFetch } from './payroll-fixtures'
import { runSalaryCalculation } from '../run-calculation'

const C = 'company-short-week'
const RUN = 'run-short-week-2026-09'

const CALENDAR = { long_leave: 'calendar_after_five_workdays', sick_rate: 'annual_hourly', short_leave_rate: 'annual_hourly' }
const PER_WORKING_DAY = { ...CALENDAR, long_leave: 'workdays' }

/** Full-time salary 40 000 at 70 %: 28 hours over four days. */
const fourDays = employee(C, 'emp-olle', {
  first_name: 'Olle',
  monthly_salary: 40000,
  employment_degree: 70,
  hours_per_week: 28,
  workdays_per_week: 4,
})
const fiveDays = employee(C, 'emp-anna', { first_name: 'Anna', monthly_salary: 36000 })

const leave = (type: string, dates: string[], emp: Row = fourDays, hours = 7) =>
  absence(C, emp.id as string, dates.map((date): [string, string, number] => [date, type, hours]))

async function calculate(policy: Row, absences: Row[], employees: Row[] = [fourDays]) {
  const db = createPayrollFakeDb({
    salary_payroll_config: [PAYROLL_CONFIG_2026],
    company_settings: [{ company_id: C, salary_net_rounding: false, salary_calculation_policy: policy }],
    salary_runs: [draftRun(C, RUN, { period_year: 2026, period_month: 9, payment_date: '2026-09-25' })],
    employees,
    salary_run_employees: employees.map((emp) => rosterRow(C, RUN, emp)),
    salary_line_items: employees.map((emp) =>
      emp.salary_type === 'hourly'
        ? line(C, `sre-${RUN}-${emp.id as string}`, `li-${emp.id as string}`, { item_type: 'hourly_salary', description: 'Timlön', amount: 0 })
        : line(C, `sre-${RUN}-${emp.id as string}`, `li-${emp.id as string}`, { item_type: 'monthly_salary', description: 'Månadslön', amount: 0 }),
    ),
    employee_opening_balances: [],
    salary_absence_days: absences,
    salary_worked_days: [],
    shift_premium_rules: [],
    employee_benefits: [],
    employee_recurring_lines: [],
  })
  const result = await runSalaryCalculation({
    supabase: db.supabase,
    companyId: C,
    salaryRunId: RUN,
    log: createLogger('test/run-calculation-calendar-leave-schedule'),
    requestId: 'req_calendar_leave_schedule',
  })
  const payslip = (emp: Row) => {
    const sreId = `sre-${RUN}-${emp.id as string}`
    const roster = db.rows('salary_run_employees').find((row) => row.id === sreId) as Row
    return {
      gross: roster.gross_salary,
      net: roster.net_salary,
      lines: db
        .rows('salary_line_items')
        .filter((row) => row.salary_run_employee_id === sreId)
        .map((row) => [row.item_type, row.quantity ?? null, row.amount])
        .sort(),
    }
  }
  return { result, payslip, writes: db.queries.filter((q) => q.op !== 'select') }
}

/** Calculated, and paid what the per-working-day convention pays. */
async function expectSameAsPerWorkingDay(absences: Row[], emp: Row = fourDays) {
  const calendar = await calculate(CALENDAR, absences, [emp])
  const perWorkingDay = await calculate(PER_WORKING_DAY, absences, [emp])
  expect(calendar.result).toMatchObject({ ok: true })
  expect(perWorkingDay.result).toMatchObject({ ok: true })
  expect(calendar.payslip(emp)).toEqual(perWorkingDay.payslip(emp))
  return calendar.payslip(emp)
}

async function expectRefused(absences: Row[], leaveName: string, policy: Row = CALENDAR, emp: Row = fourDays) {
  const { result, writes } = await calculate(policy, absences, [emp])
  expect(result).toMatchObject({ ok: false, code: 'VALIDATION_ERROR' })
  const issues = (result as { details: { issues: string[] } }).details.issues
  expect(issues).toHaveLength(1)
  expect(issues[0]).toContain(`${emp.first_name as string} Testsson: ${leaveName}`)
  expect(issues[0]).toContain('Kalenderdagsavdrag kräver femdagarsvecka')
  expect(writes).toEqual([])
}

const FOUR_IN_SEPTEMBER = ['2026-09-14', '2026-09-15', '2026-09-16', '2026-09-17']
/** Monday to Thursday, 14 September to 1 October. */
const THREE_WEEKS = [
  ...FOUR_IN_SEPTEMBER,
  '2026-09-21', '2026-09-22', '2026-09-23', '2026-09-24',
  '2026-09-28', '2026-09-29', '2026-09-30', '2026-10-01',
]

describe('runSalaryCalculation: calendar-day long leave on a week that is not five days', () => {
  beforeEach(() => {
    clearTaxTableCache()
    vi.stubGlobal('fetch', vi.fn(skatteverketFetch))
  })
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('calculates a four-day week without absence', async () => {
    const payslip = await expectSameAsPerWorkingDay([])
    expect(payslip.gross).toBe(28000)
  }, 30_000)

  it("calculates the whole company: a colleague's long leave is still priced per calendar day", async () => {
    const annasLeave = leave(
      'parental',
      ['2026-09-14', '2026-09-15', '2026-09-16', '2026-09-17', '2026-09-18', '2026-09-21', '2026-09-22'],
      fiveDays,
      8,
    )
    const { result, payslip } = await calculate(CALENDAR, annasLeave, [fourDays, fiveDays])
    expect(result).toMatchObject({ ok: true })
    expect(payslip(fourDays).gross).toBe(28000)
    // 14 to 22 September: 9 calendar days at 36 000 x 12 / 365 = 1 183,56.
    expect(payslip(fiveDays).gross).toBe(36000 - 10652.04)
  }, 30_000)

  it('calculates VAB, which is priced per working day under both conventions', async () => {
    await expectSameAsPerWorkingDay(leave('vab', FOUR_IN_SEPTEMBER))
  }, 30_000)

  it('calculates sjuklön, day 1-14 of a sjuklöneperiod', async () => {
    await expectSameAsPerWorkingDay(leave('sick', FOUR_IN_SEPTEMBER))
  }, 30_000)

  it.each(['parental', 'unpaid_leave'])('calculates %s of at most five working days, priced per working day', async (type) => {
    const payslip = await expectSameAsPerWorkingDay(leave(type, FOUR_IN_SEPTEMBER))
    // 28 hours at 28 000 x 12 / (52 x 28) = 230,77.
    expect(payslip.gross).toBe(28000 - 6461.56)
    await expectSameAsPerWorkingDay(leave(type, [...FOUR_IN_SEPTEMBER, '2026-09-21']))
  }, 30_000)

  it.each([
    ['parental', 'Föräldraledighet'],
    ['unpaid_leave', 'Tjänstledighet'],
  ])('refuses %s longer than five working days by name, and writes nothing', async (type, name) => {
    await expectRefused(leave(type, [...FOUR_IN_SEPTEMBER, '2026-09-21', '2026-09-22']), name)
    await expectRefused(leave(type, THREE_WEEKS), name)
  }, 30_000)

  it('reads leave outside the period the way a five-day week does', async () => {
    // Three working days in September, five more in October.
    const across = leave('parental', [
      '2026-09-28', '2026-09-29', '2026-09-30', '2026-10-01', '2026-10-05', '2026-10-06', '2026-10-07', '2026-10-08',
    ])
    await expectRefused(across, 'Föräldraledighet')
    const throughEnd = { ...CALENDAR, leave_context: 'through_deviation_end' }
    expect((await calculate(throughEnd, across)).result).toMatchObject({ ok: true })
    // Leave in October alone is not this run's.
    await expectSameAsPerWorkingDay(
      leave('parental', ['2026-10-01', '2026-10-05', '2026-10-06', '2026-10-07', '2026-10-08', '2026-10-12']),
    )
  }, 30_000)

  it('refuses sick leave from day 15, always priced per calendar day', async () => {
    await expectRefused(leave('sick', THREE_WEEKS), 'Sjukfrånvaro från dag 15')
  }, 30_000)

  it('names every employee it refuses, and the dates it counted', async () => {
    const siv = employee(C, 'emp-siv', { first_name: 'Siv', monthly_salary: 30000, hours_per_week: 24, workdays_per_week: 3 })
    const absences = [
      ...leave('parental', [...FOUR_IN_SEPTEMBER, '2026-09-21', '2026-09-22']),
      ...leave('unpaid_leave', THREE_WEEKS, siv, 8),
    ]
    const { result, writes } = await calculate(CALENDAR, absences, [fourDays, fiveDays, siv])
    expect(result).toMatchObject({
      ok: false,
      details: {
        reason: 'absence_input_incomplete',
        issues: [
          expect.stringContaining('Olle Testsson: Föräldraledighet (2026-09-14 till 2026-09-22, 6 dagar)'),
          expect.stringContaining('Siv Testsson: Tjänstledighet utan lön (2026-09-14 till 2026-10-01, 12 dagar)'),
        ],
      },
    })
    expect(writes).toEqual([])
  }, 30_000)

  it('refuses any such leave on less than two days a week, where five working days can be a whole month', async () => {
    const oneDay = employee(C, 'emp-olle', { first_name: 'Olle', monthly_salary: 8000, hours_per_week: 8, workdays_per_week: 1 })
    const wednesdays = ['2026-09-02', '2026-09-09', '2026-09-16', '2026-09-23', '2026-09-30']
    await expectRefused(leave('parental', wednesdays, oneDay, 8), 'Föräldraledighet', CALENDAR, oneDay)
    await expectSameAsPerWorkingDay([], oneDay)
  }, 30_000)

  it('calculates hourly pay, which long leave deducts nothing from', async () => {
    const hourly = employee(C, 'emp-olle', {
      first_name: 'Olle',
      salary_type: 'hourly',
      monthly_salary: null,
      hourly_rate: 200,
      hours_per_week: 24,
      workdays_per_week: 3,
      vacation_rule: 'semesterersattning',
    })
    await expectSameAsPerWorkingDay(leave('parental', THREE_WEEKS, hourly, 8), hourly)
  }, 30_000)
})
