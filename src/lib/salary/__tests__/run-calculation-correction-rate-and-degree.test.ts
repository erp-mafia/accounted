/**
 * A correction of a paid month after the employee's hourly rate or employment
 * degree changed for a later one.
 *
 * The calculation of an ordinary run saves the hourly rate and degree it
 * priced on the payslip (priced_hourly_rate, priced_employment_degree). A
 * correction copies the paid payslip with them (correct-run.ts) and prices
 * from them (line-item-roles.ts pricedRateAndDegree), so its AGI replaces the
 * month with the pay the month had. A payslip calculated before the figures
 * were saved has none: its correction prices the employee's today, as before,
 * and the calculation says so in Swedish and English.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createLogger } from '@/lib/logger'
import { clearTaxTableCache } from '../tax-tables'
import { createPayrollFakeDb, type PayrollFakeDbOptions, type Row } from './payroll-fake-db'
import { draftRun, employee, line, PAYROLL_CONFIG_2026, rosterRow, skatteverketFetch } from './payroll-fixtures'
import { runSalaryCalculation } from '../run-calculation'
import { correctSalaryRun } from '../correct-run'

// The correction's own side effects outside the payroll tables.
vi.mock('@/lib/salary/payslips/links', () => ({ revokeLinksForRun: vi.fn(async () => {}) }))
vi.mock('@/lib/salary/vacation-ledger', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/salary/vacation-ledger')>()),
  syncVacationLedgerForEmployees: vi.fn(async () => ({ ok: true })),
}))

const C = 'company-correction-rate-degree'
const MARCH = 'run-2026-03'
const MAY = 'run-2026-05'

const MARCH_WINDOW = {
  period_year: 2026,
  period_month: 3,
  payment_date: '2026-03-25',
  deviation_period_start: '2026-03-01',
  deviation_period_end: '2026-03-31',
}

const BASE_TABLES: Record<string, Row[]> = {
  salary_payroll_config: [PAYROLL_CONFIG_2026],
  company_settings: [{ company_id: C, salary_net_rounding: false, salary_calculation_policy: {} }],
  employee_opening_balances: [],
  salary_absence_days: [],
  shift_premium_rules: [],
  employee_benefits: [],
  employee_recurring_lines: [],
  salary_pay_types: [],
  salary_pay_inputs: [],
}

type Db = ReturnType<typeof createPayrollFakeDb>

function workedDay(date: string, hours: number): Row {
  return { id: `wd-${date}`, company_id: C, employee_id: 'emp-anna', work_date: date, hours, start_time: null, end_time: null, carried_to_run_id: null }
}

function calculate(db: Db, salaryRunId: string) {
  return runSalaryCalculation({
    supabase: db.supabase,
    companyId: C,
    salaryRunId,
    log: createLogger('test/run-calculation-correction-rate-and-degree'),
    requestId: 'req_correction_rate_degree',
  })
}

/** March is calculated as Anna is paid then and booked. */
async function paidMarch(today: Row, firstLine: Row, workedDays: Row[] = [], options?: PayrollFakeDbOptions) {
  const emp = employee(C, 'emp-anna', { first_name: 'Anna', ...today })
  const sre = rosterRow(C, MARCH, emp)
  const db = createPayrollFakeDb(
    {
      ...BASE_TABLES,
      salary_runs: [draftRun(C, MARCH, MARCH_WINDOW)],
      employees: [emp],
      salary_run_employees: [sre],
      salary_line_items: [line(C, sre.id as string, 'li-base', firstLine)],
      salary_worked_days: workedDays,
    },
    options,
  )
  const march = await calculate(db, MARCH)
  if (!march.ok) throw new Error(`March refused: ${JSON.stringify(march)}`)
  db.edit('salary_runs', MARCH, { status: 'booked' })
  return db
}

