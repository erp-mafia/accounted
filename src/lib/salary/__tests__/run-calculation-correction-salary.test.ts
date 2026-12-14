/**
 * A salary saved on the employee card while a correction of a paid month is
 * open.
 *
 * A correction (Korrigera lönekörning) copies the paid payslips with the
 * monthly salary each was paid (correct-run.ts) and its AGI replaces the
 * month's individuppgifter. The card's salary follows into an ordinary draft
 * that still starts from the old one (followEmployeeSalaryInDraftRuns),
 * but a raise saved since is how the employee is paid from a later month, as
 * a move to the other pay type is (line-item-roles.ts pricedPayType): the
 * correction keeps the salary its month was paid, and a different one for
 * that month is set on the correction itself.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createLogger } from '@/lib/logger'
import { clearTaxTableCache } from '../tax-tables'
import { createPayrollFakeDb, type Row } from './payroll-fake-db'
import { draftRun, employee, line, PAYROLL_CONFIG_2026, rosterRow, skatteverketFetch } from './payroll-fixtures'
import { runSalaryCalculation } from '../run-calculation'
import { correctSalaryRun } from '../correct-run'
import { updateEmployee } from '../employee-commands'

// The correction's own side effects outside the payroll tables.
vi.mock('@/lib/salary/payslips/links', () => ({ revokeLinksForRun: vi.fn(async () => {}) }))
vi.mock('@/lib/salary/vacation-ledger', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/salary/vacation-ledger')>()),
  syncVacationLedgerForEmployees: vi.fn(async () => ({ ok: true })),
}))

const C = 'company-correction-salary'
const MARCH = 'run-2026-03'
const MAY = 'run-2026-05'

const MARCH_WINDOW = {
  period_year: 2026,
  period_month: 3,
  payment_date: '2026-03-25',
  deviation_period_start: '2026-03-01',
  deviation_period_end: '2026-03-31',
}
const MAY_WINDOW = {
  period_year: 2026,
  period_month: 5,
  payment_date: '2026-05-25',
  deviation_period_start: '2026-05-01',
  deviation_period_end: '2026-05-31',
}

const BASE_TABLES: Record<string, Row[]> = {
  salary_payroll_config: [PAYROLL_CONFIG_2026],
  company_settings: [{ company_id: C, salary_net_rounding: false, salary_calculation_policy: {} }],
  employee_opening_balances: [],
  salary_absence_days: [],
  salary_worked_days: [],
  shift_premium_rules: [],
  employee_benefits: [],
  employee_recurring_lines: [],
  salary_pay_types: [],
  salary_pay_inputs: [],
}

function calculateRun(db: ReturnType<typeof createPayrollFakeDb>, salaryRunId: string) {
  return runSalaryCalculation({
    supabase: db.supabase,
    companyId: C,
    salaryRunId,
    log: createLogger('test/run-calculation-correction-salary'),
    requestId: 'req_correction_salary',
  })
}

function declared(db: ReturnType<typeof createPayrollFakeDb>, runId: string) {
  const row = db.rows('salary_run_employees').find((r) => r.salary_run_id === runId)!
  return {
    salary_type: row.salary_type,
    monthly_salary: row.monthly_salary,
    gross_salary: row.gross_salary,
    taxable_income: row.taxable_income,
    tax_withheld: row.tax_withheld,
    avgifter_basis: row.avgifter_basis,
    avgifter_amount: row.avgifter_amount,
    net_salary: row.net_salary,
  }
}

describe('a salary saved on the employee card while a correction is open', () => {
  beforeEach(() => {
    clearTaxTableCache()
    vi.stubGlobal('fetch', vi.fn(skatteverketFetch))
  })
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('leaves the corrected month as it was paid, and still follows into an ordinary draft', async () => {
    // March is calculated at 30 000 kr a month and booked; May is a draft
    // made at the same salary.
    const emp = employee(C, 'emp-anna', { first_name: 'Anna', monthly_salary: 30000 })
    const march = rosterRow(C, MARCH, emp)
    const may = rosterRow(C, MAY, emp)
    const db = createPayrollFakeDb({
      ...BASE_TABLES,
      salary_runs: [draftRun(C, MARCH, MARCH_WINDOW), draftRun(C, MAY, MAY_WINDOW)],
      employees: [emp],
      salary_run_employees: [march, may],
      salary_line_items: [
        line(C, march.id as string, 'li-march', { item_type: 'monthly_salary', description: 'Grundlön', amount: 30000 }),
        line(C, may.id as string, 'li-may', { item_type: 'monthly_salary', description: 'Grundlön', amount: 30000 }),
      ],
    })
    expect((await calculateRun(db, MARCH)).ok).toBe(true)
    db.edit('salary_runs', MARCH, { status: 'booked' })

    // March is corrected through the real copy (no verifikat here to reverse).
    const corrected = await correctSalaryRun(db.supabase, { companyId: C, userId: 'user-1', runId: MARCH })
    if (!corrected.ok) throw new Error(`correction refused: ${corrected.code}`)
    // The status column's default, which the in-memory table does not apply.
    db.edit('salary_runs', corrected.correctionRun.id, { status: 'draft' })

    // From May she earns 35 000 kr, saved on the employee card.
    const saved = await updateEmployee(db.supabase, { companyId: C, employeeId: 'emp-anna', patch: { monthly_salary: 35000 } })
    expect(saved.ok).toBe(true)

    expect((await calculateRun(db, corrected.correctionRun.id)).ok).toBe(true)
    expect((await calculateRun(db, MAY)).ok).toBe(true)

    expect(declared(db, MARCH)).toMatchObject({ monthly_salary: 30000, gross_salary: 30000 })
    expect(declared(db, corrected.correctionRun.id)).toEqual(declared(db, MARCH))
    expect(declared(db, MAY)).toMatchObject({ monthly_salary: 35000, gross_salary: 35000 })
  })

  it('gives the same correction when the raise was saved before the correction was made', async () => {
    const emp = employee(C, 'emp-anna', { first_name: 'Anna', monthly_salary: 30000 })
    const march = rosterRow(C, MARCH, emp)
    const db = createPayrollFakeDb({
      ...BASE_TABLES,
      salary_runs: [draftRun(C, MARCH, MARCH_WINDOW)],
      employees: [emp],
      salary_run_employees: [march],
      salary_line_items: [line(C, march.id as string, 'li-march', { item_type: 'monthly_salary', description: 'Grundlön', amount: 30000 })],
    })
    expect((await calculateRun(db, MARCH)).ok).toBe(true)
    db.edit('salary_runs', MARCH, { status: 'booked' })

    const saved = await updateEmployee(db.supabase, { companyId: C, employeeId: 'emp-anna', patch: { monthly_salary: 35000 } })
    expect(saved.ok).toBe(true)
    const corrected = await correctSalaryRun(db.supabase, { companyId: C, userId: 'user-1', runId: MARCH })
    if (!corrected.ok) throw new Error(`correction refused: ${corrected.code}`)
    db.edit('salary_runs', corrected.correctionRun.id, { status: 'draft' })
    expect((await calculateRun(db, corrected.correctionRun.id)).ok).toBe(true)

    expect(declared(db, corrected.correctionRun.id)).toEqual(declared(db, MARCH))
  })
})
