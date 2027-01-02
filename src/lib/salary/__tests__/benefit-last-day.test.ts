/**
 * The months a standing förmån is in the pay of, once it has ended or been
 * removed: the car's last calendar month (IL 61 kap. 9 §), and a correction of
 * a month the förmån was paid in.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createLogger } from '@/lib/logger'
import { benefitsOnPayday } from '../benefits'
import { runSalaryCalculation } from '../run-calculation'
import { clearTaxTableCache } from '../tax-tables'
import { createPayrollFakeDb, type Row } from './payroll-fake-db'
import { draftRun, employee, line, PAYROLL_CONFIG_2026, rosterRow, skatteverketFetch } from './payroll-fixtures'

const CO = 'company-benefit-last-day'
const ada = employee(CO, 'emp-ada', { first_name: 'Ada' })

const benefit = (id: string, fields: Row): Row => ({
  id,
  employee_id: 'emp-ada',
  company_id: CO,
  benefit_type: 'car',
  description: 'Volvo',
  monthly_value: 5000,
  valid_from: '2026-01-01',
  valid_to: null,
  metadata: {},
  is_active: true,
  created_at: `2026-01-01T09:00:0${id.length % 10}Z`,
  updated_at: '2026-01-01T09:00:00Z',
  ...fields,
})

beforeEach(() => {
  clearTaxTableCache()
  vi.stubGlobal('fetch', vi.fn(skatteverketFetch))
})
afterEach(() => {
  vi.unstubAllGlobals()
})

async function calculate(db: ReturnType<typeof createPayrollFakeDb>, runId: string) {
  const result = await runSalaryCalculation({
    supabase: db.supabase,
    companyId: CO,
    salaryRunId: runId,
    log: createLogger('test'),
    requestId: 'req_benefit',
  })
  if (!result.ok) throw new Error(`${result.code}: ${JSON.stringify(result.details)}`)
  const payslip = db.rows('salary_run_employees').find((row) => row.salary_run_id === runId)!
  return { result, benefits: payslip.benefit_values, basis: payslip.avgifter_basis }
}

describe('the month a benefit ends in', () => {
  const pay = async (paymentDate: string, benefits: Row[]) => {
    const [year, month] = paymentDate.split('-').map(Number)
    const db = createPayrollFakeDb({
      salary_payroll_config: [PAYROLL_CONFIG_2026],
      company_settings: [],
      salary_runs: [draftRun(CO, 'run', { period_year: year, period_month: month, payment_date: paymentDate })],
      employees: [ada],
      salary_run_employees: [rosterRow(CO, 'run', ada)],
      salary_line_items: [],
      employee_benefits: benefits,
      employee_recurring_lines: [],
    })
    return calculate(db, 'run')
  }

  it('a car handed back before payday is taxed for the whole month, and not for the next', async () => {
    const handedBack = [benefit('car', { valid_to: '2026-05-15' })]
    expect(await pay('2026-04-24', handedBack)).toMatchObject({ benefits: 5000, basis: 35000 })
    expect(await pay('2026-05-25', handedBack)).toMatchObject({ benefits: 5000, basis: 35000 })
    expect(await pay('2026-06-25', handedBack)).toMatchObject({ benefits: 0, basis: 30000 })
  })

  it('a change of car within the month is one car in the pay', async () => {
    const changed = [benefit('old', { valid_to: '2026-05-15' }), benefit('new', { description: 'Saab', monthly_value: 4000, valid_from: '2026-05-16' })]
    expect(await pay('2026-05-25', changed)).toMatchObject({ benefits: 4000 })
  })

  it('any other benefit goes by its dates and the payday', async () => {
    expect(await pay('2026-05-25', [benefit('meals', { benefit_type: 'meals', valid_to: '2026-05-15' })])).toMatchObject({ benefits: 0 })
    expect(await pay('2026-05-25', [benefit('meals', { benefit_type: 'meals', valid_to: '2026-05-25' })])).toMatchObject({ benefits: 5000 })
  })
})

describe('benefitsOnPayday', () => {
  const on = (payday: string, ...rows: Array<[id: string, valid_to: string | null, benefit_type?: string]>) =>
    benefitsOnPayday(rows.map(([id, valid_to, benefit_type = 'car']) => ({ id, valid_to, benefit_type })), payday).map((row) => row.id)

  it('counts a car in the month it ends in, however early, and in none after', () => {
    expect(on('2027-01-25', ['a', '2027-01-01'])).toEqual(['a'])
    expect(on('2027-01-25', ['a', '2026-12-31'])).toEqual([])
    expect(on('2027-02-25', ['a', '2027-01-31'])).toEqual([])
  })

  it('counts one of the cars that followed each other in a month, and both of two handed back together', () => {
    expect(on('2027-01-25', ['a', '2027-01-10'], ['b', null])).toEqual(['b'])
    expect(on('2027-01-25', ['a', '2027-01-10'], ['b', '2027-01-20'])).toEqual(['b'])
    expect(on('2027-01-25', ['a', '2027-01-15'], ['b', '2027-01-15'])).toEqual(['a', 'b'])
    expect(on('2027-01-25', ['a', null], ['b', null])).toEqual(['a', 'b'])
  })

  it('leaves every other benefit to its last day', () => {
    expect(on('2027-01-25', ['a', '2027-01-24', 'meals'], ['b', '2027-01-25', 'bike'], ['c', null, 'other'], ['d', '2027-01-15'])).toEqual(['b', 'c', 'd'])
  })
})

describe('a correction of a month the benefit was paid in', () => {
  const CORRECTION = 'run-correction'
  const books = (...registered: Row[]) => {
    const april = { period_year: 2026, period_month: 4, payment_date: '2026-04-24' }
    const paid = rosterRow(CO, 'run-april', ada, { benefit_values: 5000 })
    const copied = rosterRow(CO, CORRECTION, ada)
    const volvo = (sreId: string) =>
      line(CO, sreId, `line-${sreId}`, { item_type: 'benefit_car', description: 'Volvo', quantity: 1, amount: 5000, source_benefit_id: 'car' })
    return createPayrollFakeDb({
      salary_payroll_config: [PAYROLL_CONFIG_2026],
      company_settings: [],
      // As correct-run.ts leaves them: the paid run marked corrected, its rows copied to the draft.
      salary_runs: [
        draftRun(CO, 'run-april', { ...april, status: 'corrected' }),
        draftRun(CO, CORRECTION, { ...april, is_correction: true, corrects_run_id: 'run-april' }),
      ],
      employees: [ada],
      salary_run_employees: [paid, copied],
      salary_line_items: [volvo(paid.id as string), volvo(copied.id as string)],
      employee_benefits: registered,
      employee_recurring_lines: [],
    })
  }
  const about = (texts: string[] = []) => texts.filter((text) => text.includes('"Volvo"')).map((text) => text.replace(/\s/g, ' '))

  it('keeps a car that was handed back that month', async () => {
    const { result, benefits } = await calculate(books(benefit('car', { valid_to: '2026-04-10' })), CORRECTION)
    expect(benefits).toBe(5000)
    expect(about(result.warnings)).toEqual([])
  })

  // Removing a benefit a payslip line derives from switches it off (employee-benefits.ts).
  it('says so, every time it is calculated, when the benefit was removed', async () => {
    const db = books(benefit('car', { is_active: false }))
    for (const _time of ['first', 'again']) {
      const { result, benefits } = await calculate(db, CORRECTION)
      expect(benefits).toBe(0)
      expect(about(result.warnings)).toEqual([expect.stringContaining('Ada Testsson ("Volvo": 5 000 kr, i rättelsen 0 kr)')])
      expect(about(result.warningsEn)).toEqual([expect.stringContaining('Ada Testsson ("Volvo": 5 000 kr, in the correction 0 kr)')])
    }
  })

  it('has nothing to say once the benefit is there again', async () => {
    const { result, benefits } = await calculate(books(benefit('car', { is_active: false }), benefit('again', { valid_to: '2026-04-30' })), CORRECTION)
    expect(benefits).toBe(5000)
    expect(about(result.warnings)).toEqual([])
  })

  it('says both amounts when the value has changed since', async () => {
    const { result, benefits } = await calculate(books(benefit('car', { monthly_value: 5200 })), CORRECTION)
    expect(benefits).toBe(5200)
    expect(about(result.warnings)).toEqual([expect.stringContaining('("Volvo": 5 000 kr, i rättelsen 5 200 kr)')])
  })
})
