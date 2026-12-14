/**
 * An hourly employee's hours entered as one total on the run row
 * (salary_run_employees.hours_worked), next to the calendar's worked days.
 *
 * Two ways the calculation could pay those hours wrongly without anyone
 * noticing, both named in the run's warnings and neither refused (the
 * calculation cannot tell a double payment from a late one):
 *   - a run whose avvikelseperiod is empty (the first run after a switch to
 *     the previous month's deviations, deviation-period.ts) reads no worked
 *     day but still pays a total entered on the run, which the run that
 *     reads those days can pay again;
 *   - worked days in the window win over a total entered with the employee,
 *     and the calculation stores the calendar's sum over it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createLogger } from '@/lib/logger'
import { clearTaxTableCache } from '../tax-tables'
import { addEmployeeToRun, setRunEmployeeSalary } from '../run-employees'
import { createPayrollFakeDb, type Row } from './payroll-fake-db'
import { draftRun, employee, line, PAYROLL_CONFIG_2026, rosterRow, skatteverketFetch, worked } from './payroll-fixtures'
import { runSalaryCalculation } from '../run-calculation'

const H = 'company-h'
const RUN = 'run-h-2026-12'
const SRE = `sre-${RUN}-emp-tim`

/** The first December run after a November run that read November under same_month. */
const EMPTY_WINDOW = { deviation_period_start: '2026-12-01', deviation_period_end: '2026-11-30' }

function tim(overrides: Row = {}): Row {
  return employee(H, 'emp-tim', {
    first_name: 'Tim',
    salary_type: 'hourly',
    monthly_salary: 0,
    hourly_rate: 187.5,
    hours_per_week: 40,
    workdays_per_week: 5,
    ...overrides,
  })
}

function scenario(options: {
  window?: Row
  hoursWorked?: number | null
  workedDays?: Array<[string, number]>
  roster?: boolean
}): Record<string, Row[]> {
  const emp = tim()
  const hours = options.hoursWorked ?? null
  return {
    salary_payroll_config: [PAYROLL_CONFIG_2026],
    company_settings: [{ company_id: H, salary_net_rounding: false, salary_calculation_policy: {} }],
    salary_runs: [
      draftRun(H, RUN, { period_year: 2026, period_month: 12, payment_date: '2026-12-25', ...(options.window ?? {}) }),
    ],
    employees: [emp],
    salary_run_employees: options.roster === false ? [] : [rosterRow(H, RUN, emp, { hours_worked: hours })],
    salary_line_items:
      options.roster === false
        ? []
        : [
            line(H, SRE, 'li-tim-base', {
              item_type: 'hourly_salary',
              description: 'Timlön',
              ...(hours ? { quantity: hours, unit_price: 187.5, amount: hours * 187.5 } : { amount: 0 }),
            }),
          ],
    employee_opening_balances: [],
    salary_absence_days: [],
    salary_worked_days: worked(
      H,
      'emp-tim',
      (options.workedDays ?? []).map(([date, h]) => [date, h, null, null]),
    ),
    shift_premium_rules: [],
    employee_benefits: [],
    employee_recurring_lines: [],
  }
}

async function calculate(db: ReturnType<typeof createPayrollFakeDb>) {
  const result = await runSalaryCalculation({
    supabase: db.supabase,
    companyId: H,
    salaryRunId: RUN,
    log: createLogger('test/run-calculation-entered-hours'),
    requestId: 'req_entered_hours',
  })
  if (!result.ok) throw new Error(`calculation refused: ${result.code} ${JSON.stringify(result.details)}`)
  return result
}

function rosterOf(db: ReturnType<typeof createPayrollFakeDb>) {
  return db.rows('salary_run_employees').find((row) => row.employee_id === 'emp-tim')!
}

/** The warnings that name Tim, with their English at the same place. */
function timWarnings(result: Awaited<ReturnType<typeof calculate>>) {
  return result.warnings
    .map((sv, index) => ({ sv, en: result.warningsEn?.[index] }))
    .filter(({ sv }) => sv.includes('Tim Testsson'))
}