/** March corrected through the real copy (no verifikat here to reverse) and calculated. */
async function correctMarch(db: Db) {
  const corrected = await correctSalaryRun(db.supabase, { companyId: C, userId: 'user-1', runId: MARCH })
  if (!corrected.ok) throw new Error(`correction refused: ${corrected.code}`)
  // The status column's default, which the in-memory table does not apply.
  db.edit('salary_runs', corrected.correctionRun.id, { status: 'draft' })
  const result = await calculate(db, corrected.correctionRun.id)
  if (!result.ok) throw new Error(`correction calculation refused: ${JSON.stringify(result)}`)
  return { runId: corrected.correctionRun.id, result }
}

function payslipOf(db: Db, runId: string) {
  return db.rows('salary_run_employees').find((r) => r.salary_run_id === runId)!
}

function declared(db: Db, runId: string) {
  const row = payslipOf(db, runId)
  return {
    salary_type: row.salary_type,
    gross_salary: row.gross_salary,
    taxable_income: row.taxable_income,
    tax_withheld: row.tax_withheld,
    avgifter_basis: row.avgifter_basis,
    avgifter_amount: row.avgifter_amount,
    net_salary: row.net_salary,
  }
}

/** The warnings about figures from the employee's today, with their English at the same place. */
function fromTodayWarnings(result: { warnings: string[]; warningsEn?: string[] }) {
  return result.warnings
    .map((sv, index) => ({ sv, en: result.warningsEn?.[index] }))
    .filter(({ sv }) => sv.startsWith('Timlön och sysselsättningsgrad'))
}

const HOURLY = { salary_type: 'hourly', monthly_salary: 0, hourly_rate: 200 }
const TIMLON = { item_type: 'hourly_salary', description: 'Timlön', quantity: null, unit_price: 200, amount: 0 }
const MARCH_DAYS = [workedDay('2026-03-02', 8), workedDay('2026-03-03', 8)]
const GRUNDLON = { item_type: 'monthly_salary', description: 'Grundlön', amount: 30000 }

