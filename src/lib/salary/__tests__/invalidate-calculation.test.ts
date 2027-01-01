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
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest'
import { eventBus } from '@/lib/events'
import { createLogger } from '@/lib/logger'
import { upsertAbsenceDay, upsertAbsenceRange, deleteAbsenceRange } from '../absence'
import { approveReviewedSalaryRun } from '../approve-run'
import { advanceAndBookSalaryRun } from '../book-run'
import { whileRunOpen } from '../open-run'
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
import { revertSalaryRunToDraft, unapproveSalaryRun } from '../run-status-recall'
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

// The runs are from 2026, and opening balances may only be dated in the current or the previous year.
beforeAll(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-09-20T09:00:00Z') })
})
afterAll(() => {
  vi.useRealTimers()
})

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
    expense_claims: [{ id: 'claim-1', company_id: C, employee_id: 'anna', status: 'registered', description: 'Tåg', expense_date: '2026-09-02', amount_sek: 420, liability_account: '2820', journal_entry_id: 'je-claim' }],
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

// The last employee taken off leaves no row to say that the run changed: the
// amounts still on it do. Such a run could be approved and marked as paid for
// nobody, and then not be booked.
describe('everyone taken off a calculated run', () => {
  beforeEach(() => {
    clearTaxTableCache()
    vi.stubGlobal('fetch', vi.fn(skatteverketFetch))
  })
  afterEach(() => vi.unstubAllGlobals())

  it('leaves it stale for the doors that approve and book, and a nollkörning once it is calculated again', async () => {
    const db = oneEmployeeDraft()
    const approvalArgs = { companyId: C, userId: 'u', salaryRunId: RUN, log: createLogger('test') }
    const approve = () => approveReviewedSalaryRun(db.supabase, approvalArgs, { fromDraft: true })

    expect(await calculateIn(db)()).toMatchObject({ ok: true })
    expect(await removeEmployeeFromRun(db.supabase, { ...lineTarget, employeeId: 'anna' })).toMatchObject({ ok: true })
    expect(rosterOf(db, RUN)).toEqual([])
    expect(stateOf(db, RUN)).toBe('stale')

    expect(await approve()).toMatchObject({
      ok: false,
      code: 'SALARY_APPROVE_BLOCKED',
      verdict: { blocking: ['Lönekörningen har belopp men inga anställda: beräkna om den.'] },
    })
    expect(await advanceAndBookSalaryRun(db.supabase, approvalArgs)).toMatchObject({
      ok: false,
      code: 'SALARY_RUN_AMOUNTS_WITHOUT_EMPLOYEES',
    })

    expect(await calculateIn(db)()).toMatchObject({ ok: true })
    expect(stateOf(db, RUN)).toBe('current')
    expect(await approve()).toMatchObject({ ok: true })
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

  it.each(DOORS)('%s: after every read, before the first write, the calculation is refused and the run stays stale', async (_name, write, expected) => {
    const { db, result, written } = await racedCalculation(write, beforeTheFirstWrite)

    expect(written).toMatchObject({ ok: true })
    expect(result).toEqual({ ok: false, code: 'SALARY_RUN_CALCULATE_INPUT_CHANGED' })
    expect(stateOf(db, RUN)).toBe('stale')
    // Refused as its save begins, in the one statement that would have
    // started it: nothing of it is written, and the door's clear stands.
    expect(staleEmployees(db, RUN)).toEqual(expected)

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

// An approval checks the roster and then moves the run to approved. A write
// whose clear lands between the two used to go unseen: the run was approved
// with a row the clear had just left without a calculation.
describe('a write that lands while the run is being approved', () => {
  const approvalArgs = { companyId: C, userId: 'u', salaryRunId: RUN, log: createLogger('test') }

  type Refusal = { ok: false; code: string; verdict?: { uncalculated: string[]; blocking: string[] }; details?: { employees?: string[] } }
  /** A door that approves the run, the status it approves from, and how it refuses a roster without a calculation. */
  type Approval = [name: string, from: 'draft' | 'review', approve: (db: Db) => Promise<{ ok: boolean }>, refusal: string]
  const APPROVALS: Approval[] = [
    ['the dashboard', 'review', (db) => approveReviewedSalaryRun(db.supabase, approvalArgs), 'SALARY_APPROVE_BLOCKED'],
    ['v1 :approve', 'review', (db) => approveReviewedSalaryRun(db.supabase, approvalArgs, { columns: 'id, status, approved_at, approved_by' }), 'SALARY_APPROVE_BLOCKED'],
    ['the MCP approve tool', 'draft', (db) => approveReviewedSalaryRun(db.supabase, approvalArgs, { fromDraft: true, columns: 'id, status, approved_at' }), 'SALARY_APPROVE_BLOCKED'],
    // The book tool walks the run through approval on its way to booked.
    ['the MCP book tool, from review', 'review', (db) => advanceAndBookSalaryRun(db.supabase, approvalArgs), 'SALARY_RUN_NOT_CALCULATED'],
    ['the MCP book tool, from draft', 'draft', (db) => advanceAndBookSalaryRun(db.supabase, approvalArgs), 'SALARY_RUN_NOT_CALCULATED'],
  ]
  const MCP_APPROVE = APPROVALS[2]!

  /**
   * An approval of the run in `from`, with another session's whole write
   * landing just before the approval's first write: after it read and
   * checked the roster, before the run moves.
   */
  async function racedApproval(write: Door[1], [, from, approve]: Approval, prepare?: (db: Db) => void) {
    let landed: Promise<{ ok: boolean }> | null = null
    const db: Db = createPayrollFakeDb(seed(), {
      beforeStatement: ({ op }) => {
        if (landed || op === 'select') return
        landed = Promise.resolve(write(db))
        return landed.then(() => undefined)
      },
    })
    db.edit('salary_runs', RUN, { status: from })
    prepare?.(db)
    const result = await approve(db)
    return { db, result, written: await landed }
  }

  const statusOf = (db: Db) => db.rows('salary_runs').find((run) => run.id === RUN)?.status
  /** The employees a refusal names as without a calculation. */
  const refusedFor = (result: { ok: boolean }) => {
    const refusal = result as Refusal
    return (refusal.verdict?.uncalculated ?? refusal.details?.employees ?? []).slice().sort()
  }
  const names = (ids: string[]) => ids.map((id) => `${id} Testsson`)

  let emit: MockInstance<typeof eventBus.emit>
  beforeEach(() => {
    emit = vi.spyOn(eventBus, 'emit')
    clearTaxTableCache()
    vi.stubGlobal('fetch', vi.fn(skatteverketFetch))
  })
  afterEach(() => {
    emit.mockRestore()
    vi.unstubAllGlobals()
  })
  const announcedApproval = () => emit.mock.calls.some(([event]) => (event as { type: string }).type === 'salary_run.approved')

  it.each(APPROVALS.filter(([name]) => !name.startsWith('the MCP book tool')))('%s: unraced, the run is approved', async (_name, from, approve) => {
    const db = fresh()
    db.edit('salary_runs', RUN, { status: from })
    expect(await approve(db)).toMatchObject({ ok: true })
    expect(statusOf(db)).toBe('approved')
    expect(stateOf(db, RUN)).toBe('current')
  })

  it.each(DOORS)('%s, between the check and the move of an approval from draft: refused, and the run stays a draft to calculate again', async (_name, write, expected) => {
    const { db, result, written } = await racedApproval(write, MCP_APPROVE)

    expect(written).toMatchObject({ ok: true })
    expect(result).toMatchObject({ ok: false, code: 'SALARY_APPROVE_BLOCKED' })
    expect(refusedFor(result)).toEqual(names(expected))
    expect(statusOf(db)).toBe('draft')
    expect(stateOf(db, RUN)).toBe('stale')
    expect(announcedApproval()).toBe(false)
  })

  // Since a pay type change clears every run before approval, every run is
  // exposed: through every door that approves.
  const payTypeChange = DOORS.find(([name]) => name === 'updateSalaryPayType, the price')![1]
  it.each(APPROVALS)('%s: a pay type change between the check and the move refuses the approval', async (...approval) => {
    const [, from, , refusal] = approval
    const { db, result, written } = await racedApproval(payTypeChange, approval)

    expect(written).toMatchObject({ ok: true })
    expect(result).toMatchObject({ ok: false, code: refusal })
    expect(refusedFor(result)).toEqual(names(everyone))
    // The book tool hands back a run it moved to review on the way.
    expect(statusOf(db)).toBe(from)
    expect(stateOf(db, RUN)).toBe('stale')
    expect(announcedApproval()).toBe(false)
  })

  // Not only a cleared row: the approval holds to every row as it checked
  // it, so figures calculated after its check are not approved unseen.
  it('a calculation between the check and the move: refused, and the run is approved once it is checked again', async () => {
    // Calculated for real, both are paid out: the approval asks for an account.
    const payable = (db: Db) => {
      for (const id of everyone) db.edit('employees', id, { clearing_number: '8327', bank_account_number: '123456789' })
    }
    const { db, result, written } = await racedApproval((raced) => calculateIn(raced)(), MCP_APPROVE, payable)

    expect(written).toMatchObject({ ok: true })
    expect(result).toMatchObject({ ok: false, code: 'SALARY_APPROVE_BLOCKED', verdict: { uncalculated: [] } })
    expect((result as Refusal).verdict?.blocking[0]).toMatch(/ändrades medan den godkändes/)
    expect(statusOf(db)).toBe('draft')
    expect(stateOf(db, RUN)).toBe('current')
    expect(announcedApproval()).toBe(false)

    expect(await MCP_APPROVE[2](db)).toMatchObject({ ok: true })
    expect(statusOf(db)).toBe('approved')
  })

  // A door's line lands after the approval read the roster: a calculation
  // ran in the door's own gap, so the row it clears again reads calculated.
  // A line moves no roster row, so the held line clears its row itself.
  it('a payslip line between the check and the move of an approval from draft: refused', async () => {
    const heldLine = async (raced: Db) => {
      const { error } = await whileRunOpen(
        raced.supabase.from('salary_line_items').insert(
          line(C, `sre-${RUN}-anna`, 'late-bonus', { item_type: 'bonus', description: 'Bonus', amount: 10000 }),
        ),
      )
      return { ok: !error }
    }
    const { db, result, written } = await racedApproval(heldLine, MCP_APPROVE)

    expect(written).toMatchObject({ ok: true })
    expect(result).toMatchObject({ ok: false, code: 'SALARY_APPROVE_BLOCKED' })
    expect(refusedFor(result)).toEqual(names(['anna']))
    expect(statusOf(db)).toBe('draft')
  })

  it('every door moves a run to approved through approve_salary_run, the one write that holds to the roster as checked', () => {
    const files = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', 'src'], { encoding: 'utf8' })
      .split('\n')
      .filter((file) => /\.tsx?$/.test(file) && !file.includes('__tests__'))
    // A step back from paid (Ångra betald, unmarkSalaryRunPaid) is not an
    // approval: the run keeps the figures it was approved with, since the
    // doors that edit a run refuse one past review. Only that exact write is
    // let through, and only in the file that holds it: it also clears paid_at
    // and hands back the booking claim.
    const STEP_BACK_FROM_PAID = "status: 'approved', paid_at: null, booking_claim_id: null, booking_claimed_at: null"
    const STEP_BACK_HOME = 'src/lib/salary/run-status-recall.ts'
    const updates = /from\('salary_runs'\)\s*\.update\(\s*\{([^}]*)\}/g
    const directApprovals = (file: string, source: string) =>
      [...source.matchAll(updates)].filter(
        ([, body]) =>
          /\bstatus:\s*'approved'/.test(body) &&
          !(file === STEP_BACK_HOME && body.replace(/\s+/g, ' ').trim().replace(/,$/, '') === STEP_BACK_FROM_PAID),
      )
    expect(files.filter((file) => directApprovals(file, readFileSync(file, 'utf8')).length > 0)).toEqual([])
  }, 30_000)
})

// The other half: a write that found the run before approval in an earlier
// request, and lands after the approval committed. An approved run keeps
// what it was approved with: no clear, line, roster change or calculation
// may land on it afterwards.
describe('a write that found the run before approval and lands after it', () => {
  const approvalArgs = { companyId: C, userId: 'u', salaryRunId: RUN, log: createLogger('test') }
  /** Another session approves the draft (the MCP approve tool, the book tool's walk). */
  const approveFromDraft = (db: Db) =>
    approveReviewedSalaryRun(db.supabase, approvalArgs, { fromDraft: true, columns: 'id, status, approved_at' })

  /** The run's rows and payslip lines as they are: what an approved run keeps. */
  /** The run, its rows and its payslip lines as they are: what an approved run keeps. */
  const runAsItIs = (db: Db) => {
    const rows = rosterOf(db, RUN)
    const ids = new Set(rows.map((row) => row.id))
    return {
      run: db.rows('salary_runs').find((run) => run.id === RUN),
      rows,
      lines: db.rows('salary_line_items').filter((line) => ids.has(line.salary_run_employee_id)),
    }
  }
  const statusOf = (db: Db) => db.rows('salary_runs').find((run) => run.id === RUN)?.status

  /**
   * `work` against the seeded draft, with the approval landing whole just
   * before work's statement number `at` (1 is its first; a predicate picks
   * the statement instead). Returns the run as the approval left it.
   */
  async function approvedDuring<T>(
    work: (db: Db) => PromiseLike<T>,
    at: number | ((statement: { op: string }) => boolean),
    seeded: () => Record<string, Row[]> = seed,
  ) {
    let statements = 0
    let landed: Promise<void> | null = null
    let approval: { ok: boolean } | null = null
    let approved: ReturnType<typeof runAsItIs> | null = null
    const db: Db = createPayrollFakeDb(seeded(), {
      beforeStatement: (statement) => {
        if (landed) return
        statements += 1
        if (typeof at === 'number' ? statements !== at : !at(statement)) return
        landed = approveFromDraft(db).then((result) => {
          approval = result
          approved = runAsItIs(db)
        })
        return landed
      },
    })
    const result = await work(db)
    return { db, result, approval: approval as { ok: boolean } | null, approved: approved as ReturnType<typeof runAsItIs> | null, statements }
  }

  beforeEach(() => {
    clearTaxTableCache()
    vi.stubGlobal('fetch', vi.fn(skatteverketFetch))
  })
  afterEach(() => vi.unstubAllGlobals())

  // The door read the run as a draft (its own check, or the clear's choice
  // of runs before approval); the approval commits before the door's first
  // write: the clear, then the door's own write, then the clear again.
  it.each(DOORS)('%s, approved from draft just before its first write: the approved run is left as approved', async (_name, write) => {
    const { db, approval, approved } = await approvedDuring(write, ({ op }) => op !== 'select')

    expect(approval).toMatchObject({ ok: true })
    expect(statusOf(db)).toBe('approved')
    expect(runAsItIs(db)).toEqual(approved)
  })

  // A calculation checks that the run is a draft long before it writes.
  // Wherever the approval lands, the run is either approved as the approval
  // checked it, with nothing of the calculation written after, or not
  // approved at all and calculated.
  it('a calculation approved from draft at any of its statements: never written over the approval', async () => {
    // Paid out once calculated, so only the save itself can hold an approval off.
    const payable = () => {
      const seeded = seed()
      return { ...seeded, employees: seeded.employees.map((emp) => ({ ...emp, clearing_number: '8327', bank_account_number: '123456789' })) }
    }
    const { statements } = await approvedDuring((db) => calculateIn(db)(), () => false, payable)
    expect(statements).toBeGreaterThan(10)
    for (let at = 1; at <= statements; at += 1) {
      const { db, result, approval, approved } = await approvedDuring((raced) => calculateIn(raced)(), at, payable)
      if (statusOf(db) === 'approved') {
        expect(approval, `approved before statement ${at}`).toMatchObject({ ok: true })
        expect(runAsItIs(db), `approved before statement ${at}`).toEqual(approved)
      } else {
        expect(approval, `refused before statement ${at}`).toMatchObject({ ok: false })
        expect(result, `refused before statement ${at}`).toMatchObject({ ok: true })
        expect(stateOf(db, RUN), `refused before statement ${at}`).toBe('current')
      }
    }
  }, 60_000)

  // A run with no roster has no row to hold an approval off: the save's
  // token does, until the run totals end it.
  it('an empty run approved from draft at any statement of its calculation: never written over the approval', async () => {
    const empty = () => ({ ...seed(), salary_run_employees: [], salary_line_items: [] })
    const { statements } = await approvedDuring((db) => calculateIn(db)(), () => false, empty)
    for (let at = 1; at <= statements; at += 1) {
      const { db, result, approved } = await approvedDuring((raced) => calculateIn(raced)(), at, empty)
      if (statusOf(db) === 'approved') {
        expect(runAsItIs(db), `approved before statement ${at}`).toEqual(approved)
      } else {
        expect(result, `refused before statement ${at}`).toMatchObject({ ok: true })
      }
    }
  }, 60_000)

  // A calculation runs in the door's own gap, after its first clear, and
  // saves the row; the door then writes this month's salary. The row's
  // calculation goes in that same write, so an approval that reads the row
  // next cannot take the new salary with the old figures.
  it("this month's salary written after a calculation in the door's gap: the approval that follows is refused", async () => {
    let writes = 0
    let inside = false
    let calculated: { ok: boolean } | null = null
    let approval: { ok: boolean } | null = null
    const db: Db = createPayrollFakeDb(seed(), {
      beforeStatement: async ({ op }) => {
        if (inside || op === 'select') return
        writes += 1
        if (writes === 2) {
          inside = true
          calculated = await calculateIn(db)()
          inside = false
        }
        if (writes === 3) {
          inside = true
          approval = await approveFromDraft(db)
          inside = false
        }
      },
    })
    for (const id of everyone) db.edit('employees', id, { clearing_number: '8327', bank_account_number: '123456789' })

    const door = await setRunEmployeeSalary(db.supabase, { ...lineTarget, employeeId: 'anna', monthlySalary: 41000 })

    expect(door).toMatchObject({ ok: true })
    expect(calculated).toMatchObject({ ok: true })
    expect(approval).toMatchObject({ ok: false, code: 'SALARY_APPROVE_BLOCKED' })
    expect(statusOf(db)).toBe('draft')
    expect(staleEmployees(db, RUN)).toEqual(['anna'])
  })

  const payable = (db: Db) => {
    for (const id of everyone) db.edit('employees', id, { clearing_number: '8327', bank_account_number: '123456789' })
  }

  /** The seed with a sick day and a worked day in the run's window, for the range deletes to remove. */
  const withRegisteredDays = () => ({
    ...seed(),
    salary_absence_days: [{ id: 'sick-1', company_id: C, employee_id: 'anna', absence_date: '2026-09-08', absence_type: 'sick', hours: 8, carried_to_run_id: null }],
    salary_worked_days: [{ id: 'worked-1', company_id: C, employee_id: 'anna', work_date: '2026-09-07', hours: 8, carried_to_run_id: null }],
  })

  // The widest gap of a door that writes its input to a table of its own:
  // after the door's first clear a calculation reads every input as it was;
  // the door writes its input; the calculation begins, saves and ends, and
  // the draft is approved, all before the door's second clear. The input's
  // own statement has to leave the rows it reaches without a calculation.
  const readBeforeSavedAfter = async (name: string, write: Door[1], rows: Record<string, Row[]>) => {
    let stage: 'clear' | 'write' | 'calculation reads' | 'after the write' | 'done' = 'clear'
    let calculation: Promise<{ ok: boolean }> | null = null
    let calculated: { ok: boolean } | null = null
    let approval: { ok: boolean } | null = null
    let atBegin = () => {}
    let goOn = () => {}
    const begins = new Promise<void>((resolve) => { atBegin = resolve })
    const mayBegin = new Promise<void>((resolve) => { goOn = resolve })
    const db: Db = createPayrollFakeDb(rows, {
      beforeStatement: async ({ table, op }) => {
        if (stage === 'calculation reads' && table === 'begin_salary_run_save') {
          stage = 'after the write'
          atBegin()
          return mayBegin
        }
        if (stage === 'clear') {
          if (table === 'salary_run_employees' && op === 'update') stage = 'write'
          // A door that finds no run to clear goes straight to its write.
          if (table !== 'salary_absence_days' || op === 'select') return
          stage = 'write'
        }
        // Its first statement drops derived lines; the input goes in the next.
        if (name === 'deletePayInputs' && table === 'salary_line_items') return
        if (stage === 'write' && op !== 'select') {
          stage = 'calculation reads'
          calculation = calculateIn(db)() as Promise<{ ok: boolean }>
          // Every input is read; the door's write goes first.
          return begins
        }
        if (stage === 'after the write') {
          stage = 'done'
          goOn()
          calculated = await calculation
          approval = await approveFromDraft(db)
        }
      },
    })
    payable(db)

    expect(await write(db)).toMatchObject({ ok: true })
    expect(calculated).toEqual({ ok: false, code: 'SALARY_RUN_CALCULATE_INPUT_CHANGED' })
    expect(approval).toMatchObject({ ok: false, code: 'SALARY_APPROVE_BLOCKED' })
    expect(statusOf(db)).toBe('draft')
    return db
  }

  it.each(DOORS)('%s: a calculation that read before the write cannot save after it, and no approval takes the old figures', async (name, write, expected) => {
    const db = await readBeforeSavedAfter(name, write, withRegisteredDays())
    expect(staleEmployees(db, RUN)).toEqual(expected)
  })

  // The calculation prices with the company's conventions as they are now; the
  // run carries those of its last calculation, or none before its first.
  it.each([
    ['no recorded conventions', {}],
    ['the conventions of an earlier calculation', { salary_calculation_policy: { long_leave: 'workdays' } }],
  ])("next month's leave under the company's calendar convention, the run with %s: the same", async (_name, calculation_params) => {
    const rows = withRegisteredDays()
    const db = await readBeforeSavedAfter(
      'upsertAbsenceDay',
      (into) => upsertAbsenceDay(into.supabase, { companyId: C, employeeId: 'anna', day: { absence_date: '2026-10-01', absence_type: 'parental', hours: 8 } }),
      {
        ...rows,
        company_settings: [{ company_id: C, salary_calculation_policy: { long_leave: 'calendar_after_five_workdays' } }],
        salary_runs: rows.salary_runs.map((run) => (run.id === RUN ? { ...run, calculation_params } : run)),
      },
    )
    expect(staleEmployees(db, RUN)).toEqual(['anna'])
  })

  // A register day belongs to the run that reads its date, and the lock
  // check found that run a draft. Approved before the day lands, the run
  // never sees it and no later run reads it: the day has to be refused, as
  // the lock refuses it a moment later.
  const REGISTER_DOORS = DOORS.filter(([name]) =>
    ['upsertAbsenceDay', 'upsertAbsenceRange', 'deleteAbsenceRange', 'replaceWorkedDay', 'upsertWorkedDays', 'deleteWorkedDaysRange', 'upsertPayInputs', 'deletePayInputs'].includes(name),
  )
  const registers = (db: Db) =>
    ['salary_absence_days', 'salary_worked_days', 'salary_pay_inputs'].map((table) => db.rows(table))

  it.each(REGISTER_DOORS)('%s, the run approved before the first clear: the register is refused and left as it was', async (_name, write) => {
    const before = registers(createPayrollFakeDb(withRegisteredDays()))
    const { db, result, approval } = await approvedDuring(write, ({ op }) => op !== 'select', withRegisteredDays)

    expect(approval).toMatchObject({ ok: true })
    expect(result).toMatchObject({ ok: false, code: 'SALARY_REGISTER_DATES_LOCKED_BY_RUN', details: { salary_run_id: RUN, reason: 'run_not_settled' } })
    expect(registers(db)).toEqual(before)
  })

  it.each(REGISTER_DOORS)('%s, the run calculated and approved between the clear and the write: refused and left as it was', async (_name, write) => {
    const before = registers(createPayrollFakeDb(withRegisteredDays()))
    let stage: 'clear' | 'write' | 'done' = 'clear'
    let approval: { ok: boolean } | null = null
    const db: Db = createPayrollFakeDb(withRegisteredDays(), {
      beforeStatement: async ({ table, op }) => {
        if (stage === 'clear' && table === 'salary_run_employees' && op === 'update') stage = 'write'
        else if (stage === 'write' && op !== 'select') {
          stage = 'done'
          expect(await calculateIn(db)()).toMatchObject({ ok: true })
          approval = await approveFromDraft(db)
        }
      },
    })
    payable(db)

    const result = await write(db)

    expect(approval).toMatchObject({ ok: true })
    expect(result).toMatchObject({ ok: false, code: 'SALARY_REGISTER_DATES_LOCKED_BY_RUN', details: { salary_run_id: RUN, reason: 'run_not_settled' } })
    expect(registers(db)).toEqual(before)
  })

  it('a pay-input replace: a run that reads only the new rows does not stop the delete of the old ones', async () => {
    const rows = seed()
    const anna = rows.employees[0]
    let done = false
    const db: Db = createPayrollFakeDb({
      ...rows,
      salary_runs: [...rows.salary_runs, draftRun(C, 'run-oct', { period_year: 2026, period_month: 10, payment_date: '2026-10-25', calculation_params: {} })],
      salary_run_employees: [...rows.salary_run_employees, rosterRow(C, 'run-oct', anna, {})],
      salary_pay_inputs: [...rows.salary_pay_inputs, { ...rows.salary_pay_inputs[0], id: 'pi-oct', input_date: '2026-10-05' }],
    }, {
      beforeStatement: async ({ table, op }) => {
        if (done || table !== 'salary_pay_inputs' || op !== 'delete') return
        done = true
        expect(await calculateIn(db)()).toMatchObject({ ok: true })
        expect(await approveFromDraft(db)).toMatchObject({ ok: true })
      },
    })
    payable(db)

    const result = await upsertPayInputs(db.supabase, {
      companyId: C,
      request: {
        source: 'planday',
        rows: [{ employee_number: 'A-17', pay_type_code: 'OB1', date: '2026-09-10', quantity: 7 }],
        replace: { from: '2026-09-01', to: '2026-10-31' },
      },
    })

    expect(done).toBe(true)
    expect(result).toMatchObject({ ok: true, data: { count: 1, deleted_count: 1 } })
    expect(db.rows('salary_pay_inputs').map((row) => row.input_date)).toEqual(['2026-09-10'])
  })

  it('deletePayInputs: asked again part-way, it counts what it had already removed', async () => {
    const rows = seed()
    let deletes = 0
    const db: Db = createPayrollFakeDb({
      ...rows,
      salary_pay_inputs: Array.from({ length: 201 }, (_, i) => ({ ...rows.salary_pay_inputs[0], id: `pi-${i}`, external_ref: String(i) })),
    }, {
      beforeStatement: async ({ table, op }) => {
        if (table === 'salary_pay_inputs' && op === 'delete') {
          // In review as the second statement lands, taken back to draft before the lock is asked again.
          if (++deletes === 2) db.edit('salary_runs', RUN, { status: 'review' })
        } else if (deletes === 2) db.edit('salary_runs', RUN, { status: 'draft' })
      },
    })

    const result = await deletePayInputs(db.supabase, { companyId: C, source: 'planday', from: '2026-09-01', to: '2026-09-30' })

    expect(result).toEqual({ ok: true, data: { deleted_count: 201 } })
    expect(db.rows('salary_pay_inputs')).toEqual([])
  })

  it('replaceWorkedDay: the run approved before any one of its statements, the stored day is still there', async () => {
    for (let at = 1; at <= 4; at++) {
      let writes = 0
      let inside = false
      const db: Db = createPayrollFakeDb(withRegisteredDays(), {
        beforeStatement: async ({ op }) => {
          if (inside || op === 'select' || ++writes !== at) return
          inside = true
          await calculateIn(db)()
          await approveFromDraft(db)
          inside = false
        },
      })
      payable(db)

      const result = await replaceWorkedDay(db.supabase, { companyId: C, employeeId: 'anna', day: { work_date: '2026-09-07', hours: 6 } })

      expect(db.rows('salary_worked_days').map((row) => row.hours), `approved before write ${at}`).toEqual([result.ok ? 6 : 8])
    }
  })

  // One calculation's save begins; a bonus is added and a second calculation
  // of the run saves in full; the draft is approved; the first one writes on.
  it('a calculation whose save another calculation took over writes nothing more, and the approved run keeps the other one', async () => {
    let begun = false
    let other: { approval: { ok: boolean }; approved: ReturnType<typeof runAsItIs> } | null = null
    const db: Db = createPayrollFakeDb(seed(), {
      beforeStatement: async ({ table }) => {
        if (other) return
        if (table === 'begin_salary_run_save') {
          begun = true
          return
        }
        if (!begun) return
        other = { approval: { ok: false }, approved: runAsItIs(db) }
        // Calculated for real, both are paid out: the approval asks for an account.
        for (const id of everyone) db.edit('employees', id, { clearing_number: '8327', bank_account_number: '123456789' })
        const door = await createPayslipLine(db.supabase, { ...lineTarget, target: { employeeId: 'anna' }, input: { item_type: 'bonus', description: 'Bonus', amount: 10000, sort_order: 0 } as never })
        expect(door).toMatchObject({ ok: true })
        expect(await calculateIn(db)()).toMatchObject({ ok: true })
        other.approval = await approveFromDraft(db)
        other.approved = runAsItIs(db)
      },
    })

    const first = await calculateIn(db)()

    expect(first).toEqual({ ok: false, code: 'SALARY_RUN_CALCULATE_INPUT_CHANGED' })
    expect(other!.approval).toMatchObject({ ok: true })
    expect(statusOf(db)).toBe('approved')
    expect(runAsItIs(db)).toEqual(other!.approved)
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

  it("the company's new convention does not reach a run in review: it keeps what it was calculated with", async () => {
    const db = createPayrollFakeDb({
      ...seed(),
      company_settings: [{ company_id: C, salary_calculation_policy: { long_leave: 'calendar_after_five_workdays' } }],
    })
    db.edit('salary_runs', RUN, { status: 'review', calculation_params: { salary_calculation_policy: { long_leave: 'workdays' } } })
    await upsertAbsenceDay(db.supabase, { companyId: C, employeeId: 'anna', day: { absence_date: '2026-10-02', absence_type: 'parental', hours: 8 } })
    expect(stateOf(db, RUN)).toBe('current')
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

// An approved run keeps what it was approved with, so a write that lands while
// it is approved clears nothing on it. Recalled, it used to read current all
// the same, and was approved again and paid out with the old figures.
describe('a run whose approval is recalled', () => {
  beforeEach(() => {
    clearTaxTableCache()
    vi.stubGlobal('fetch', vi.fn(skatteverketFetch))
  })
  afterEach(() => vi.unstubAllGlobals())

  it('is calculated again before it can be approved: F-skatt from after the approval is counted', async () => {
    const db = oneEmployeeDraft()
    const calculate = calculateIn(db)
    const args = { companyId: C, userId: 'u', salaryRunId: RUN, log: createLogger('test') }
    const approve = () => approveReviewedSalaryRun(db.supabase, args, { fromDraft: true, force: true })
    const payslip = () => db.rows('salary_run_employees')[0]!

    expect(await calculate()).toMatchObject({ ok: true })
    expect(await approve()).toMatchObject({ ok: true })
    const approved = payslip()
    expect(Number(approved.tax_withheld)).toBeGreaterThan(0)
    expect(approved.avgifter_amount).toBe(12568)

    // The approved run keeps what it was approved with.
    expect(await updateEmployee(db.supabase, { companyId: C, employeeId: 'anna', patch: { f_skatt_status: 'f_skatt' } })).toMatchObject({ ok: true })
    expect(stateOf(db, RUN)).toBe('current')
    expect(payslip()).toEqual(approved)

    const ctx = { supabase: db.supabase, companyId: C, userId: 'u', log: createLogger('test') }
    expect(await unapproveSalaryRun(ctx, RUN)).toMatchObject({ ok: true })
    expect(stateOf(db, RUN)).toBe('stale')
    expect(await approve()).toMatchObject({
      ok: false,
      code: 'SALARY_APPROVE_BLOCKED',
      verdict: { blocking: ['anna Testsson: Beräkning saknas, kör beräkning först'] },
    })

    expect(await revertSalaryRunToDraft(ctx, RUN)).toMatchObject({ ok: true })
    expect(await calculate()).toMatchObject({ ok: true })
    expect(await approve()).toMatchObject({ ok: true })
    expect(payslip()).toMatchObject({ gross_salary: 40000, tax_withheld: 0, net_salary: 40000, avgifter_amount: 0 })
  })

  it('leaves the other runs as they are', async () => {
    const db = fresh()
    const ctx = { supabase: db.supabase, companyId: C, userId: 'u', log: createLogger('test') }
    expect(await unapproveSalaryRun(ctx, APPROVED)).toMatchObject({ ok: true })
    expect(stateOf(db, APPROVED)).toBe('stale')
    expect(stateOf(db, RUN)).toBe('current')
  })

  it('keeps its calculation when the recall is refused', async () => {
    const db = createPayrollFakeDb({
      ...seed(),
      agi_declarations: [{ id: 'agi-1', company_id: C, salary_run_id: APPROVED, salary_run_ids: null, status: 'submitted' }],
    })
    const ctx = { supabase: db.supabase, companyId: C, userId: 'u', log: createLogger('test') }
    expect(await unapproveSalaryRun(ctx, APPROVED)).toMatchObject({ ok: false, code: 'SALARY_RUN_UNAPPROVE_AGI_FILED' })
    expect(stateOf(db, APPROVED)).toBe('current')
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
    'src/lib/sandbox/seed/seed-company.ts', // a seed writes whole runs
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

  it("every write to a run's roster rows or payslip lines holds to the run being before approval", () => {
    // Writers that write past review on purpose, or hold another way.
    const NOT_HELD = new Set([
      'src/lib/salary/run-calculation.ts', // begin_salary_run_save holds the whole save
      'src/lib/salary/create-run.ts', // a new run
      'src/lib/salary/correct-run.ts', // a new correction run
      'src/lib/salary/book-run.ts', // the booking of a paid run
      'src/lib/salary/ytd.ts', // the approval's and the booking's YTD refresh
      'src/lib/salary/payslips/vacation-balance-snapshot.ts', // the approval's and the booking's snapshot
      'src/lib/sandbox/seed/seed-company.ts', // a seed writes whole runs
    ])
    const files = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', 'src'], { encoding: 'utf8' })
      .split('\n')
      .filter((file) => /\.tsx?$/.test(file) && !file.includes('__tests__') && !NOT_HELD.has(file))
    // A comment between the table and the write does not hide it (a line
    // comment runs to its newline, so the pattern has one way to match).
    const write = /from\('(?:salary_line_items|salary_run_employees)'\)(?:\s|\/\/[^\n]*\n)*\.(?:insert|update|upsert|delete)\(/g
    const unheld: string[] = []
    let writes = 0
    for (const file of files) {
      const source = readFileSync(file, 'utf8')
      for (const match of source.matchAll(write)) {
        writes += 1
        // The hold wraps the statement it holds, just before it: whileRunOpen,
        // onlyOpenRuns, or a shared writer's holdWrite (open-run.ts).
        const before = source.slice(Math.max(0, match.index - 120), match.index)
        if (!/(?:whileRunOpen|onlyOpenRuns|holdWrite)\(supabase\.$/.test(before.replace(/\s+/g, ''))) {
          unheld.push(`${file}:${source.slice(0, match.index).split('\n').length}`)
        }
      }
    }
    expect(writes).toBeGreaterThan(15)
    expect(unheld).toEqual([])
  }, 30_000)

  it('every write to an input table of its own names what it reaches', () => {
    // Writes of something no calculation reads, or of a run nobody has calculated.
    const NOT_AN_INPUT: Record<string, number> = {
      'src/lib/salary/pay-types.ts': 1, // a new pay type: no input names it yet
      'src/lib/sandbox/seed/seed-company.ts': 99, // a seed writes whole runs
    }
    const files = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', 'src'], { encoding: 'utf8' })
      .split('\n')
      .filter((file) => /\.tsx?$/.test(file) && !file.includes('__tests__'))
    const tables = INPUT_TABLES.filter((table) => table !== 'salary_line_items')
    const write = new RegExp(`from\\('(?:${tables.join('|')})'\\)(?:\\s|//[^\\n]*\\n)*\\.(?:insert|update|upsert|delete)\\(`, 'g')
    const unnamed: string[] = []
    let writes = 0
    for (const file of files) {
      const source = readFileSync(file, 'utf8')
      let allowed = NOT_AN_INPUT[file] ?? 0
      for (const match of source.matchAll(write)) {
        writes += 1
        const before = source.slice(Math.max(0, match.index - 120), match.index).replace(/\s+/g, '')
        // Wrapped, or built first and wrapped where it is sent.
        const built = /(?:const|let)(\w+)=(?:ctx\.)?supabase\.$/.exec(before)
        if (/clearsOpenRuns\(supabase\.$/.test(before)) continue
        if (built && source.includes(`clearsOpenRuns(${built[1]}`)) continue
        if (allowed-- > 0) continue
        unnamed.push(`${file}:${source.slice(0, match.index).split('\n').length}`)
      }
    }
    expect(writes).toBeGreaterThan(20)
    expect(unnamed).toEqual([])
  }, 30_000)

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
