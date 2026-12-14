/**
 * A correction (Korrigera lönekörning) of a month that was paid, calculated
 * after the employee moved between monthly and hourly pay.
 *
 * The correction replaces the paid run for the same month: its payslips are
 * copied from the paid ones (correct-run.ts), the pay type they were priced
 * on included, and its AGI replaces the month's individuppgifter. A switch
 * of pay type made for a later month is not how that month was paid, so the
 * correction prices the copied payslip's own pay type. An ordinary draft
 * still follows the employee's pay type today (run-calculation-pay-type-switch).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createLogger } from '@/lib/logger'
import { clearTaxTableCache } from '../tax-tables'
import { createPayrollFakeDb, type Row } from './payroll-fake-db'
import { draftRun, employee, line, PAYROLL_CONFIG_2026, rosterRow, skatteverketFetch } from './payroll-fixtures'
import { runSalaryCalculation } from '../run-calculation'
import { correctSalaryRun } from '../correct-run'
import { loadRunReview } from '../run-review'
import { createPayslipLine, updatePayslipLine } from '../payslip-lines'

// The correction's own side effects outside the payroll tables.
vi.mock('@/lib/salary/payslips/links', () => ({ revokeLinksForRun: vi.fn(async () => {}) }))
vi.mock('@/lib/salary/vacation-ledger', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/salary/vacation-ledger')>()),
  syncVacationLedgerForEmployees: vi.fn(async () => ({ ok: true })),
}))

const C = 'company-correction-pay-type'
const MARCH = 'run-2026-03'
const MARCH_CORRECTION = 'run-2026-03-correction'
const MAY = 'run-2026-05'

const MARCH_WINDOW = {
  period_year: 2026,
  period_month: 3,
  payment_date: '2026-03-25',
  deviation_period_start: '2026-03-01',
  deviation_period_end: '2026-03-31',
}

/** The tables a calculation reads, empty but for the year's rates and the company's settings. */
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
  // What the Kontroll reads besides the run (run-review.ts).
  employee_absence_requests: [],
  employee_worked_hours_reports: [],
  employee_pay_input_reports: [],
  salary_payslip_checks: [],
}

function workedDay(date: string, hours: number): Row {
  return {
    id: `wd-${date}`,
    company_id: C,
    employee_id: 'emp-anna',
    work_date: date,
    hours,
    start_time: null,
    end_time: null,
    carried_to_run_id: null,
  }
}

/**
 * March was paid and is corrected: the paid run is 'corrected' and its
 * correction is a draft holding the payslip copied from it. `paid` is that
 * payslip's pay type and figures; `today` is the employee as the card reads
 * now. `calculate` picks the run the test calculates: the correction, or an
 * ordinary May draft whose row was added before the switch.
 */
function scenario(opts: {
  paid: { salary_type: 'monthly' | 'hourly'; monthly_salary: number; hours_worked: number | null; line: Row }
  today: Row
  workedDays?: Row[]
  calculate?: 'correction' | 'ordinary'
}) {
  const emp = employee(C, 'emp-anna', { first_name: 'Anna', ...opts.today })
  const runId = opts.calculate === 'ordinary' ? MAY : MARCH_CORRECTION
  const paidRow = rosterRow(C, MARCH, emp, {
    salary_type: opts.paid.salary_type,
    monthly_salary: opts.paid.monthly_salary,
    hours_worked: opts.paid.hours_worked,
    calculation_breakdown: { steps: [] },
  })
  const row = rosterRow(C, runId, emp, {
    salary_type: opts.paid.salary_type,
    monthly_salary: opts.paid.monthly_salary,
    hours_worked: opts.paid.hours_worked,
  })
  const runs =
    opts.calculate === 'ordinary'
      ? [draftRun(C, MAY, { period_year: 2026, period_month: 5, payment_date: '2026-05-25', deviation_period_start: '2026-05-01', deviation_period_end: '2026-05-31' })]
      : [
          draftRun(C, MARCH, { ...MARCH_WINDOW, status: 'corrected' }),
          draftRun(C, MARCH_CORRECTION, { ...MARCH_WINDOW, is_correction: true, corrects_run_id: MARCH }),
        ]
  return {
    runId,
    sreId: row.id as string,
    seed: {
      ...BASE_TABLES,
      salary_runs: runs,
      employees: [emp],
      salary_run_employees: opts.calculate === 'ordinary' ? [row] : [paidRow, row],
      salary_line_items: [
        line(C, paidRow.id as string, 'li-paid-base', opts.paid.line),
        line(C, row.id as string, 'li-base', opts.paid.line),
      ],
      salary_worked_days: opts.workedDays ?? [],
    },
  }
}

