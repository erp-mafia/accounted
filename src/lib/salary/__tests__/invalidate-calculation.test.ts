/**
 * One rule behind every door: a write that changes an input the engine reads
 * leaves the run stale, so approval and booking refuse figures the engine did
 * not produce for the current inputs (calculation-state.ts).
 *
 * The first calculation below prints a 10 000 kr bonus that the voucher never
 * pays when the line door forgets this: 7210 stays at 40 000.
 */
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createLogger } from '@/lib/logger'
import { upsertAbsenceDay, upsertAbsenceRange, deleteAbsenceRange } from '../absence'
import { runCalculationState, rosterRowsWithoutCalculation } from '../calculation-state'
import { createEmployeeBenefit, deleteEmployeeBenefit, updateEmployeeBenefit } from '../employee-benefits'
import { updateEmployee } from '../employee-commands'
import {
  createEmployeeRecurringLine,
  deleteEmployeeRecurringLine,
  updateEmployeeRecurringLine,
} from '../employee-recurring-lines'
import { addOpenExpenseClaimsToPayslip } from '../expense-claim-lines'
import { changesCalculationInput } from '../invalidate-calculation'
import { setOpeningBalancesBulk } from '../opening-balances'
import { deletePayInputs, upsertPayInputs } from '../pay-inputs'
import { updateSalaryPayType } from '../pay-types'
import { createPayslipLine, deletePayslipLine, updatePayslipLine } from '../payslip-lines'
import { runSalaryCalculation } from '../run-calculation'
import { addEmployeeToRun, removeEmployeeFromRun, setRunEmployeeSalary } from '../run-employees'
import { revertSalaryRunToDraft } from '../run-status-recall'
import { buildSalaryRunEntryLines, salaryRunDataFromRows, type SalaryRosterRow } from '../salary-entries'
import { createShiftPremiumRule, deleteShiftPremiumRule, updateShiftPremiumRule } from '../shift-premium-rules'
import { clearTaxTableCache } from '../tax-tables'
import { updateDraftSalaryRun } from '../update-run'
import { deleteWorkedDaysRange, replaceWorkedDay, upsertWorkedDays } from '../worked-days'
import { createPayrollFakeDb, type Row } from './payroll-fake-db'
import { PAYROLL_CONFIG_2026, draftRun, employee, line, rosterRow, skatteverketFetch } from './payroll-fixtures'

vi.mock('../personnummer', async (original) => ({
  ...(await original<typeof import('../personnummer')>()),
  decryptPersonnummer: () => '198504120000',
}))

const C = 'company-1'
const RUN = 'run-sep'
const APPROVED = 'run-aug'
const CALCULATED = { steps: [{ label: 'Bruttolön', formula: '', input: {}, output: 40000 }] }

const BENEFIT_INPUT = { benefit_type: 'other', description: 'Parkering', monthly_value: 500, valid_from: '2026-01-01' }
const RECURRING_INPUT = { item_type: 'gross_deduction_other', description: 'Cykel', amount: -500, valid_from: '2026-01-01' }
const RULE_INPUT = {
  name: 'OB kväll',
  day_of_week: [1, 2, 3, 4, 5],
  start_time: '18:00',
  end_time: '22:00',
  amount_form: 'percent_of_hourly',
  premium_percent: 50,
  valid_from: '2026-01-01',
  item_type: 'ob_weekday_evening',
  priority: 1,
  applies_to_all_employees: true,
  applies_to_employee_ids: [],
  is_active: true,
}

