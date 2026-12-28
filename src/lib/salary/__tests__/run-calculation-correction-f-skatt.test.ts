/**
 * A correction prices the month with the tax status the employee has today.
 * When that is another F-skatt answer than the corrected month was calculated
 * with, the tax, the avgifter and the pay-out move without anybody having
 * touched them, so the calculation says so, by name. It decides nothing.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createLogger } from '@/lib/logger'
import { clearTaxTableCache } from '../tax-tables'
import { runSalaryCalculation } from '../run-calculation'
import { createPayrollFakeDb, type Row } from './payroll-fake-db'
import { draftRun, employee, line, PAYROLL_CONFIG_2026, rosterRow, skatteverketFetch } from './payroll-fixtures'

const C = 'company-correction'
const PAID = 'run-paid'
const RUN = 'run-correction'
const SRE = `sre-${RUN}-emp-1`
const PERIOD = { period_year: 2026, period_month: 8, payment_date: '2026-08-25' }

/** The paid payslip's stored figures, as the engine writes them. */
const WITH_A_SKATT = {
  gross_salary: 40000,
  taxable_income: 40000,
  tax_withheld: 9000,
  net_salary: 31000,
  avgifter_amount: 12568,
  avgifter_basis: 40000,
  avgifter_category: 'standard',
}
const WITH_F_SKATT = {
  gross_salary: 40000,
  taxable_income: 40000,
  net_salary: 40000,
  avgifter_rate: 0,
  avgifter_basis: 0,
  avgifter_category: 'exempt',
}

async function correct(paid: Row, today: Row, { pay = 40000, entityType = 'aktiebolag', correction = true } = {}) {
  const person = employee(C, 'emp-1', { first_name: 'Vera', monthly_salary: pay, ...today })
  const db = createPayrollFakeDb({
    salary_payroll_config: [PAYROLL_CONFIG_2026],
    company_settings: [{ company_id: C, entity_type: entityType, salary_net_rounding: false, salary_calculation_policy: {} }],
    salary_runs: [
      draftRun(C, RUN, { ...PERIOD, ...(correction ? { is_correction: true, corrects_run_id: PAID } : {}) }),
      { ...draftRun(C, PAID, PERIOD), status: 'corrected' },
    ],
    employees: [person],
    salary_run_employees: [
      rosterRow(C, RUN, person, { monthly_salary: pay }),
      rosterRow(C, PAID, person, paid),
    ],
    salary_line_items: [line(C, SRE, 'li-base', { item_type: 'monthly_salary', description: 'Grundlön', amount: pay })],
    employee_opening_balances: [],
    salary_absence_days: [],
    salary_worked_days: [],
    shift_premium_rules: [],
    employee_benefits: [],
    employee_recurring_lines: [],
  })
  const result = await runSalaryCalculation({
    supabase: db.supabase,
    companyId: C,
    salaryRunId: RUN,
    log: createLogger('test/run-calculation-correction-f-skatt'),
    requestId: 'req_f_skatt',
  })
  if (!result.ok) throw new Error(JSON.stringify(result))
  return {
    sre: db.rows('salary_run_employees').find((row) => row.id === SRE)!,
    sv: result.warnings.filter((w) => w.startsWith('Månaden som rättas beräknades')),
    en: (result.warningsEn ?? []).filter((w) => w.startsWith('The month being corrected was calculated')),
  }
}

describe('runSalaryCalculation: a correction and F-skatt', () => {
  beforeEach(() => {
    clearTaxTableCache()
    vi.stubGlobal('fetch', vi.fn(skatteverketFetch))
  })
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('says so when the month had tax and avgifter and the employee has F-skatt today', async () => {
    const { sre, sv, en } = await correct(WITH_A_SKATT, { f_skatt_status: 'f_skatt' })
    // The status of today is what the correction uses: the warning changes no figure.
    expect(sre).toMatchObject({ tax_withheld: 0, avgifter_amount: 0, net_salary: 40000, avgifter_category: 'exempt' })
    expect(sv).toHaveLength(1)
    expect(sv[0]).toContain('beräknades utan F-skatt, och rättelsen räknar den med F-skatt')
    expect(sv[0]).toContain('Vera Testsson')
    expect(en).toHaveLength(1)
    expect(en[0]).toContain('calculated without F-skatt, and the correction counts it with F-skatt')
    expect(en[0]).toContain('Vera Testsson')
  })

  it.each(['a_skatt', 'fa_skatt', 'not_verified'])('says so when the month had F-skatt and the employee has %s today', async (status) => {
    const { sre, sv, en } = await correct(WITH_F_SKATT, { f_skatt_status: status })
    expect(Number(sre.tax_withheld)).toBeGreaterThan(0)
    expect(Number(sre.avgifter_amount)).toBe(12568)
    expect(sv).toHaveLength(1)
    expect(sv[0]).toContain('beräknades med F-skatt')
    expect(sv[0]).toContain('räknar den utan F-skatt: Vera Testsson')
    expect(en).toHaveLength(1)
    expect(en[0]).toContain('counts it without F-skatt: Vera Testsson')
  })

  it('is silent when the answer is the same as in the month being corrected', async () => {
    expect((await correct(WITH_A_SKATT, {})).sv).toEqual([])
    expect((await correct(WITH_F_SKATT, { f_skatt_status: 'f_skatt' })).sv).toEqual([])
    // Corrected down to no pay: still F-skatt.
    expect((await correct(WITH_F_SKATT, { f_skatt_status: 'f_skatt' }, { pay: 0 })).sv).toEqual([])
  })

  it('is silent in a run that corrects nothing', async () => {
    expect((await correct(WITH_A_SKATT, { f_skatt_status: 'f_skatt' }, { correction: false })).sv).toEqual([])
  })

  it('never takes a person exempt for their age for one with F-skatt', async () => {
    const born1937 = { personnummer: '193704120000' }
    const exempt = { ...WITH_A_SKATT, avgifter_rate: 0, avgifter_amount: 0, avgifter_category: 'exempt' }
    expect((await correct(exempt, born1937)).sv).toEqual([])
    // Switched to F-skatt it is declared in another box, also when no tax was withheld.
    expect((await correct({ ...exempt, tax_withheld: 0 }, { ...born1937, f_skatt_status: 'f_skatt' })).sv).toHaveLength(1)
    // Without pay the payslip reads like one with F-skatt, on either side.
    const unpaid = { avgifter_rate: 0, avgifter_category: 'exempt' }
    expect((await correct(unpaid, born1937)).sv).toEqual([])
    expect((await correct(exempt, born1937, { pay: 0 })).sv).toEqual([])
  })

  it('says one thing about a month that moves between idrottsersättning and F-skatt', async () => {
    const club = { entityType: 'ideell_forening' }
    const sports = { ...WITH_F_SKATT, avgifter_category: 'sports_compensation' }
    const toFSkatt = await correct(sports, { f_skatt_status: 'f_skatt' }, club)
    expect(toFSkatt.sv).toHaveLength(1)
    expect(toFSkatt.sv[0]).toContain('räknar den med F-skatt')
    const toSports = await correct(WITH_F_SKATT, { sports_compensation: true }, club)
    expect(toSports.sv).toHaveLength(1)
    expect(toSports.sv[0]).toContain('beräknades med F-skatt')
  })
})
