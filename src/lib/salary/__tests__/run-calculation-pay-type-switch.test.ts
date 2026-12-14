/**
 * A Grundlön or Timlön row typed by hand as pay on top, when the employee
 * moves to the pay type whose base line that row's type is, while the run is
 * a draft.
 *
 * On a monthly payslip a Timlön row is mertid, paid on top of the salary; on
 * an hourly payslip Timlön is Step 1's own display, which the engine never
 * reads as pay and the calculation writes again from the worked hours
 * (line-item-roles.ts isBaseSalaryDisplayLine). The other way round, a
 * Grundlön row is pay on top on an hourly payslip and the display on a
 * monthly one. The payslip-line commands refuse the display's type when the
 * row is entered (payslip-lines.ts ownBaseSalaryLineRefusal), and a pay input
 * of that kind stops the calculation by name (PAY_INPUT_NOT_PRICEABLE). A row
 * entered before the move must not be dropped, or printed and never paid.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createLogger } from '@/lib/logger'
import { clearTaxTableCache } from '../tax-tables'
import { createPayrollFakeDb, type Row } from './payroll-fake-db'
import { draftRun, employee, line, PAYROLL_CONFIG_2026, rosterRow, skatteverketFetch } from './payroll-fixtures'
import { runSalaryCalculation } from '../run-calculation'
import { createPayslipLine, deletePayslipLine } from '../payslip-lines'
import { addEmployeeToRun } from '../run-employees'

const C = 'company-switch'
const NOVEMBER = 'run-2026-11'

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
 * Anna's run row was made while she was paid monthly, 42 000 kr, and her
 * payslip has a Mertid row typed by hand: 10 h x 200 kr. She is paid by the
 * hour now, 200 kr.
 */
function monthlyToHourly(workedDays: Row[]) {
  const emp = employee(C, 'emp-anna', { first_name: 'Anna', salary_type: 'hourly', monthly_salary: 0, hourly_rate: 200 })
  const sre = rosterRow(C, NOVEMBER, emp, { salary_type: 'monthly', monthly_salary: 42000 })
  return seedWith(emp, sre, [
    line(C, sre.id as string, 'li-base', { item_type: 'monthly_salary', description: 'Grundlön', amount: 42000 }),
    line(C, sre.id as string, 'li-hand', { item_type: 'hourly_salary', description: 'Mertid', quantity: 10, unit_price: 200, amount: 2000, sort_order: 10 }),
  ], workedDays)
}

/**
 * Anna's run row was made while she was paid by the hour, 200 kr for 160 h,
 * and her payslip has a Grundlön row typed by hand: a fixed 3 000 kr on top.
 * She is paid monthly now, 42 000 kr.
 */
function hourlyToMonthly() {
  const emp = employee(C, 'emp-anna', { first_name: 'Anna', monthly_salary: 42000 })
  const sre = rosterRow(C, NOVEMBER, emp, { salary_type: 'hourly', monthly_salary: 0, hours_worked: 160 })
  return seedWith(emp, sre, [
    line(C, sre.id as string, 'li-base', { item_type: 'hourly_salary', description: 'Timlön', quantity: 160, unit_price: 200, amount: 32000 }),
    line(C, sre.id as string, 'li-hand', { item_type: 'monthly_salary', description: 'Fast tillägg', amount: 3000, sort_order: 10 }),
  ], [])
}

function seedWith(emp: Row, sre: Row, lines: Row[], workedDays: Row[]) {
  return {
    sreId: sre.id as string,
    seed: {
      salary_payroll_config: [PAYROLL_CONFIG_2026],
      company_settings: [{ company_id: C, salary_net_rounding: false, salary_calculation_policy: {} }],
      salary_runs: [
        draftRun(C, NOVEMBER, {
          period_year: 2026,
          period_month: 11,
          payment_date: '2026-11-25',
          deviation_period_start: '2026-11-01',
          deviation_period_end: '2026-11-30',
        }),
      ],
      employees: [emp],
      salary_run_employees: [sre],
      salary_line_items: lines,
      employee_opening_balances: [],
      salary_absence_days: [],
      salary_worked_days: workedDays,
      shift_premium_rules: [],
      employee_benefits: [],
      employee_recurring_lines: [],
      salary_pay_types: [],
      salary_pay_inputs: [],
    } as Record<string, Row[]>,
  }
}

async function calculate(s: ReturnType<typeof seedWith>) {
  const db = createPayrollFakeDb(s.seed)
  const result = await runSalaryCalculation({
    supabase: db.supabase,
    companyId: C,
    salaryRunId: NOVEMBER,
    log: createLogger('test/run-calculation-pay-type-switch'),
    requestId: 'req_pay_type_switch',
  })
  const sre = db.rows('salary_run_employees').find((row) => row.id === s.sreId)!
  const lines = db.rows('salary_line_items').filter((li) => li.salary_run_employee_id === s.sreId)
  return { result, sre, lines }
}