function seed() {
  const anna = employee(C, 'anna', { monthly_salary: 40000, personnummer: 'x', employee_number: 'A-17' })
  const bo = employee(C, 'bo', { monthly_salary: 30000, personnummer: 'x' })
  const calculated = (runId: string, emp: Row) =>
    rosterRow(C, runId, emp, { calculation_breakdown: CALCULATED, gross_salary: emp.monthly_salary })
  const annaOnRun = calculated(RUN, anna)
  return {
    salary_payroll_config: [PAYROLL_CONFIG_2026],
    company_settings: [{ company_id: C }],
    salary_runs: [
      draftRun(C, RUN, { period_year: 2026, period_month: 9, payment_date: '2026-09-25', calculation_params: {} }),
      draftRun(C, APPROVED, { status: 'approved', period_year: 2026, period_month: 8, payment_date: '2026-08-25', calculation_params: {} }),
    ],
    employees: [anna, bo],
    salary_run_employees: [annaOnRun, calculated(RUN, bo), calculated(APPROVED, anna)],
    salary_line_items: [
      line(C, annaOnRun.id as string, 'base', { item_type: 'monthly_salary', description: 'Grundlön', amount: 40000 }),
      line(C, annaOnRun.id as string, 'bonus', { item_type: 'bonus', description: 'Bonus', amount: 1000 }),
    ],
    salary_absence_days: [],
    salary_worked_days: [],
    employee_benefits: [{ id: 'benefit-1', company_id: C, employee_id: 'anna', ...BENEFIT_INPUT, valid_to: null, metadata: {}, is_active: true }],
    employee_recurring_lines: [{ id: 'recurring-1', company_id: C, employee_id: 'anna', ...RECURRING_INPUT, account_number: null, benefit_type: null, valid_to: null, metadata: {}, is_active: true }],
    employee_opening_balances: [],
    expense_claims: [{ id: 'claim-1', company_id: C, employee_id: 'anna', status: 'registered', description: 'Tåg', expense_date: '2026-09-02', amount_sek: 420, liability_account: '2820' }],
    shift_premium_rules: [{ id: 'rule-1', company_id: C, ...RULE_INPUT }],
    salary_pay_types: [
      { id: 'pt-ob1', company_id: C, code: 'OB1', name: 'OB kväll', item_type: 'other', account_number: null, default_unit_price: 38.5, is_active: true },
    ],
    salary_pay_inputs: [
      { id: 'pi-1', company_id: C, employee_id: 'anna', pay_type_id: 'pt-ob1', input_date: '2026-09-10', quantity: 5, unit_price: null, amount: null, description: null, dimensions: {}, source: 'planday', external_ref: '', carried_to_run_id: null },
    ],
  }
}

type Db = ReturnType<typeof createPayrollFakeDb>

const fresh = () => createPayrollFakeDb(seed())
const rosterOf = (db: Db, runId: string) =>
  db.rows('salary_run_employees').filter((row) => row.salary_run_id === runId)
const stateOf = (db: Db, runId: string) =>
  runCalculationState(
    db.rows('salary_runs').find((run) => run.id === runId) as never,
    rosterOf(db, runId) as never,
  )
const staleEmployees = (db: Db, runId: string) =>
  rosterRowsWithoutCalculation(rosterOf(db, runId)).map((row) => row.employee_id).sort()

type Door = [name: string, write: (db: Db) => PromiseLike<{ ok: boolean }>, expected: string[]]
const lineTarget = { companyId: C, salaryRunId: RUN }
const annaOnly = ['anna']
const everyone = ['anna', 'bo']

