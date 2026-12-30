/**
 * Pay inputs in the calculation (lib/salary/pay-inputs.ts): rows another
 * system sent (OB hours, a bonus, traktamente) become payslip lines through
 * the company's pay types when the run whose window holds their date is
 * calculated, are derived again on every calculation, and carry their input
 * as source_pay_input_id.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createLogger } from '@/lib/logger'
import { clearTaxTableCache } from '../tax-tables'
import { createPayrollFakeDb, type Row } from './payroll-fake-db'
import { draftRun, employee, line, PAYROLL_CONFIG_2026, rosterRow, skatteverketFetch } from './payroll-fixtures'
import { OWN_HOURLY_SALARY_INPUT_MESSAGE } from '../pay-inputs'
import { runSalaryCalculation } from '../run-calculation'

const C = 'company-inputs'
const OCTOBER = 'run-2026-10'
const NOVEMBER = 'run-2026-11'

function payType(id: string, overrides: Row = {}): Row {
  return {
    id,
    company_id: C,
    code: 'OB1',
    name: 'OB kväll',
    item_type: 'other',
    account_number: null,
    default_unit_price: 38.5,
    is_active: true,
    ...overrides,
  }
}

function input(id: string, overrides: Row = {}): Row {
  return {
    id,
    company_id: C,
    employee_id: 'emp-anna',
    pay_type_id: 'pt-ob1',
    input_date: '2026-11-14',
    quantity: 10,
    unit_price: null,
    amount: null,
    description: null,
    dimensions: {},
    source: 'planday',
    external_ref: '',
    carried_to_run_id: null,
    ...overrides,
  }
}

/**
 * A booked October (window October) and a November draft (window November).
 * Anna earns 42 000 kr a month, or with `hourly` 200 kr an hour for the
 * 160 hours set on the run row.
 */
function scenario(opts: { inputs?: Row[]; payTypes?: Row[]; novemberRun?: Row; hourly?: boolean } = {}) {
  const emp = employee(
    C,
    'emp-anna',
    opts.hourly
      ? { first_name: 'Anna', salary_type: 'hourly', monthly_salary: 0, hourly_rate: 200 }
      : { first_name: 'Anna', monthly_salary: 42000 },
  )
  const runs = [
    draftRun(C, OCTOBER, {
      status: 'booked',
      period_year: 2026,
      period_month: 10,
      payment_date: '2026-10-23',
      deviation_period_start: '2026-10-01',
      deviation_period_end: '2026-10-31',
    }),
    opts.novemberRun ??
      draftRun(C, NOVEMBER, {
        period_year: 2026,
        period_month: 11,
        payment_date: '2026-11-25',
        deviation_period_start: '2026-11-01',
        deviation_period_end: '2026-11-30',
      }),
  ]
  const sre = rosterRow(C, NOVEMBER, emp, opts.hourly ? { hours_worked: 160 } : {})
  return {
    sreId: sre.id as string,
    seed: {
      salary_payroll_config: [PAYROLL_CONFIG_2026],
      company_settings: [{ company_id: C, salary_net_rounding: false, salary_calculation_policy: {} }],
      salary_runs: runs,
      employees: [emp],
      salary_run_employees: [sre],
      salary_line_items: [
        opts.hourly
          ? line(C, sre.id as string, 'li-base', { item_type: 'hourly_salary', description: 'Timlön', quantity: 160, unit_price: 200, amount: 32000 })
          : line(C, sre.id as string, 'li-base', { item_type: 'monthly_salary', description: 'Grundlön', amount: 42000 }),
      ],
      employee_opening_balances: [],
      salary_absence_days: [],
      salary_worked_days: [],
      shift_premium_rules: [],
      employee_benefits: [],
      employee_recurring_lines: [],
      salary_pay_types: opts.payTypes ?? [payType('pt-ob1')],
      salary_pay_inputs: opts.inputs ?? [],
    } as Record<string, Row[]>,
  }
}

async function calculate(s: ReturnType<typeof scenario>, db = createPayrollFakeDb(s.seed)) {
  const result = await runSalaryCalculation({
    supabase: db.supabase,
    companyId: C,
    salaryRunId: NOVEMBER,
    log: createLogger('test/run-calculation-pay-inputs'),
    requestId: 'req_pay_inputs',
  })
  const sre = db.rows('salary_run_employees').find((row) => row.id === s.sreId)!
  const lines = db
    .rows('salary_line_items')
    .filter((li) => li.salary_run_employee_id === s.sreId && li.item_type !== 'monthly_salary')
  return { db, result, sre, lines }
}