function calculateRun(db: ReturnType<typeof createPayrollFakeDb>, salaryRunId: string) {
  return runSalaryCalculation({
    supabase: db.supabase,
    companyId: C,
    salaryRunId,
    log: createLogger('test/run-calculation-correction-pay-type'),
    requestId: 'req_correction_pay_type',
  })
}

async function calculate(s: ReturnType<typeof scenario>) {
  const db = createPayrollFakeDb(s.seed)
  const result = await calculateRun(db, s.runId)
  const sre = db.rows('salary_run_employees').find((row) => row.id === s.sreId)!
  const lines = db
    .rows('salary_line_items')
    .filter((li) => li.salary_run_employee_id === s.sreId)
    .map(({ item_type, description, quantity, unit_price, amount }) => ({ item_type, description, quantity, unit_price, amount }))
  return { result, sre, lines }
}

/** March paid monthly, 30 000 kr; Anna is paid by the hour now, 200 kr. */
const paidMonthly = {
  paid: {
    salary_type: 'monthly' as const,
    monthly_salary: 30000,
    hours_worked: null,
    line: { item_type: 'monthly_salary', description: 'Grundlön', amount: 30000 },
  },
  today: { salary_type: 'hourly', monthly_salary: 30000, hourly_rate: 200 },
}

/** March paid by the hour, 16 h x 200 kr from the calendar; Anna is paid monthly now, 35 000 kr. */
const paidHourly = {
  paid: {
    salary_type: 'hourly' as const,
    monthly_salary: 0,
    hours_worked: 16,
    line: { item_type: 'hourly_salary', description: 'Timlön', quantity: 16, unit_price: 200, amount: 3200 },
  },
  today: { salary_type: 'monthly', monthly_salary: 35000, hourly_rate: 200 },
  workedDays: [workedDay('2026-03-02', 8), workedDay('2026-03-03', 8)],
}