// Every write to an input the engine reads, by door module.
const DOORS: Door[] = [
  ['createPayslipLine', (db) => createPayslipLine(db.supabase, { ...lineTarget, target: { employeeId: 'anna' }, input: { item_type: 'bonus', description: 'Bonus', amount: 10000, sort_order: 0 } as never }), annaOnly],
  ['updatePayslipLine', (db) => updatePayslipLine(db.supabase, { ...lineTarget, lineId: 'bonus', patch: { amount: 12000 } }), annaOnly],
  ['deletePayslipLine', (db) => deletePayslipLine(db.supabase, { ...lineTarget, lineId: 'bonus' }), annaOnly],
  ['addOpenExpenseClaimsToPayslip', (db) => addOpenExpenseClaimsToPayslip(db.supabase, { ...lineTarget, employeeId: 'anna' }), annaOnly],
  ['setRunEmployeeSalary', (db) => setRunEmployeeSalary(db.supabase, { ...lineTarget, employeeId: 'anna', monthlySalary: 41000 }), annaOnly],
  ['updateDraftSalaryRun', (db) => updateDraftSalaryRun(db.supabase, { ...lineTarget, patch: { payment_date: '2026-09-26' } }), everyone],
  ['removeEmployeeFromRun', (db) => removeEmployeeFromRun(db.supabase, { ...lineTarget, employeeId: 'bo' }), annaOnly],
  ['upsertAbsenceDay', (db) => upsertAbsenceDay(db.supabase, { companyId: C, employeeId: 'anna', day: { absence_date: '2026-09-07', absence_type: 'sick', hours: 8 } }), annaOnly],
  ['upsertAbsenceRange', (db) => upsertAbsenceRange(db.supabase, { companyId: C, employeeId: 'anna', from: '2026-09-07', to: '2026-09-08', absenceType: 'sick', hoursPerDay: 8 }), annaOnly],
  ['deleteAbsenceRange', (db) => deleteAbsenceRange(db.supabase, { companyId: C, employeeId: 'anna', from: '2026-09-07', to: '2026-09-08' }), annaOnly],
  ['replaceWorkedDay', (db) => replaceWorkedDay(db.supabase, { companyId: C, employeeId: 'anna', day: { work_date: '2026-09-07', hours: 8 } }), annaOnly],
  ['upsertWorkedDays', (db) => upsertWorkedDays(db.supabase, { companyId: C, employeeId: 'anna', days: [{ work_date: '2026-09-07', hours: 8 }] }), annaOnly],
  ['deleteWorkedDaysRange', (db) => deleteWorkedDaysRange(db.supabase, { companyId: C, employeeId: 'anna', from: '2026-09-07', to: '2026-09-08' }), annaOnly],
  ['createEmployeeBenefit', (db) => createEmployeeBenefit(db.supabase, { companyId: C, employeeId: 'anna', userId: 'u', input: BENEFIT_INPUT as never }), annaOnly],
  ['updateEmployeeBenefit', (db) => updateEmployeeBenefit(db.supabase, { companyId: C, employeeId: 'anna', benefitId: 'benefit-1', patch: { monthly_value: 700 } as never }), annaOnly],
  ['deleteEmployeeBenefit', (db) => deleteEmployeeBenefit(db.supabase, { companyId: C, employeeId: 'anna', benefitId: 'benefit-1' }), annaOnly],
  ['createEmployeeRecurringLine', (db) => createEmployeeRecurringLine(db.supabase, { companyId: C, employeeId: 'anna', userId: 'u', input: RECURRING_INPUT as never }), annaOnly],
  ['updateEmployeeRecurringLine', (db) => updateEmployeeRecurringLine(db.supabase, { companyId: C, employeeId: 'anna', lineId: 'recurring-1', patch: { amount: -700 } as never }), annaOnly],
  ['deleteEmployeeRecurringLine', (db) => deleteEmployeeRecurringLine(db.supabase, { companyId: C, employeeId: 'anna', lineId: 'recurring-1' }), annaOnly],
  ['updateEmployee, the tax table', (db) => updateEmployee(db.supabase, { companyId: C, employeeId: 'anna', patch: { tax_table_number: 34 } }), annaOnly],
  ['updateEmployee, F-skatt', (db) => updateEmployee(db.supabase, { companyId: C, employeeId: 'anna', patch: { f_skatt_status: 'f_skatt' } }), annaOnly],
  ['updateEmployee, the vacation rule', (db) => updateEmployee(db.supabase, { companyId: C, employeeId: 'anna', patch: { vacation_rule: 'sammaloneregeln' } }), annaOnly],
  ['updateEmployee, the salary', (db) => updateEmployee(db.supabase, { companyId: C, employeeId: 'anna', patch: { monthly_salary: 41000 } }), annaOnly],
  ['updateEmployee, the regional support tick', (db) => updateEmployee(db.supabase, { companyId: C, employeeId: 'anna', patch: { regional_support: false } }), annaOnly],
  ['upsertPayInputs', (db) => upsertPayInputs(db.supabase, { companyId: C, request: { source: 'planday', rows: [{ employee_number: 'A-17', pay_type_code: 'OB1', date: '2026-09-14', quantity: 10 }] } }), annaOnly],
  ['deletePayInputs', (db) => deletePayInputs(db.supabase, { companyId: C, source: 'planday', from: '2026-09-01', to: '2026-09-30' }), annaOnly],
  ['setOpeningBalancesBulk', (db) => setOpeningBalancesBulk(db.supabase, { companyId: C, userId: 'u', items: [{ employee_id: 'anna', cutover_date: '2026-01-01', ytd_gross: 0, ytd_tax: 0, ytd_net: 0, vacation_paid_days_remaining: 0, vacation_days_taken_this_year: 0, vacation_saved_days_by_year: {}, opening_semester_liability: 0, opening_semester_liability_avgifter: 0, karens_periods_adjustment: 2 }] }), annaOnly],
  ['createShiftPremiumRule', (db) => createShiftPremiumRule(db.supabase, { companyId: C, userId: 'u', input: RULE_INPUT as never }), everyone],
  ['updateShiftPremiumRule', (db) => updateShiftPremiumRule(db.supabase, { companyId: C, ruleId: 'rule-1', input: { name: 'OB natt' } as never }), everyone],
  ['deleteShiftPremiumRule', (db) => deleteShiftPremiumRule(db.supabase, { companyId: C, ruleId: 'rule-1' }), everyone],
  ['updateSalaryPayType, the price', (db) => updateSalaryPayType({ supabase: db.supabase as never, companyId: C, log: createLogger('test') }, 'pt-ob1', { default_unit_price: 42 }), everyone],
]