describe('runSalaryCalculation: hours entered as one total', () => {
  beforeEach(() => {
    clearTaxTableCache()
    vi.stubGlobal('fetch', vi.fn(skatteverketFetch))
  })
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  describe('a run that reads no deviations', () => {
    it('still pays a total entered on the run, and says the hours can be paid twice', async () => {
      // December's run reads no day: November's run read November, and
      // January's reads December. Tim's December hours are in the calendar.
      const db = createPayrollFakeDb(
        scenario({ window: EMPTY_WINDOW, hoursWorked: 26, workedDays: [['2026-12-07', 8], ['2026-12-08', 6]] }),
      )
      const result = await calculate(db)

      // Paid as before: the warning refuses and zeroes nothing.
      expect(rosterOf(db).gross_salary).toBe(4875)
      expect(rosterOf(db).hours_worked).toBe(26)

      const named = timWarnings(result)
      expect(named).toHaveLength(1)
      expect(named[0]!.sv).toBe(
        'Den här lönekörningen läser inga avvikelser, men timmar som angetts som ett totalt antal betalas ändå: Tim Testsson (26 tim). ' +
          'Betalar en annan lönekörning också samma timmar, till exempel för att de står i kalendern på dagar som nästa körning läser, ' +
          'betalas de två gånger. Ta i så fall bort timmarna från den här körningen.',
      )
      expect(named[0]!.en).toBe(
        'This salary run reads no deviations, but hours entered as one total are still paid: Tim Testsson (26 h). ' +
          'If another salary run also pays the same hours, for example because they are in the calendar on days the next run reads, ' +
          'they are paid twice. In that case, remove the hours from this run.',
      )
    })

    it('names the hours a person typed in the dashboard (the run row total), with a decimal comma in Swedish', async () => {
      // The payslip page's total field writes through setRunEmployeeSalary.
      // The window is empty, so no calendar day refuses the total.
      const db = createPayrollFakeDb(scenario({ window: EMPTY_WINDOW }))
      const set = await setRunEmployeeSalary(db.supabase, {
        companyId: H,
        salaryRunId: RUN,
        employeeId: 'emp-tim',
        hoursWorked: 12.5,
      })
      expect(set.ok).toBe(true)

      const named = timWarnings(await calculate(db))
      expect(named).toHaveLength(1)
      expect(named[0]!.sv).toContain('Tim Testsson (12,5 tim)')
      expect(named[0]!.en).toContain('Tim Testsson (12.5 h)')
    })

    it('says nothing when no total is entered', async () => {
      const db = createPayrollFakeDb(scenario({ window: EMPTY_WINDOW, workedDays: [['2026-12-07', 8]] }))
      const result = await calculate(db)
      expect(rosterOf(db).gross_salary).toBe(0)
      expect(timWarnings(result)).toEqual([])
    })
  })

  describe('worked days next to a total entered on the run', () => {
    it('pays the calendar and names the total it replaced, on the first calculation', async () => {
      const db = createPayrollFakeDb(scenario({ hoursWorked: 26, workedDays: [['2026-12-07', 8]] }))
      const result = await calculate(db)

      // The calendar wins, as before.
      expect(rosterOf(db).gross_salary).toBe(1500)
      expect(rosterOf(db).hours_worked).toBe(8)

      const named = timWarnings(result)
      expect(named).toHaveLength(1)
      expect(named[0]!.sv).toBe(
        'Lönen räknas på timmarna i kalendern, inte på det totala antalet timmar som angetts: Tim Testsson (8 tim i kalendern, 26 tim angivna). ' +
          'Det angivna antalet har ersatts av kalenderns. Stämmer inte kalendern, rätta den och beräkna om.',
      )
      expect(named[0]!.en).toBe(
        'Pay is calculated from the hours in the calendar, not from the total entered: Tim Testsson (8 h in the calendar, 26 h entered). ' +
          'The entered total has been replaced by the calendar\'s. If the calendar is wrong, correct it and recalculate.',
      )

      // The next calculation reads the calendar's sum it stored: nothing to say.
      expect(timWarnings(await calculate(db))).toEqual([])
    })

    it('names a total sent with the employee (POST /salary-runs/{id}/employees) when worked days exist', async () => {
      const db = createPayrollFakeDb(scenario({ roster: false, workedDays: [['2026-12-07', 8], ['2026-12-08', 8]] }))
      const added = await addEmployeeToRun(db.supabase, {
        companyId: H,
        salaryRunId: RUN,
        employeeId: 'emp-tim',
        hoursWorked: 40,
      })
      expect(added.ok).toBe(true)

      const result = await calculate(db)
      expect(rosterOf(db).gross_salary).toBe(3000)
      const named = timWarnings(result)
      expect(named).toHaveLength(1)
      expect(named[0]!.sv).toContain('Tim Testsson (16 tim i kalendern, 40 tim angivna)')
    })

    it('names a total typed after the run was calculated, once worked days arrive', async () => {
      // A run created in the app is calculated at once, before anyone has
      // typed a total; the time report comes later (an import, the API).
      const db = createPayrollFakeDb(scenario({}))
      expect(timWarnings(await calculate(db))).toEqual([])

      const set = await setRunEmployeeSalary(db.supabase, {
        companyId: H,
        salaryRunId: RUN,
        employeeId: 'emp-tim',
        hoursWorked: 160,
      })
      expect(set.ok).toBe(true)
      const { error } = await db.supabase.from('salary_worked_days').insert(
        worked(H, 'emp-tim', [
          ['2026-12-07', 8, null, null],
          ['2026-12-08', 8, null, null],
          ['2026-12-09', 8, null, null],
        ]),
      )
      expect(error).toBeNull()

      const result = await calculate(db)
      expect(rosterOf(db).gross_salary).toBe(4500)
      const named = timWarnings(result)
      expect(named).toHaveLength(1)
      expect(named[0]!.sv).toContain('Tim Testsson (24 tim i kalendern, 160 tim angivna)')
      expect(named[0]!.en).toContain('Tim Testsson (24 h in the calendar, 160 h entered)')

      // The calculation recorded the sum it stored: the next one is quiet.
      const params = db.rows('salary_runs')[0]!.calculation_params as Record<string, unknown>
      expect(params.hours_worked_from_calendar).toEqual({ [SRE]: 24 })
      expect(timWarnings(await calculate(db))).toEqual([])
    })

    it('says nothing about a run calculated before the record existed, unless the row was never calculated', async () => {
      // The previous calculation stored 26 h from the calendar, but its
      // snapshot has no record of it; a day was corrected to 4 h since.
      const seed = scenario({ hoursWorked: 26, workedDays: [['2026-12-07', 20], ['2026-12-08', 4]] })
      seed.salary_runs[0]!.calculation_params = { configYear: 2026 }
      seed.salary_run_employees[0]!.tax_table_year = 2026
      expect(timWarnings(await calculate(createPayrollFakeDb(seed)))).toEqual([])

      // A row added since then holds a total nobody calculated yet.
      seed.salary_run_employees[0]!.tax_table_year = null
      const named = timWarnings(await calculate(createPayrollFakeDb(seed)))
      expect(named).toHaveLength(1)
      expect(named[0]!.sv).toContain('Tim Testsson (24 tim i kalendern, 26 tim angivna)')
    })

    it('names no replaced total when the calendar is emptied and filled again', async () => {
      const db = createPayrollFakeDb(scenario({ workedDays: [['2026-12-07', 8], ['2026-12-08', 6]] }))
      expect(timWarnings(await calculate(db))).toEqual([])

      // The days move out of the window: the calendar's 14 h were no total,
      // so they are cleared and named as no longer paid
      // (run-calculation-calendar-hours-gone.test.ts), not as replaced.
      db.edit('salary_worked_days', 'wd-emp-tim-2026-12-07', { work_date: '2026-11-07' })
      db.edit('salary_worked_days', 'wd-emp-tim-2026-12-08', { work_date: '2026-11-08' })
      const emptied = timWarnings(await calculate(db))
      expect(emptied.map(({ sv }) => sv)).toEqual([expect.stringContaining('betalas inte: Tim Testsson (14 tim)')])
      expect(rosterOf(db).hours_worked).toBeNull()
      expect(rosterOf(db).gross_salary).toBe(0)

      const { error } = await db.supabase.from('salary_worked_days').insert(worked(H, 'emp-tim', [['2026-12-10', 10, null, null]]))
      expect(error).toBeNull()
      expect(timWarnings(await calculate(db))).toEqual([])
      expect(rosterOf(db).hours_worked).toBe(10)
    })

    it('says nothing when the employee was paid monthly for a calculation in between', async () => {
      const db = createPayrollFakeDb(scenario({ workedDays: [['2026-12-07', 8], ['2026-12-08', 6]] }))
      expect(timWarnings(await calculate(db))).toEqual([])

      db.edit('employees', 'emp-tim', { salary_type: 'monthly', monthly_salary: 30000 })
      expect(timWarnings(await calculate(db))).toEqual([])
      expect(rosterOf(db).hours_worked).toBe(14)

      db.edit('employees', 'emp-tim', { salary_type: 'hourly', monthly_salary: 0 })
      const { error } = await db.supabase.from('salary_worked_days').insert(worked(H, 'emp-tim', [['2026-12-09', 4, null, null]]))
      expect(error).toBeNull()
      expect(timWarnings(await calculate(db))).toEqual([])
      expect(rosterOf(db).hours_worked).toBe(18)
    })

    it('says nothing when the total equals the calendar', async () => {
      const db = createPayrollFakeDb(scenario({ hoursWorked: 8, workedDays: [['2026-12-07', 8]] }))
      expect(timWarnings(await calculate(db))).toEqual([])
    })

    it('says nothing when the calendar changes after a calculation (the stored hours are its own sum)', async () => {
      const db = createPayrollFakeDb(scenario({ workedDays: [['2026-12-07', 20], ['2026-12-08', 6]] }))
      expect(timWarnings(await calculate(db))).toEqual([])
      expect(rosterOf(db).hours_worked).toBe(26)

      // A day corrected in the calendar clears the calculation
      // (invalidate-calculation.ts); hours_worked still holds the old sum.
      db.edit('salary_worked_days', 'wd-emp-tim-2026-12-08', { hours: 4 })
      db.edit('salary_run_employees', SRE, { calculation_breakdown: null })

      const result = await calculate(db)
      expect(rosterOf(db).hours_worked).toBe(24)
      expect(timWarnings(result)).toEqual([])
    })
  })
})
