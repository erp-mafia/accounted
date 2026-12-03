/**
 * Engångsskatt when a payslip's deductions exceed the pay outside the
 * engångsbelopp: the rest comes off the engångsbelopp, and with several
 * percentages the run is refused by name instead of guessing which amount
 * to reduce (one-off-tax.ts splitTaxableIncome). Real orchestration and
 * engine over the fake database, as the golden fixture.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createLogger } from '@/lib/logger'
import { clearTaxTableCache } from '../tax-tables'
import { createPayrollFakeDb, type Row } from './payroll-fake-db'
import { draftRun, employee, line, PAYROLL_CONFIG_2026, rosterRow, skatteverketFetch } from './payroll-fixtures'
import { runSalaryCalculation } from '../run-calculation'
import { ONE_OFF_TAX_SEVERAL_RATES_MESSAGE } from '../one-off-tax'

const CO = 'company-one-off'
const RUN = 'run-one-off-2026-12'

function seed(oneOffLines: Array<{ id: string; itemType: string; amount: number; percent: number }>): Record<string, Row[]> {
  const ella = employee(CO, 'emp-ella', { first_name: 'Ella', monthly_salary: 1000 })
  const sre = `sre-${RUN}-emp-ella`
  return {
    salary_payroll_config: [PAYROLL_CONFIG_2026],
    company_settings: [],
    salary_runs: [draftRun(CO, RUN, { period_year: 2026, period_month: 12, payment_date: '2026-12-21' })],
    employees: [ella],
    salary_run_employees: [rosterRow(CO, RUN, ella)],
    salary_line_items: [
      ...oneOffLines.map((l, i) =>
        line(CO, sre, l.id, {
          item_type: l.itemType,
          description: l.id,
          amount: l.amount,
          one_off_tax_percent: l.percent,
          is_vacation_basis: false,
          sort_order: 10 + i,
        }),
      ),
      line(CO, sre, 'li-deduction', {
        item_type: 'gross_deduction_other',
        description: 'Bruttolöneavdrag',
        amount: -3000,
        is_gross_deduction: true,
        is_vacation_basis: false,
        sort_order: 50,
      }),
    ],
    employee_benefits: [],
    employee_recurring_lines: [],
  }
}

async function calculate(rows: Record<string, Row[]>) {
  const db = createPayrollFakeDb(rows)
  const result = await runSalaryCalculation({
    supabase: db.supabase,
    companyId: CO,
    salaryRunId: RUN,
    log: createLogger('test/run-calculation-one-off-tax'),
    requestId: 'req_one_off',
  })
  return { db, result }
}

describe('runSalaryCalculation: engångsskatt after deductions larger than the regular pay', () => {
  beforeEach(() => {
    clearTaxTableCache()
    vi.stubGlobal('fetch', vi.fn(skatteverketFetch))
  })
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('takes the engångsskatt on the bonus less what the regular pay could not absorb', async () => {
    const { db, result } = await calculate(seed([{ id: 'li-bonus', itemType: 'bonus', amount: 10000, percent: 30 }]))
    expect(result.ok).toBe(true)
    const [row] = db.rows('salary_run_employees')
    // 1 000 kr pay absorbs 1 000 kr of the 3 000 kr deduction; the bonus
    // carries the other 2 000 kr, so 30 % of 8 000 kr.
    expect(row.taxable_income).toBe(8000)
    expect(row.tax_withheld).toBe(2400)
  })

  it('refuses the run by name when the engångsbelopp have different percentages', async () => {
    const { result } = await calculate(
      seed([
        { id: 'li-bonus', itemType: 'bonus', amount: 5000, percent: 30 },
        { id: 'li-commission', itemType: 'commission', amount: 5000, percent: 34 },
      ]),
    )
    expect(result).toMatchObject({
      ok: false,
      code: 'VALIDATION_ERROR',
      details: { reason: 'one_off_tax_several_rates', issues: [`Ella Testsson: ${ONE_OFF_TAX_SEVERAL_RATES_MESSAGE}`] },
    })
  })
})