describe('every write to an engine input leaves the run stale', () => {
  it.each(DOORS)('%s', async (_name, write, expected) => {
    const db = fresh()
    const result = await write(db)
    expect(result).toMatchObject({ ok: true })
    expect(stateOf(db, RUN)).toBe('stale')
    expect(staleEmployees(db, RUN)).toEqual(expected)
    // An approved run keeps what it was calculated with.
    expect(stateOf(db, APPROVED)).toBe('current')
    expect(staleEmployees(db, APPROVED)).toEqual([])
  })
})

/** One employee on a draft the engine can really calculate. */
function oneEmployeeDraft() {
  const emp = employee(C, 'anna', { monthly_salary: 40000, tax_table_number: 33, personnummer: 'x' })
  const sre = rosterRow(C, RUN, emp)
  return createPayrollFakeDb({
    salary_payroll_config: [PAYROLL_CONFIG_2026],
    company_settings: [{ company_id: C, salary_net_rounding: false, salary_calculation_policy: {}, salary_vacation_year_basis: 'calendar' }],
    salary_runs: [draftRun(C, RUN, { period_year: 2026, period_month: 9, payment_date: '2026-09-25', voucher_series: 'A' })],
    employees: [emp],
    salary_run_employees: [sre],
    salary_line_items: [line(C, sre.id as string, 'base', { item_type: 'monthly_salary', description: 'Grundlön', amount: 40000 })],
    employee_opening_balances: [],
    salary_absence_days: [],
    salary_worked_days: [],
    employee_benefits: [],
    employee_recurring_lines: [],
    shift_premium_rules: [],
  })
}

const calculateIn = (db: Db) => () =>
  runSalaryCalculation({ supabase: db.supabase, companyId: C, salaryRunId: RUN, log: createLogger('test'), requestId: 'r' })

describe('the line door, end to end', () => {
  beforeEach(() => {
    clearTaxTableCache()
    vi.stubGlobal('fetch', vi.fn(skatteverketFetch))
  })
  afterEach(() => vi.unstubAllGlobals())

  it('a bonus added after the calculation is refused its old voucher: only a recalculation makes the run current', async () => {
    const db = oneEmployeeDraft()
    const calculate = calculateIn(db)

    expect(await calculate()).toMatchObject({ ok: true })
    expect(stateOf(db, RUN)).toBe('current')

    await createPayslipLine(db.supabase, { ...lineTarget, target: { employeeId: 'anna' }, input: { item_type: 'bonus', description: 'Bonus', amount: 10000, sort_order: 0 } as never })
    expect(stateOf(db, RUN)).toBe('stale')

    expect(await calculate()).toMatchObject({ ok: true })
    expect(stateOf(db, RUN)).toBe('current')
    const row = db.rows('salary_run_employees')[0] as unknown as SalaryRosterRow & { gross_salary: number }
    expect(row.gross_salary).toBe(50000)
    const booked = buildSalaryRunEntryLines(
      salaryRunDataFromRows(
        { id: RUN, period_year: 2026, period_month: 9, payment_date: '2026-09-25', voucher_series: 'A', total_gross: 50000, total_tax: 0, total_net: 0, total_avgifter: 0, total_vacation_accrual: 0, calculation_params: { avgifterTotal: 0.3142 } },
        [{ ...row, line_items: db.rows('salary_line_items'), employee: { employment_type: 'employee', personnel_category: 'tjansteman', default_dimensions: null, f_skatt_status: 'a_skatt' } } as never],
      ),
      'Lön',
      '1930',
    )
    expect(booked.salaryLines.find((l) => l.account_number === '7210')?.debit_amount).toBe(50000)
  })
})