describe('runSalaryCalculation: a correction prices the pay type the corrected month was paid on', () => {
  beforeEach(() => {
    clearTaxTableCache()
    vi.stubGlobal('fetch', vi.fn(skatteverketFetch))
  })
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('a month paid monthly keeps its Grundlön when the employee is paid by the hour now', async () => {
    const { result, sre, lines } = await calculate(scenario(paidMonthly))

    expect(result.ok).toBe(true)
    expect(sre).toMatchObject({ salary_type: 'monthly', monthly_salary: 30000, gross_salary: 30000 })
    expect(lines).toEqual([expect.objectContaining({ item_type: 'monthly_salary', description: 'Grundlön', amount: 30000 })])
  })

  it('a month paid by the hour keeps its Timlön when the employee is paid monthly now', async () => {
    const { result, sre, lines } = await calculate(scenario(paidHourly))

    expect(result.ok).toBe(true)
    expect(sre).toMatchObject({ salary_type: 'hourly', hours_worked: 16, gross_salary: 3200 })
    expect(lines).toEqual([expect.objectContaining({ item_type: 'hourly_salary', quantity: 16, unit_price: 200, amount: 3200 })])
  })

  it('an ordinary draft still moves to the pay type the employee has today', async () => {
    const { result, sre } = await calculate(scenario({ ...paidHourly, workedDays: [], calculate: 'ordinary' }))

    expect(result.ok).toBe(true)
    expect(sre).toMatchObject({ salary_type: 'monthly', monthly_salary: 35000, gross_salary: 35000 })
  })

  it('the correction of an unchanged month, made after the move to hourly pay, declares what the paid run declared', async () => {
    // March is calculated while Anna is paid monthly, then booked.
    const emp = employee(C, 'emp-anna', { first_name: 'Anna', monthly_salary: 30000 })
    const sre = rosterRow(C, MARCH, emp)
    const db = createPayrollFakeDb({
      ...BASE_TABLES,
      salary_runs: [draftRun(C, MARCH, MARCH_WINDOW)],
      employees: [emp],
      salary_run_employees: [sre],
      salary_line_items: [line(C, sre.id as string, 'li-base', { item_type: 'monthly_salary', description: 'Grundlön', amount: 30000 })],
      salary_worked_days: [],
    })
    expect((await calculateRun(db, MARCH)).ok).toBe(true)
    db.edit('salary_runs', MARCH, { status: 'booked' })

    // From May she is paid by the hour; March is then corrected through the
    // real copy (no verifikat here to reverse) and calculated again.
    db.edit('employees', 'emp-anna', { salary_type: 'hourly', hourly_rate: 200 })
    const corrected = await correctSalaryRun(db.supabase, { companyId: C, userId: 'user-1', runId: MARCH })
    if (!corrected.ok) throw new Error(`correction refused: ${corrected.code}`)
    // The status column's default, which the in-memory table does not apply.
    db.edit('salary_runs', corrected.correctionRun.id, { status: 'draft' })
    const result = await calculateRun(db, corrected.correctionRun.id)
    expect(result.ok).toBe(true)

    const declared = (runId: string) => {
      const row = db.rows('salary_run_employees').find((r) => r.salary_run_id === runId)!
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
    expect(declared(MARCH)).toMatchObject({ salary_type: 'monthly', gross_salary: 30000 })
    expect(declared(corrected.correctionRun.id)).toEqual(declared(MARCH))
  })
})

/**
 * The doors that judge a draft payslip by its pay type read the one the
 * calculation prices (pricedPayType): on a correction the payslip's own. The
 * Kontroll before approval and the line commands judged a correction by the
 * employee's pay type today.
 */
describe('a correction is judged on the pay type it is priced on, whatever the employee has today', () => {
  beforeEach(() => {
    clearTaxTableCache()
    vi.stubGlobal('fetch', vi.fn(skatteverketFetch))
  })
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  /** The correction calculated, and its Kontroll for Anna. */
  async function reviewed(s: ReturnType<typeof scenario>) {
    const db = createPayrollFakeDb(s.seed)
    const result = await calculateRun(db, s.runId)
    if (!result.ok) throw new Error(`calculation refused: ${JSON.stringify(result)}`)
    const review = await loadRunReview(db.supabase, C, s.runId)
    const anna = review!.employees[0]
    return { gross: anna.gross, reasons: anna.reasons, warnings: anna.warnings }
  }

  it('the Kontroll of a month paid monthly reads as it did before the employee moved to hourly pay', async () => {
    const today = await reviewed(scenario(paidMonthly))
    const unchanged = await reviewed(scenario({ ...paidMonthly, today: { ...paidMonthly.today, salary_type: 'monthly' } }))

    expect(today.gross).toBe(30000)
    expect(today.warnings).not.toContainEqual(expect.objectContaining({ code: 'hourly_no_hours' }))
    expect(today).toEqual(unchanged)
  })

  it('the Kontroll of a month paid by the hour still names its hours after the move to monthly pay', async () => {
    const today = await reviewed(scenario(paidHourly))
    const unchanged = await reviewed(scenario({ ...paidHourly, today: { ...paidHourly.today, salary_type: 'hourly' } }))

    expect(today.gross).toBe(3200)
    expect(today.reasons).toContainEqual({ code: 'worked_hours', hours: 16 })
    expect(today).toEqual(unchanged)
  })

  it('takes a Timlön row on top of a month paid monthly, and the correction pays it, after the move to hourly pay', async () => {
    const s = scenario(paidMonthly)
    const db = createPayrollFakeDb(s.seed)
    const added = await createPayslipLine(db.supabase, {
      companyId: C,
      salaryRunId: s.runId,
      target: { employeeId: 'emp-anna' },
      input: { item_type: 'hourly_salary', description: 'Mertid', quantity: 5, unit_price: 200, amount: 1000, sort_order: 10 },
    })
    expect(added.ok).toBe(true)
    // The month's own base type is still refused: Step 1 prices it.
    const ownBase = await createPayslipLine(db.supabase, {
      companyId: C,
      salaryRunId: s.runId,
      target: { employeeId: 'emp-anna' },
      input: { item_type: 'monthly_salary', description: 'Grundlön', amount: 1000, sort_order: 10 },
      dryRun: true,
    })
    expect(ownBase).toMatchObject({ ok: false, code: 'VALIDATION_ERROR', details: { field: 'item_type' } })
    // A retype through the line command is judged the same way.
    const bonus = await createPayslipLine(db.supabase, {
      companyId: C,
      salaryRunId: s.runId,
      target: { employeeId: 'emp-anna' },
      input: { item_type: 'bonus', description: 'Bonus', amount: 500, sort_order: 20 },
    })
    if (!bonus.ok) throw new Error(`bonus refused: ${bonus.code}`)
    const retype = (item_type: 'monthly_salary' | 'hourly_salary') =>
      updatePayslipLine(db.supabase, { companyId: C, salaryRunId: s.runId, lineId: bonus.data.id as string, patch: { item_type }, dryRun: true })
    expect(await retype('monthly_salary')).toMatchObject({ ok: false, code: 'VALIDATION_ERROR', details: { field: 'item_type' } })
    expect((await retype('hourly_salary')).ok).toBe(true)

    const result = await calculateRun(db, s.runId)
    expect(result.ok).toBe(true)
    expect(db.rows('salary_run_employees').find((row) => row.id === s.sreId)).toMatchObject({ salary_type: 'monthly', gross_salary: 31500 })
  })
})