describe('runSalaryCalculation: a hand-typed base-salary row when the pay type changes on a draft', () => {
  beforeEach(() => {
    clearTaxTableCache()
    vi.stubGlobal('fetch', vi.fn(skatteverketFetch))
  })
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  const cases = [
    { name: 'monthly to hourly, with worked hours in the calendar', seed: () => monthlyToHourly([workedDay('2026-11-02', 8), workedDay('2026-11-03', 8)]) },
    { name: 'monthly to hourly, with no hours yet', seed: () => monthlyToHourly([]) },
    { name: 'hourly to monthly', seed: () => hourlyToMonthly() },
  ]

  it('pays the Timlön row on top while the employee is still paid monthly', async () => {
    const s = monthlyToHourly([])
    s.seed.employees = [employee(C, 'emp-anna', { first_name: 'Anna', monthly_salary: 42000 })]
    const { result, sre, lines } = await calculate(s)
    expect(result.ok).toBe(true)
    expect(sre.gross_salary).toBe(44000)
    expect(lines.find((li) => li.id === 'li-hand')).toMatchObject({ item_type: 'hourly_salary', amount: 2000 })
  })

  it('swaps a payslip whose old display row is already gone: the Timlön row there is the display an earlier swap wrote', async () => {
    // A calculation swapped the lines and was refused before it saved the run row (step 9e).
    const s = monthlyToHourly([workedDay('2026-11-02', 8), workedDay('2026-11-03', 8)])
    s.seed.salary_line_items = [
      line(C, s.sreId, 'li-display', { item_type: 'hourly_salary', description: 'Timlön', quantity: null, unit_price: 200, amount: 0 }),
    ]
    const { result, sre, lines } = await calculate(s)
    expect(result.ok).toBe(true)
    expect(sre).toMatchObject({ salary_type: 'hourly', gross_salary: 3200 })
    expect(lines).toEqual([expect.objectContaining({ item_type: 'hourly_salary', quantity: 16, amount: 3200 })])
  })

  it('swaps a payslip an interrupted swap left without a base row', async () => {
    // The swap deletes the old display row before it inserts the new one.
    const s = monthlyToHourly([workedDay('2026-11-02', 8), workedDay('2026-11-03', 8)])
    s.seed.salary_line_items = []
    const { result, sre, lines } = await calculate(s)
    expect(result.ok).toBe(true)
    expect(sre).toMatchObject({ salary_type: 'hourly', gross_salary: 3200 })
    expect(lines).toEqual([expect.objectContaining({ item_type: 'hourly_salary', quantity: 16, amount: 3200 })])
  })

  it('leaves a run whose pay lines are given to its own rules: its rows are never swapped', async () => {
    const s = monthlyToHourly([])
    s.seed.salary_runs = [{ ...s.seed.salary_runs[0], external_pay_lines: true }]
    const { result } = await calculate(s)
    expect(result).not.toMatchObject({ details: { reason: 'pay_type_swap_takes_over_line' } })
  })

  for (const { name, seed } of cases) {
    it(`${name}: refuses the calculation by name and leaves the row as typed`, async () => {
      const s = seed()
      const typed = s.seed.salary_line_items.find((li) => li.id === 'li-hand')!
      const { result, lines } = await calculate(s)

      expect(lines.find((li) => li.id === 'li-hand')).toMatchObject({ item_type: typed.item_type, amount: typed.amount })
      expect(result).toMatchObject({ ok: false, code: 'VALIDATION_ERROR', details: { reason: 'pay_type_swap_takes_over_line', salary_line_item_ids: ['li-hand'] } })
      if (result.ok) return
      expect(JSON.stringify(result.details)).toContain('Anna')
      expect(JSON.stringify(result.details)).toContain(typed.description as string)
    })
  }

  // The payslip's own Grundlön or Timlön row is how the switch tells the
  // typed row from the display. Deleted through the line command first, the
  // switch would take the typed row over without a word.
  for (const { name, seed } of cases) {
    it(`${name}: the payslip's own display row cannot be deleted first, so the switch still refuses by name`, async () => {
      const s = seed()
      const typed = s.seed.salary_line_items.find((li) => li.id === 'li-hand')!
      const today = s.seed.employees[0]
      const runRow = s.seed.salary_run_employees[0]
      const db = createPayrollFakeDb(s.seed)
      // While the employee is still paid as the run row says, through the line command.
      db.edit('employees', 'emp-anna', { salary_type: runRow.salary_type, hourly_rate: 200 })
      const deleted = await deletePayslipLine(db.supabase, { companyId: C, salaryRunId: NOVEMBER, lineId: 'li-base' })
      // Then the move to the other pay type, and the calculation.
      db.edit('employees', 'emp-anna', { salary_type: today.salary_type, hourly_rate: today.hourly_rate })
      const result = await runSalaryCalculation({
        supabase: db.supabase,
        companyId: C,
        salaryRunId: NOVEMBER,
        log: createLogger('test/run-calculation-pay-type-switch'),
        requestId: 'req_pay_type_switch',
      })
      const lines = db.rows('salary_line_items').filter((li) => li.salary_run_employee_id === s.sreId)

      expect(lines.find((li) => li.id === 'li-hand')).toMatchObject({ item_type: typed.item_type, amount: typed.amount })
      expect(result).toMatchObject({ ok: false, code: 'VALIDATION_ERROR', details: { reason: 'pay_type_swap_takes_over_line', salary_line_item_ids: ['li-hand'] } })
      expect(deleted).toMatchObject({ ok: false, code: 'VALIDATION_ERROR', details: { field: 'item_type' } })
    })
  }

  // Nor is a payslip ever left without that row: an employee added to the
  // run whose Grundlön row could not be written is not on the run, and the
  // add can be made again.
  it('an add whose Grundlön row could not be written leaves no payslip, so the switch still refuses by name', async () => {
    const s = monthlyToHourly([workedDay('2026-11-02', 8), workedDay('2026-11-03', 8)])
    let seedFails = true
    const db = createPayrollFakeDb(
      {
        ...s.seed,
        employees: [employee(C, 'emp-anna', { first_name: 'Anna', monthly_salary: 42000 })],
        salary_run_employees: [],
        salary_line_items: [],
      },
      {
        failOn: ({ table, op }) => {
          if (!(seedFails && table === 'salary_line_items' && op === 'insert')) return false
          seedFails = false
          return true
        },
      },
    )
    const add = () => addEmployeeToRun(db.supabase, { companyId: C, salaryRunId: NOVEMBER, employeeId: 'emp-anna' })

    expect(await add()).toMatchObject({ ok: false, code: 'INTERNAL_ERROR' })
    expect(db.rows('salary_run_employees')).toEqual([])
    const added = await add()
    expect(added.ok).toBe(true)
    // Mertid typed on top while she is paid monthly, then the move to hourly pay.
    const mertid = await createPayslipLine(db.supabase, {
      companyId: C,
      salaryRunId: NOVEMBER,
      target: { employeeId: 'emp-anna' },
      input: { item_type: 'hourly_salary', description: 'Mertid', quantity: 10, unit_price: 200, amount: 2000, sort_order: 10 },
    })
    if (!mertid.ok) throw new Error(`Mertid refused: ${mertid.code}`)
    db.edit('employees', 'emp-anna', { salary_type: 'hourly', monthly_salary: 0, hourly_rate: 200 })
    const result = await runSalaryCalculation({
      supabase: db.supabase,
      companyId: C,
      salaryRunId: NOVEMBER,
      log: createLogger('test/run-calculation-pay-type-switch'),
      requestId: 'req_pay_type_switch',
    })

    expect(db.rows('salary_line_items').find((li) => li.description === 'Mertid')).toMatchObject({ item_type: 'hourly_salary', amount: 2000 })
    expect(result).toMatchObject({ ok: false, code: 'VALIDATION_ERROR', details: { reason: 'pay_type_swap_takes_over_line', salary_line_item_ids: [mertid.data.id] } })
  })

  it('keeps the payslip and a line another command added to it while the add was failing', async () => {
    const s = monthlyToHourly([])
    let concurrent: Promise<unknown> | null = null
    const db = createPayrollFakeDb(
      {
        ...s.seed,
        employees: [employee(C, 'emp-anna', { first_name: 'Anna', monthly_salary: 42000 })],
        salary_run_employees: [],
        salary_line_items: [],
      },
      {
        // The add's Grundlön row fails...
        failOn: ({ table, op, values }) =>
          table === 'salary_line_items' && op === 'insert' && (values as Row).description === 'Grundlön',
        // ...after another request has added Mertid to the payslip the add just wrote.
        beforeStatement: async ({ table, op }) => {
          if (table !== 'salary_line_items' || op !== 'insert' || concurrent) return
          concurrent = createPayslipLine(db.supabase, {
            companyId: C,
            salaryRunId: NOVEMBER,
            target: { employeeId: 'emp-anna' },
            input: { item_type: 'hourly_salary', description: 'Mertid', quantity: 10, unit_price: 200, amount: 2000, sort_order: 10 },
          })
          await concurrent
        },
      },
    )

    const added = await addEmployeeToRun(db.supabase, { companyId: C, salaryRunId: NOVEMBER, employeeId: 'emp-anna' })

    expect(added).toMatchObject({ ok: false, code: 'INTERNAL_ERROR' })
    expect(await concurrent).toMatchObject({ ok: true })
    expect(db.rows('salary_run_employees')).toHaveLength(1)
    expect(db.rows('salary_line_items')).toEqual([expect.objectContaining({ description: 'Mertid', amount: 2000 })])
  })
})