describe('a write that lands while the run is being calculated', () => {
  beforeEach(() => {
    clearTaxTableCache()
    vi.stubGlobal('fetch', vi.fn(skatteverketFetch))
  })
  afterEach(() => vi.unstubAllGlobals())

  /**
   * A calculation of the draft with another session's whole write landing
   * just before the calculation's statement number `at` (1 is its first).
   */
  async function racedCalculation(write: Door[1], at: (statement: { op: string }, index: number) => boolean) {
    let statements = 0
    let landed: Promise<{ ok: boolean }> | null = null
    const db: Db = createPayrollFakeDb(seed(), {
      beforeStatement: (statement) => {
        if (landed) return
        statements += 1
        if (!at(statement, statements)) return
        landed = Promise.resolve(write(db))
        return landed.then(() => undefined)
      },
    })
    const result = await calculateIn(db)()
    // A write placed past the calculation's last statement lands after it.
    landed ??= Promise.resolve(write(db))
    return { db, result, written: await landed, statements }
  }

  const beforeTheFirstWrite = ({ op }: { op: string }) => op !== 'select'

  it('an unraced calculation of the draft is current', async () => {
    const db = fresh()
    expect(await calculateIn(db)()).toMatchObject({ ok: true })
    expect(stateOf(db, RUN)).toBe('current')
  })

  it.each(DOORS)('%s: after every read, before the first write, the calculation is refused and the run stays stale', async (_name, write) => {
    const { db, result, written } = await racedCalculation(write, beforeTheFirstWrite)

    expect(written).toMatchObject({ ok: true })
    expect(result).toEqual({ ok: false, code: 'SALARY_RUN_CALCULATE_INPUT_CHANGED' })
    expect(stateOf(db, RUN)).toBe('stale')
    // The refused calculation clears the run as a whole.
    expect(staleEmployees(db, RUN)).toEqual(rosterOf(db, RUN).map((row) => row.employee_id).sort())

    // Beräkna om: calculated again, the run reads the write and is current.
    expect(await calculateIn(db)()).toMatchObject({ ok: true })
    expect(stateOf(db, RUN)).toBe('current')
  })

  // A door clears, writes, and clears again. A calculation that read between
  // the first clear and the write saw the input as it was: the clear after
  // the write is what keeps its figures from reading current. Here a whole
  // calculation runs inside that gap, the widest it can be.
  it.each(DOORS)('%s: a calculation inside the gap between the clear and the write leaves the run stale', async (_name, write, expected) => {
    let cleared = false
    let calculated: { ok: boolean } | null = null
    let inside = false
    const db: Db = createPayrollFakeDb(seed(), {
      beforeStatement: async ({ table, op }) => {
        if (inside || calculated) return
        if (!cleared) {
          cleared = table === 'salary_run_employees' && op === 'update'
          return
        }
        if (op === 'select') return
        inside = true
        calculated = await calculateIn(db)()
        inside = false
      },
    })

    expect(await write(db)).toMatchObject({ ok: true })

    expect(calculated).toMatchObject({ ok: true })
    expect(stateOf(db, RUN)).toBe('stale')
    expect(staleEmployees(db, RUN)).toEqual(expected)
  })

  // Whichever statement of the calculation the write lands before, the run
  // never reads current over it: the calculation is refused, or the write's
  // clear comes after the save.
  it.each(DOORS.filter(([name]) => ['updateEmployee, the tax table', 'updateDraftSalaryRun', 'createPayslipLine'].includes(name)))(
    '%s: landing at any point after the first read leaves the run stale',
    async (_name, write) => {
      const { statements } = await racedCalculation(write, () => false)
      expect(statements).toBeGreaterThan(10)
      // Landed before the first read, the write is read in full: no false stale.
      const before = await racedCalculation(write, (_statement, index) => index === 1)
      expect(before.result).toMatchObject({ ok: true })
      expect(stateOf(before.db, RUN)).toBe('current')
      for (let at = 2; at <= statements; at += 1) {
        const { db, written } = await racedCalculation(write, (_statement, index) => index === at)
        expect(written, `landing before statement ${at}`).toMatchObject({ ok: true })
        expect(stateOf(db, RUN), `landing before statement ${at}`).toBe('stale')
      }
    },
    30_000,
  )

  it("another calculation of the run that saves first: this one is refused before it writes, and the other's result stands", async () => {
    const other: Door[1] = (db) => calculateIn(db)()
    // The roster check is the last read before the calculation's first write.
    let firstWrite = 0
    await racedCalculation(other, (statement, index) => {
      if (!firstWrite && statement.op !== 'select') firstWrite = index
      return false
    })
    const { db, result, written } = await racedCalculation(other, (_statement, index) => index === firstWrite - 1)

    expect(written).toMatchObject({ ok: true })
    expect(result).toEqual({ ok: false, code: 'SALARY_RUN_CALCULATE_INPUT_CHANGED' })
    expect(stateOf(db, RUN)).toBe('current')
    // One calculation's payslip lines, not two.
    const single = fresh()
    expect(await calculateIn(single)()).toMatchObject({ ok: true })
    expect(db.rows('salary_line_items')).toHaveLength(single.rows('salary_line_items').length)
  })
})