describe('runSalaryCalculation: pay inputs', () => {
  beforeEach(() => {
    clearTaxTableCache()
    vi.stubGlobal('fetch', vi.fn(skatteverketFetch))
  })
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it("pays an input in the run's window through its pay type, priced at the pay type's default price", async () => {
    const without = await calculate(scenario())
    const { result, sre, lines } = await calculate(
      scenario({ inputs: [input('in-1', { dimensions: { '1': '100' } })] }),
    )

    expect(result.ok).toBe(true)
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatchObject({
      item_type: 'other',
      description: 'OB kväll',
      quantity: 10,
      unit_price: 38.5,
      amount: 385,
      pay_type_id: 'pt-ob1',
      source_pay_input_id: 'in-1',
      dimensions: { '1': '100' },
      is_taxable: true,
      is_avgift_basis: true,
    })
    expect(sre.gross_salary).toBe((without.sre.gross_salary as number) + 385)
  })

  it('saves an input beside a row the calculation derives itself, which names no dimensions', async () => {
    const s = scenario({ inputs: [input('in-1', { dimensions: { '1': '100' } })] })
    s.seed.employee_recurring_lines = [
      {
        id: 'rl-1',
        company_id: C,
        employee_id: 'emp-anna',
        item_type: 'other',
        description: 'Fast tillägg',
        amount: 1200,
        quantity: null,
        unit_price: null,
        account_number: null,
        is_active: true,
        valid_from: '2026-01-01',
        valid_to: null,
      },
    ]
    const { result, lines } = await calculate(s)

    expect(result).toMatchObject({ ok: true })
    const own = lines.find((li) => li.source_pay_input_id === 'in-1')
    const recurring = lines.find((li) => li.description === 'Fast tillägg')
    expect(own).toMatchObject({ amount: 385, dimensions: { '1': '100' } })
    expect(recurring).toMatchObject({ amount: 1200, dimensions: {} })
  })

  it('derives the line again on every calculation, never a second copy', async () => {
    const s = scenario({ inputs: [input('in-1')] })
    const db = createPayrollFakeDb(s.seed)
    await calculate(s, db)
    const { lines } = await calculate(s, db)
    expect(lines.filter((li) => li.source_pay_input_id === 'in-1')).toHaveLength(1)
  })

  it('uses the input\'s own price, amount and text over the pay type\'s', async () => {
    const { lines } = await calculate(
      scenario({
        payTypes: [payType('pt-ob1'), payType('pt-bonus', { code: 'BONUS', name: 'Bonus', item_type: 'bonus', default_unit_price: null })],
        inputs: [
          input('in-price', { unit_price: 41, quantity: 2 }),
          input('in-bonus', { pay_type_id: 'pt-bonus', quantity: null, amount: 2500, description: 'Försäljningsbonus Q4' }),
        ],
      }),
    )
    const byInput = new Map(lines.map((li) => [li.source_pay_input_id, li]))
    expect(byInput.get('in-price')).toMatchObject({ amount: 82, unit_price: 41 })
    expect(byInput.get('in-bonus')).toMatchObject({ item_type: 'bonus', amount: 2500, description: 'Försäljningsbonus Q4' })
  })

  it('stores a deduction from a quantity negative, as a hand-entered line', async () => {
    const { lines } = await calculate(
      scenario({
        payTypes: [payType('pt-lunch', { code: 'LUNCH', name: 'Lunchavdrag', item_type: 'gross_deduction_other', default_unit_price: 55 })],
        inputs: [input('in-lunch', { pay_type_id: 'pt-lunch', quantity: 4 })],
      }),
    )
    expect(lines[0]).toMatchObject({ item_type: 'gross_deduction_other', amount: -220 })
  })

  it("leaves an input dated outside the window to the run that reads it, and pays one carried here naming its date", async () => {
    const { lines } = await calculate(
      scenario({
        inputs: [
          input('in-december', { input_date: '2026-12-02' }),
          input('in-late', { input_date: '2026-10-20', carried_to_run_id: NOVEMBER }),
        ],
      }),
    )
    expect(lines.map((li) => li.source_pay_input_id)).toEqual(['in-late'])
    expect(lines[0].description).toBe('OB kväll (2026-10-20)')
  })

  it('refuses by name an input its pay type no longer prices', async () => {
    const { result, lines } = await calculate(
      scenario({
        // The pay type was moved onto a line type the calculation owns after the input was sent.
        payTypes: [payType('pt-ob1', { item_type: 'ob_weekday_evening' })],
        inputs: [input('in-1')],
      }),
    )
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.code).toBe('PAY_INPUT_NOT_PRICEABLE')
    expect(result.details).toMatchObject({ salary_pay_input_id: 'in-1', reason: 'pay_type_not_allowed', employee_name: expect.stringContaining('Anna') })
    expect(lines).toHaveLength(0)
  })

  // Timlön is the one line type whose meaning depends on the payslip
  // (line-item-roles.ts): extra hours on a monthly-paid payslip, Step 1's own
  // display on an hourly one, which the engine never reads as pay.
  const MERTID = payType('pt-mer', { code: 'MER', name: 'Mertid', item_type: 'hourly_salary', default_unit_price: 200 })

  it('never prints a Timlön input it does not pay: paid on top on a monthly payslip, refused on an hourly one', async () => {
    for (const hourly of [false, true]) {
      const without = await calculate(scenario({ hourly, payTypes: [MERTID] }))
      const withInput = await calculate(scenario({ hourly, payTypes: [MERTID], inputs: [input('in-mer', { pay_type_id: 'pt-mer' })] }))
      const printed = withInput.db.rows('salary_line_items').filter((li) => li.source_pay_input_id)
      const printedAmount = printed.reduce((sum, li) => sum + (li.amount as number), 0)
      const pay = hourly ? 'hourly' : 'monthly'
      if (withInput.result.ok) {
        expect(withInput.sre.gross_salary, pay).toBe((without.sre.gross_salary as number) + printedAmount)
      } else {
        expect(printed, pay).toEqual([])
      }
      expect(withInput.result.ok, pay).toBe(!hourly)
    }
  })

  it('pays a Timlön input on a monthly payslip as mertid, 10 h x 200 kr on top of the salary', async () => {
    const { result, sre, lines } = await calculate(scenario({ payTypes: [MERTID], inputs: [input('in-mer', { pay_type_id: 'pt-mer' })] }))
    expect(result.ok).toBe(true)
    expect(lines).toEqual([expect.objectContaining({ item_type: 'hourly_salary', quantity: 10, unit_price: 200, amount: 2000, source_pay_input_id: 'in-mer' })])
    expect(sre.gross_salary).toBe(44000)
  })

  it('refuses by name a Timlön input on an hourly payslip: the run prices that timlön from the worked hours', async () => {
    const { result, db } = await calculate(
      scenario({ hourly: true, payTypes: [MERTID], inputs: [input('in-mer', { pay_type_id: 'pt-mer' })] }),
    )
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.code).toBe('PAY_INPUT_NOT_PRICEABLE')
    expect(result.details).toMatchObject({
      salary_pay_input_id: 'in-mer',
      reason: 'pay_type_not_allowed',
      message: OWN_HOURLY_SALARY_INPUT_MESSAGE,
      employee_name: expect.stringContaining('Anna'),
    })
    expect(db.rows('salary_line_items').filter((li) => li.source_pay_input_id)).toHaveLength(0)
  })

  it('judges a Timlön input by the pay type the employee has now: mertid once they moved to monthly pay, while the run row still says hourly', async () => {
    const s = scenario({ payTypes: [MERTID], inputs: [input('in-mer', { pay_type_id: 'pt-mer' })] })
    // The run row predates the move: its snapshot and its display row are still hourly.
    s.seed.salary_run_employees = [{ ...s.seed.salary_run_employees[0], salary_type: 'hourly' }]
    s.seed.salary_line_items = [line(C, s.sreId, 'li-base', { item_type: 'hourly_salary', description: 'Timlön', amount: 0 })]
    const { result, db, sre } = await calculate(s)
    expect(result.ok).toBe(true)
    expect(sre.gross_salary).toBe(44000)
    // Kept through the swap of the old Timlön display row for a Grundlön row.
    expect(db.rows('salary_line_items').filter((li) => li.source_pay_input_id)).toEqual([
      expect.objectContaining({ item_type: 'hourly_salary', amount: 2000 }),
    ])
  })

  it('prices no input on a run whose pay lines are given', async () => {
    const { result, lines } = await calculate(
      scenario({
        inputs: [input('in-1')],
        novemberRun: draftRun(C, NOVEMBER, {
          period_year: 2026,
          period_month: 11,
          payment_date: '2026-11-25',
          deviation_period_start: '2026-11-01',
          deviation_period_end: '2026-11-30',
          external_pay_lines: true,
        }),
      }),
    )
    expect(result.ok).toBe(true)
    expect(lines.filter((li) => li.source_pay_input_id)).toHaveLength(0)
  })
})