describe('a correction prices the hourly rate and employment degree its month was paid on', () => {
  beforeEach(() => {
    clearTaxTableCache()
    vi.stubGlobal('fetch', vi.fn(skatteverketFetch))
  })
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('saves what an ordinary run priced on the payslip', async () => {
    const db = await paidMarch(HOURLY, TIMLON, MARCH_DAYS)
    expect(payslipOf(db, MARCH)).toMatchObject({ priced_hourly_rate: 200, priced_employment_degree: 100, gross_salary: 3200 })
  })

  it('a month paid at 200 kr an hour declares what was paid after a raise to 250 kr', async () => {
    const db = await paidMarch(HOURLY, TIMLON, MARCH_DAYS)
    db.edit('employees', 'emp-anna', { hourly_rate: 250 })
    const correction = await correctMarch(db)

    expect(declared(db, MARCH)).toMatchObject({ gross_salary: 3200 })
    expect(declared(db, correction.runId)).toEqual(declared(db, MARCH))
    expect(fromTodayWarnings(correction.result)).toEqual([])
    // The Timlön row shows the rate the month was paid at.
    const timlon = db.rows('salary_line_items').find((li) => li.salary_run_employee_id === payslipOf(db, correction.runId).id && li.item_type === 'hourly_salary')
    expect(timlon).toMatchObject({ quantity: 16, unit_price: 200, amount: 3200 })
  })

  it('a month paid at full time declares what was paid after a move to 50 %', async () => {
    const db = await paidMarch({ monthly_salary: 30000 }, GRUNDLON)
    db.edit('employees', 'emp-anna', { employment_degree: 50, hours_per_week: 20 })
    const correction = await correctMarch(db)

    expect(declared(db, MARCH)).toMatchObject({ gross_salary: 30000 })
    expect(declared(db, correction.runId)).toEqual(declared(db, MARCH))
    expect(fromTodayWarnings(correction.result)).toEqual([])
  })

  it("copies the paid payslip's saved figures onto the correction", async () => {
    const db = await paidMarch(HOURLY, TIMLON, MARCH_DAYS)
    db.edit('employees', 'emp-anna', { hourly_rate: 250, employment_degree: 80 })
    const correction = await correctMarch(db)

    expect(payslipOf(db, correction.runId)).toMatchObject({ priced_hourly_rate: 200, priced_employment_degree: 100 })
  })

  it("prices a payslip calculated before the figures were saved on the employee's today, and says so in Swedish and English", async () => {
    const db = await paidMarch(HOURLY, TIMLON, MARCH_DAYS)
    // March as calculated before the figures were kept.
    db.edit('salary_run_employees', payslipOf(db, MARCH).id as string, { priced_hourly_rate: null, priced_employment_degree: null })
    db.edit('employees', 'emp-anna', { hourly_rate: 250 })
    const correction = await correctMarch(db)

    expect(declared(db, correction.runId)).toMatchObject({ gross_salary: 4000 })
    const warnings = fromTodayWarnings(correction.result)
    expect(warnings).toHaveLength(1)
    expect(warnings[0].sv).toContain('Anna Testsson')
    expect(warnings[0].en).toMatch(/^The hourly rate and employment degree come from the employee's details today/)
    expect(warnings[0].en).toContain('Anna Testsson')
    // Nothing is saved for it, so the next calculation still reads today's and says so.
    expect(payslipOf(db, correction.runId)).toMatchObject({ priced_hourly_rate: null, priced_employment_degree: null })
    const again = await calculate(db, correction.runId)
    if (!again.ok) throw new Error('second calculation refused')
    expect(fromTodayWarnings(again)).toHaveLength(1)
  })

  it("an ordinary draft prices the employee's today and saves it", async () => {
    const emp = employee(C, 'emp-anna', { first_name: 'Anna', ...HOURLY, hourly_rate: 250 })
    const sre = rosterRow(C, MAY, emp, { priced_hourly_rate: 200, priced_employment_degree: 100 })
    const db = createPayrollFakeDb({
      ...BASE_TABLES,
      salary_runs: [
        draftRun(C, MAY, { period_year: 2026, period_month: 5, payment_date: '2026-05-25', deviation_period_start: '2026-05-01', deviation_period_end: '2026-05-31' }),
      ],
      employees: [emp],
      salary_run_employees: [sre],
      salary_line_items: [line(C, sre.id as string, 'li-base', { ...TIMLON, unit_price: 250 })],
      salary_worked_days: [workedDay('2026-05-04', 8), workedDay('2026-05-05', 8)],
    })
    const result = await calculate(db, MAY)
    if (!result.ok) throw new Error('May refused')

    expect(payslipOf(db, MAY)).toMatchObject({ gross_salary: 4000, priced_hourly_rate: 250, priced_employment_degree: 100 })
    expect(fromTodayWarnings(result)).toEqual([])
  })

  it('still calculates before the migration that adds the columns: the row is saved without them, and with the columns the database has', async () => {
    // PostgREST names the first column it does not know, one per refusal.
    const beforeTheMigration: PayrollFakeDbOptions = {
      failOn: ({ table, values }) => {
        if (table !== 'salary_run_employees') return false
        const unknown = ['priced_hourly_rate', 'priced_employment_degree'].find((column) =>
          [values ?? []].flat().some((row) => column in row),
        )
        return unknown
          ? { code: 'PGRST204', message: `Could not find the '${unknown}' column of 'salary_run_employees' in the schema cache` }
          : false
      },
    }
    const db = await paidMarch(HOURLY, TIMLON, MARCH_DAYS, beforeTheMigration)

    // The calendar's sum keeps its mark (entered-hours-warnings.ts): only the unknown columns are left out.
    expect(payslipOf(db, MARCH)).toMatchObject({ gross_salary: 3200, hours_worked: 16, hours_worked_from_calendar: true })
    expect(payslipOf(db, MARCH).priced_employment_degree).toBeUndefined()
  })
})