describe('what does not touch the calculation', () => {
  it('a dry run leaves the run current', async () => {
    const db = fresh()
    await createPayslipLine(db.supabase, { ...lineTarget, target: { employeeId: 'anna' }, input: { item_type: 'bonus', description: 'Bonus', amount: 10000, sort_order: 0 } as never, dryRun: true })
    await updatePayslipLine(db.supabase, { ...lineTarget, lineId: 'bonus', patch: { amount: 12000 }, dryRun: true })
    await deletePayslipLine(db.supabase, { ...lineTarget, lineId: 'bonus', dryRun: true })
    await upsertAbsenceRange(db.supabase, { companyId: C, employeeId: 'anna', from: '2026-09-07', to: '2026-09-08', absenceType: 'sick', dryRun: true })
    await upsertWorkedDays(db.supabase, { companyId: C, employeeId: 'anna', days: [{ work_date: '2026-09-07', hours: 8 }], dryRun: true })
    await updateEmployee(db.supabase, { companyId: C, employeeId: 'anna', patch: { tax_table_number: 34 }, dryRun: true })
    expect(stateOf(db, RUN)).toBe('current')
  })

  it('an employee field the engine does not read leaves the run current', async () => {
    const db = fresh()
    await updateEmployee(db.supabase, { companyId: C, employeeId: 'anna', patch: { email: 'ny@example.se', clearing_number: '8327' } })
    expect(stateOf(db, RUN)).toBe('current')
  })

  it('an employee field saved unchanged leaves the run current', async () => {
    const db = fresh()
    await updateEmployee(db.supabase, { companyId: C, employeeId: 'anna', patch: { tax_table_number: 33, hours_per_week: 40 } })
    expect(stateOf(db, RUN)).toBe('current')
  })

  it('hours registered after the window leave the run current: a timesheet filled in daily does not undo it', async () => {
    const db = fresh()
    await upsertWorkedDays(db.supabase, { companyId: C, employeeId: 'anna', days: [{ work_date: '2026-10-01', hours: 8 }] })
    expect(stateOf(db, RUN)).toBe('current')
  })

  it('a sick day before the window reaches the run: the sjuklöneperiod looks back', async () => {
    const db = fresh()
    await upsertAbsenceDay(db.supabase, { companyId: C, employeeId: 'anna', day: { absence_date: '2026-07-30', absence_type: 'sick', hours: 8 } })
    expect(stateOf(db, RUN)).toBe('stale')
  })

  it('an absence after the window leaves the run current: next month\'s sick days are next month\'s', async () => {
    const db = fresh()
    await upsertAbsenceDay(db.supabase, { companyId: C, employeeId: 'anna', day: { absence_date: '2026-10-02', absence_type: 'sick', hours: 8 } })
    expect(stateOf(db, RUN)).toBe('current')
  })

  it('the convention that measures an episode past the window reads the month after it, and no further', async () => {
    const db = fresh()
    db.edit('salary_runs', RUN, {
      calculation_params: { salary_calculation_policy: { long_leave: 'calendar_after_five_workdays', leave_context: 'all_registered' } },
    })
    await upsertAbsenceDay(db.supabase, { companyId: C, employeeId: 'anna', day: { absence_date: '2026-11-02', absence_type: 'sick', hours: 8 } })
    expect(stateOf(db, RUN)).toBe('current')
    await upsertAbsenceDay(db.supabase, { companyId: C, employeeId: 'anna', day: { absence_date: '2026-10-02', absence_type: 'sick', hours: 8 } })
    expect(stateOf(db, RUN)).toBe('stale')
  })

  it('late hours carried to the run reach it, though its window does not hold their date', async () => {
    const db = fresh()
    // August is paid out: a day it never had is a late day, paid in September.
    db.edit('salary_runs', APPROVED, { status: 'booked' })
    const result = await upsertWorkedDays(db.supabase, {
      companyId: C,
      employeeId: 'anna',
      days: [{ work_date: '2026-08-20', hours: 8 }],
      carriedToRunId: RUN,
    })
    expect(result.ok).toBe(true)
    expect(db.rows('salary_worked_days')[0]).toMatchObject({ work_date: '2026-08-20', carried_to_run_id: RUN })
    expect(staleEmployees(db, RUN)).toEqual(['anna'])
  })

  it('a window of the previous month is read as stored', async () => {
    const db = fresh()
    db.edit('salary_runs', RUN, { deviation_period_start: '2026-07-01', deviation_period_end: '2026-07-31' })
    await upsertWorkedDays(db.supabase, { companyId: C, employeeId: 'anna', days: [{ work_date: '2026-09-07', hours: 8 }] })
    expect(stateOf(db, RUN)).toBe('current')
    await upsertWorkedDays(db.supabase, { companyId: C, employeeId: 'anna', days: [{ work_date: '2026-07-31', hours: 8 }] })
    expect(stateOf(db, RUN)).toBe('stale')
  })
})

