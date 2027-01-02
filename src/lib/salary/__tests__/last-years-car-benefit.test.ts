/**
 * A standing bilförmån last saved before December of the year before the
 * payment year (IL 61 kap. 5 §: its value comes from the year's prisbasbelopp
 * and the statslåneränta at the end of November before it).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createLogger } from '@/lib/logger'
import { isLastYearsCarBenefit, lastYearsCarBenefitWarning } from '../last-years-car-benefit'
import { runSalaryCalculation } from '../run-calculation'
import { clearTaxTableCache } from '../tax-tables'
import { createPayrollFakeDb } from './payroll-fake-db'
import { draftRun, employee, PAYROLL_CONFIG_2026, rosterRow, skatteverketFetch } from './payroll-fixtures'

describe('isLastYearsCarBenefit', () => {
  const car = (updated_at: string | null) => ({ benefit_type: 'car', updated_at })

  it('is a car value last saved on 30 November before the payment year or earlier', () => {
    expect(isLastYearsCarBenefit(car('2026-03-02T09:00:00Z'), '2027-01-25')).toBe(true)
    expect(isLastYearsCarBenefit(car('2024-08-01T09:00:00Z'), '2027-01-25')).toBe(true)
    // 22:59 UTC is still 30 November in Sweden, 23:00 UTC is 1 December.
    expect(isLastYearsCarBenefit(car('2026-11-30T22:59:00Z'), '2027-01-25')).toBe(true)
    expect(isLastYearsCarBenefit(car('2026-11-30T23:00:00Z'), '2027-01-25')).toBe(false)
  })

  it('is right for the whole year it was saved for', () => {
    expect(isLastYearsCarBenefit(car('2026-03-02T09:00:00Z'), '2026-12-22')).toBe(false)
    expect(isLastYearsCarBenefit(car('2026-12-15T09:00:00Z'), '2027-12-22')).toBe(false)
  })

  it('goes by when the value was saved, when only something else has been saved since', () => {
    const ended = (value_saved_at: unknown) => ({ ...car('2027-01-10T09:00:00Z'), metadata: { value_saved_at } })
    expect(isLastYearsCarBenefit(ended('2026-02-01T09:00:00Z'), '2027-01-25')).toBe(true)
    expect(isLastYearsCarBenefit(ended('2026-12-20T09:00:00Z'), '2027-01-25')).toBe(false)
    // The metadata is the caller's too.
    expect(isLastYearsCarBenefit(ended('not a date'), '2027-01-25')).toBe(false)
    expect(isLastYearsCarBenefit(ended({}), '2027-01-25')).toBe(false)
  })

  it('claims nothing about another benefit, or a row that does not say when it was saved', () => {
    expect(isLastYearsCarBenefit({ benefit_type: 'bike', updated_at: '2026-03-02T09:00:00Z' }, '2027-01-25')).toBe(false)
    expect(isLastYearsCarBenefit(car(null), '2027-01-25')).toBe(false)
    expect(isLastYearsCarBenefit({ benefit_type: 'car' }, '2027-01-25')).toBe(false)
  })
})

describe('lastYearsCarBenefitWarning', () => {
  it('names the benefits and the year, and is null without any', () => {
    const warning = lastYearsCarBenefitWarning(['Ada Testsson ("Volvo")'], '2027-01-25')!
    expect(warning.sv).toContain('sparades före december 2026: Ada Testsson ("Volvo").')
    expect(warning.en).toContain('saved before December 2026: Ada Testsson ("Volvo").')
    expect(warning.sv).toContain('lägg till förmånen med det från 1 januari 2027')
    expect(lastYearsCarBenefitWarning([], '2027-01-25')).toBeNull()
  })

  // A correction of a month it applied to reads an ended row, and not a removed one.
  it('says to end the old benefit with its year, not to remove it', () => {
    const warning = lastYearsCarBenefitWarning(['Ada Testsson ("Volvo")'], '2027-01-25')!
    expect(warning.sv).toContain('Avsluta den gamla den 31 december 2026')
    expect(warning.en).toContain('end the old one on 31 December 2026')
    // One that began in the year cannot end before it, and one with a last day keeps it.
    expect(warning.sv).toContain('Började den gälla först 2027, behåll startdagen och ta bort den gamla i stället.')
    expect(warning.sv).toContain('med samma slutdatum om den har ett')
  })
})

describe('the calculation', () => {
  const CO = 'company-car-benefit'
  const RUN = 'run-2027-01'

  beforeEach(() => {
    clearTaxTableCache()
    vi.stubGlobal('fetch', vi.fn(skatteverketFetch))
  })
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  const calculate = async (updatedAt: string, run: Record<string, unknown> = {}) => {
    const ada = employee(CO, 'emp-ada', { first_name: 'Ada' })
    const db = createPayrollFakeDb({
      salary_payroll_config: [{ ...PAYROLL_CONFIG_2026, config_year: 2027 }],
      company_settings: [],
      salary_runs: [draftRun(CO, RUN, { period_year: 2027, period_month: 1, payment_date: '2027-01-25', ...run })],
      employees: [ada],
      salary_run_employees: [rosterRow(CO, RUN, ada)],
      salary_line_items: [],
      employee_benefits: [
        {
          id: 'ben-car',
          employee_id: 'emp-ada',
          company_id: CO,
          benefit_type: 'car',
          description: 'Volvo',
          monthly_value: 5000,
          valid_from: '2026-02-01',
          valid_to: null,
          is_active: true,
          created_at: '2026-02-01T09:00:00Z',
          updated_at: updatedAt,
        },
      ],
      employee_recurring_lines: [],
    })
    const result = await runSalaryCalculation({ supabase: db.supabase, companyId: CO, salaryRunId: RUN, log: createLogger('test'), requestId: 'req_car' })
    if (!result.ok) throw new Error(`${result.code}: ${JSON.stringify(result.details)}`)
    return { result, benefit: db.rows('salary_run_employees')[0].benefit_values }
  }
  const about = (texts: string[]) => texts.filter((text) => text.includes('"Volvo"'))

  it('warns in both languages and pays the benefit by the value on file', async () => {
    const { result, benefit } = await calculate('2026-02-01T09:00:00Z')
    expect(about(result.warnings)).toHaveLength(1)
    expect(about(result.warnings)[0]).toContain('Bilförmånens värde')
    expect(about(result.warningsEn ?? [])[0]).toContain('company car benefit')
    expect(benefit).toBe(5000)
  })

  it('says nothing once the value has been saved for the year', async () => {
    const { result, benefit } = await calculate('2026-12-20T09:00:00Z')
    expect(about(result.warnings)).toEqual([])
    expect(benefit).toBe(5000)
  })
})