describe('a run in review', () => {
  const inReview = () => {
    const db = fresh()
    db.edit('salary_runs', RUN, { status: 'review' })
    return db
  }

  it('goes stale when an employee input changes', async () => {
    const db = inReview()
    await updateEmployee(db.supabase, { companyId: C, employeeId: 'anna', patch: { tax_table_number: 34 } })
    expect(stateOf(db, RUN)).toBe('stale')
  })

  describe('the way back', () => {
    beforeEach(() => {
      clearTaxTableCache()
      vi.stubGlobal('fetch', vi.fn(skatteverketFetch))
    })
    afterEach(() => vi.unstubAllGlobals())

    it('runs through draft: review refuses the calculation, a revert and a calculation make the run current', async () => {
      const db = oneEmployeeDraft()
      const calculate = calculateIn(db)
      await calculate()
      db.edit('salary_runs', RUN, { status: 'review' })
      await updateEmployee(db.supabase, { companyId: C, employeeId: 'anna', patch: { tax_table_number: 34 } })
      expect(stateOf(db, RUN)).toBe('stale')

      expect(await calculate()).toMatchObject({
        ok: false,
        code: 'SALARY_RUN_CALCULATE_FAILED',
        details: { currentStatus: 'review', reason: 'not_draft' },
      })

      const ctx = { supabase: db.supabase, companyId: C, userId: 'u', log: createLogger('test') }
      expect(await revertSalaryRunToDraft(ctx, RUN)).toMatchObject({ ok: true })
      expect(await calculate()).toMatchObject({ ok: true })
      expect(stateOf(db, RUN)).toBe('current')
    })
  })
})

describe('the invalidation fails', () => {
  it('writes nothing: a run must never read current over an input it did not see', async () => {
    const db = createPayrollFakeDb(seed(), {
      failOn: ({ table, op }) => table === 'salary_run_employees' && op === 'update',
    })
    const before = db.rows('salary_line_items').length
    const result = await createPayslipLine(db.supabase, { ...lineTarget, target: { employeeId: 'anna' }, input: { item_type: 'bonus', description: 'Bonus', amount: 10000, sort_order: 0 } as never })
    expect(result).toMatchObject({ ok: false, code: 'INTERNAL_ERROR' })
    expect(db.rows('salary_line_items')).toHaveLength(before)
  })
})

describe('adding an employee', () => {
  it('arrives without a calculation, as it always has', async () => {
    const db = fresh()
    db.edit('salary_run_employees', `sre-${RUN}-bo`, { employee_id: 'other' })
    expect(await addEmployeeToRun(db.supabase, { ...lineTarget, employeeId: 'bo' })).toMatchObject({ ok: true })
    expect(stateOf(db, RUN)).toBe('stale')
    expect(staleEmployees(db, RUN)).toEqual(['bo'])
  })
})

describe('the inputs, read from the code', () => {
  /** A file that writes an engine input table, by the table names of its write statements. */
  const INPUT_TABLES = [
    'salary_line_items',
    'salary_absence_days',
    'salary_worked_days',
    'employee_benefits',
    'employee_recurring_lines',
    'employee_opening_balances',
    'shift_premium_rules',
    'salary_pay_inputs',
    // A pay type prices the inputs that name it and gives their lines its name and account (run-calculation.ts, 8d4).
    'salary_pay_types',
  ]
  // Writers that hold no calculated row. A new file is a door until it says otherwise.
  const NOT_A_DOOR = new Set([
    'src/lib/salary/run-calculation.ts', // the calculation itself
    'src/lib/salary/create-run.ts', // a new run: nothing calculated yet
    'src/lib/salary/correct-run.ts', // a new correction run: its breakdowns stay behind
    'src/lib/salary/base-salary-line.ts', // through setRunEmployeeSalary and the calculation
    'src/app/api/sandbox/seed/route.ts', // a seed writes whole runs
  ])

  it('every file that writes an input table takes the step', () => {
    const files = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', 'src'], { encoding: 'utf8' })
      .split('\n')
      .filter((file) => /\.tsx?$/.test(file) && !file.includes('__tests__'))
    const writes = new RegExp(`from\\('(?:${INPUT_TABLES.join('|')})'\\)\\s*\\.(?:insert|update|upsert|delete)\\(`)
    const doors = files.filter((file) => writes.test(readFileSync(file, 'utf8')))
    expect(doors.length).toBeGreaterThan(5)
    expect(
      doors.filter((file) => !NOT_A_DOOR.has(file) && !readFileSync(file, 'utf8').includes('invalidateRunCalculation')),
    ).toEqual([])
  }, 30_000) // reads all of src: a shared runner's disk took more than the default 5 s

  it('every door clears again after its write', () => {
    const files = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', 'src'], { encoding: 'utf8' })
      .split('\n')
      .filter((file) => /\.tsx?$/.test(file) && !file.includes('__tests__'))
    const doors = files.filter(
      (file) =>
        !['src/lib/salary/invalidate-calculation.ts', 'src/lib/salary/run-calculation.ts'].includes(file) &&
        readFileSync(file, 'utf8').includes('invalidateRunCalculation('),
    )
    expect(doors.length).toBeGreaterThan(10)
    expect(doors.filter((file) => !readFileSync(file, 'utf8').includes('invalidateRunCalculationAgain('))).toEqual([])
  }, 30_000)

  it('every employee column the calculation reads invalidates it', () => {
    const source = readFileSync('src/lib/salary/run-calculation.ts', 'utf8')
    const read = new Set([...source.matchAll(/\bemp\.([a-z_]+)/g)].map((match) => match[1]))
    for (const display of ['id', 'first_name', 'last_name']) read.delete(display)
    // Read through worksInSupportArea, not as emp.regional_support.
    read.add('regional_support')
    expect(read.size).toBeGreaterThan(20)
    const stale = [...read].filter((column) => !changesCalculationInput({ [column]: 1 }, { [column]: 2 }))
    expect(stale).toEqual([])
  })
})
