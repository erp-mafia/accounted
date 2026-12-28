/**
 * An A1 certificate through the real calculation: pay for days it covers has
 * ordinary skatteavdrag and no avgifter, and every other month has both and
 * says why. The review before approval says the same.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createLogger } from '@/lib/logger'
import { clearTaxTableCache } from '../tax-tables'
import { loadRunReview } from '../run-review'
import { runSalaryCalculation } from '../run-calculation'
import { createPayrollFakeDb, type Row } from './payroll-fake-db'
import { absence, draftRun, employee, line, PAYROLL_CONFIG_2026, rosterRow, skatteverketFetch, worked } from './payroll-fixtures'

const C = 'company-a1'
const RUN = 'run-2026-10'
const SRE = `sre-${RUN}-emp-a1`
const YEAR = { foreign_social_insurance_from: '2026-01-01', foreign_social_insurance_to: '2026-12-31' }
const NONE = { foreign_social_insurance_from: null, foreign_social_insurance_to: null }

function scenario(over: Row = {}): Record<string, Row[]> {
  const person = employee(C, 'emp-a1', {
    first_name: 'Marta',
    salary_type: 'monthly',
    monthly_salary: 30000,
    tax_table_number: 33,
    vacation_rule: 'procentregeln',
    vacation_days_per_year: 25,
    ...YEAR,
    ...over,
  })
  return {
    salary_payroll_config: [PAYROLL_CONFIG_2026],
    company_settings: [{ company_id: C, entity_type: 'aktiebolag', salary_net_rounding: false, salary_calculation_policy: {} }],
    salary_runs: [draftRun(C, RUN, { period_year: 2026, period_month: 10, payment_date: '2026-10-25' })],
    employees: [person],
    salary_run_employees: [rosterRow(C, RUN, person, { monthly_salary: 30000 })],
    salary_line_items: [line(C, SRE, 'li-base', { item_type: 'monthly_salary', description: 'Grundlön', amount: 30000 })],
    employee_opening_balances: [],
    salary_absence_days: [],
    salary_worked_days: [],
    shift_premium_rules: [],
    employee_benefits: [],
    employee_recurring_lines: [],
  }
}

async function calculate(seed: Record<string, Row[]>) {
  const db = createPayrollFakeDb(seed)
  const result = await runSalaryCalculation({
    supabase: db.supabase,
    companyId: C,
    salaryRunId: RUN,
    log: createLogger('test/run-calculation-foreign-social-insurance'),
    requestId: 'req_a1',
  })
  if (!result.ok) throw new Error(JSON.stringify(result))
  const review = await loadRunReview(db.supabase, C, RUN)
  return {
    sre: db.rows('salary_run_employees').find((row) => row.id === SRE)!,
    sv: result.warnings.filter((w) => w.includes('A1-intyg')),
    en: (result.warningsEn ?? []).filter((w) => w.includes('A1 certificate')),
    review: review!.employees[0].warnings.filter((w) => w.code.startsWith('a1_certificate')),
  }
}

describe('runSalaryCalculation: A1 certificate', () => {
  beforeEach(() => {
    clearTaxTableCache()
    vi.stubGlobal('fetch', vi.fn(skatteverketFetch))
  })
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('takes the ordinary tax and no avgifter, on the pay or on the vacation it earns', async () => {
    const ordinary = await calculate(scenario(NONE))
    expect(Number(ordinary.sre.tax_withheld)).toBeGreaterThan(0)
    expect(Number(ordinary.sre.avgifter_amount)).toBeGreaterThan(0)

    const { sre, sv, en, review } = await calculate(scenario())
    expect(sre).toMatchObject({
      gross_salary: 30000,
      tax_withheld: ordinary.sre.tax_withheld,
      net_salary: ordinary.sre.net_salary,
      avgifter_rate: 0,
      avgifter_basis: 0,
      avgifter_amount: 0,
      avgifter_category: 'foreign_social_insurance',
      vacation_accrual: ordinary.sre.vacation_accrual,
      vacation_accrual_avgifter: 0,
    })
    expect({ sv, en, review }).toEqual({ sv: [], en: [], review: [] })
  })

  it('charges avgifter again when the certificate has run out, and says so until it is renewed or removed', async () => {
    const { sre, sv, en, review } = await calculate(scenario({ foreign_social_insurance_to: '2026-09-30' }))
    expect(sre).toMatchObject({ avgifter_category: 'standard', avgifter_basis: 30000, avgifter_amount: 9426 })
    expect(sv).toHaveLength(1)
    expect(sv[0]).toContain('A1-intyget har gått ut')
    expect(sv[0]).toContain('Marta Testsson (2026-01-01 till 2026-09-30)')
    expect(en).toHaveLength(1)
    expect(en[0]).toContain('Marta Testsson (2026-01-01 to 2026-09-30)')
    expect(review).toEqual([{ code: 'a1_certificate_expired', blocking: false, to: '2026-09-30' }])

    expect((await calculate(scenario({ foreign_social_insurance_to: '2027-09-30' }))).sv).toEqual([])
    expect((await calculate(scenario(NONE))).sv).toEqual([])
  })

  it('charges avgifter on the whole month when the certificate covers part of it, and says so', async () => {
    const { sre, sv, review } = await calculate(scenario({ foreign_social_insurance_to: '2026-10-30' }))
    expect(sre).toMatchObject({ avgifter_category: 'standard', avgifter_basis: 30000 })
    expect(sv).toHaveLength(1)
    expect(sv[0]).toContain('gäller inte all tid som lönen avser')
    expect(review).toEqual([{ code: 'a1_certificate_partly', blocking: false, from: '2026-01-01', to: '2026-10-30' }])
  })

  it('does not say avgifter are charged when they are adjusted to 0 by hand', async () => {
    for (const to of ['2026-09-30', '2026-10-30']) {
      const seed = scenario({ foreign_social_insurance_to: to })
      Object.assign(seed.salary_run_employees[0], { avgifter_basis_override: 0, avgifter_amount_override: 0 })
      expect(await calculate(seed)).toMatchObject({ sv: [], en: [], review: [] })
    }
  })

  describe('pay for time before the certificate, on a payslip whose own month it covers', () => {
    const FROM_OCTOBER = { foreign_social_insurance_from: '2026-10-01', foreign_social_insurance_to: '2027-09-30' }
    const WARNED = [{ code: 'a1_certificate_partly', blocking: false, from: '2026-10-01', to: '2027-09-30' }]
    const withLine = (over: Row, added: Row, run: Row = {}) => {
      const seed = scenario(over)
      Object.assign(seed.salary_runs[0], run)
      seed.salary_line_items.push(line(C, SRE, 'li-added', { sort_order: 5, ...added }))
      return calculate(seed)
    }
    const hourly = (late: string[], over: Row = FROM_OCTOBER, own = ['2026-10-01']) => {
      const seed = scenario({ salary_type: 'hourly', monthly_salary: null, hourly_rate: 200, ...over })
      seed.salary_line_items = [line(C, SRE, 'li-base', { item_type: 'hourly_salary', description: 'Timlön', amount: 0 })]
      seed.salary_worked_days = [
        ...worked(C, 'emp-a1', own.map((day) => [day, 8, null, null])),
        ...worked(C, 'emp-a1', late.map((day) => [day, 8, null, null])).map((day) => ({ ...day, carried_to_run_id: RUN })),
      ]
      return calculate(seed)
    }

    it('keeps the avgifter for late hours, and only when they are from before it', async () => {
      const before = await hourly(['2026-09-28', '2026-09-29'])
      expect(before.sre).toMatchObject({ gross_salary: 4800, avgifter_category: 'standard', avgifter_basis: 4800 })
      expect(before.sv).toHaveLength(1)
      expect(before.review).toEqual(WARNED)
      const covered = await hourly(['2026-09-28'], YEAR)
      expect(covered.sre).toMatchObject({ gross_salary: 3200, avgifter_category: 'foreign_social_insurance', avgifter_basis: 0 })
      expect(covered).toMatchObject({ sv: [], review: [] })
    })

    it('reads the late hours alone when hourly pay has none for the days the run reads', async () => {
      const ended = { foreign_social_insurance_to: '2026-09-30' }
      const lateOnly = await hourly(['2026-09-28'], ended, [])
      expect(lateOnly.sre).toMatchObject({ gross_salary: 1600, avgifter_category: 'foreign_social_insurance', avgifter_basis: 0 })
      expect(lateOnly).toMatchObject({ sv: [], review: [] })
      // Hours in October too, or late hours from before the certificate: avgifter, and it says so.
      const october = await hourly(['2026-09-28'], ended)
      expect(october.sre.avgifter_category).toBe('standard')
      expect(october.sv).toHaveLength(1)
      const before = await hourly(['2026-09-28'], FROM_OCTOBER, [])
      expect(before.sre.avgifter_category).toBe('standard')
      expect(before.sv).toHaveLength(1)
      expect(before.review).toEqual(WARNED)
    })

    it('keeps them for hourly pay when the certificate ends among the days the run reads, and for hours after the employment', async () => {
      const ends = await hourly([], { foreign_social_insurance_to: '2026-10-15' }, ['2026-10-01', '2026-10-02'])
      expect(ends.sre.avgifter_category).toBe('standard')
      expect(ends.sv).toHaveLength(1)
      const left = { foreign_social_insurance_to: '2026-10-15', employment_end: '2026-10-15' }
      expect((await hourly([], left, ['2026-10-01', '2026-10-20'])).sre.avgifter_category).toBe('standard')
      expect((await hourly([], left, ['2026-10-01'])).sre.avgifter_category).toBe('foreign_social_insurance')
    })

    it('keeps them for semesterersättning on the hours of an absence beside covered late hours', async () => {
      const seed = scenario({
        salary_type: 'hourly', monthly_salary: null, hourly_rate: 200, vacation_rule: 'semesterersattning', foreign_social_insurance_to: '2026-09-30',
      })
      seed.salary_line_items = [line(C, SRE, 'li-base', { item_type: 'hourly_salary', description: 'Timlön', amount: 0 })]
      seed.salary_worked_days = worked(C, 'emp-a1', [['2026-09-28', 8, null, null]]).map((day) => ({ ...day, carried_to_run_id: RUN }))
      expect((await calculate(seed)).sre.avgifter_category).toBe('foreign_social_insurance')
      seed.salary_absence_days = absence(C, 'emp-a1', [['2026-10-20', 'vab', 8]])
      expect((await calculate(seed)).sre.avgifter_category).toBe('standard')
    })

    it('reads a late sick day the karensavdrag takes all of only where it earns semesterersättning paid now', async () => {
      const sick = async (rule: string, over: Row, own: string[], late: string[]) => {
        const seed = scenario({ salary_type: 'hourly', monthly_salary: null, hourly_rate: 200, vacation_rule: rule, ...over })
        seed.salary_line_items = [line(C, SRE, 'li-base', { item_type: 'hourly_salary', description: 'Timlön', amount: 0 })]
        seed.salary_worked_days = worked(C, 'emp-a1', own.map((day) => [day, 8, null, null]))
        seed.salary_absence_days = absence(C, 'emp-a1', late.map((day) => [day, 'sick', 8])).map((day) => ({ ...day, carried_to_run_id: RUN }))
        return (await calculate(seed)).sre.avgifter_category
      }
      expect(await sick('semesterersattning', FROM_OCTOBER, ['2026-10-05'], ['2026-09-30'])).toBe('standard')
      expect(await sick('procentregeln', FROM_OCTOBER, ['2026-10-05'], ['2026-09-30'])).toBe('foreign_social_insurance')
      // Late sick days alone, all covered, on a run after the certificate ended.
      const ended = { foreign_social_insurance_to: '2026-09-30' }
      for (const rule of ['semesterersattning', 'procentregeln']) {
        expect(await sick(rule, ended, [], ['2026-09-28', '2026-09-29', '2026-09-30'])).toBe('foreign_social_insurance')
      }
    })

    it('keeps them for late hours from before a new employment that the certificate covers', async () => {
      const rehired = { ...FROM_OCTOBER, employment_start: '2026-10-01' }
      const before = await hourly(['2026-09-08'], rehired)
      expect(before.sre).toMatchObject({ gross_salary: 3200, avgifter_category: 'standard', avgifter_basis: 3200 })
      expect(before.review).toEqual(WARNED)
    })

    it('keeps them for hours typed on a run that reads no days, when the certificate ended before it', async () => {
      const typed = (to: string, from = '2026-01-01') => {
        const seed = scenario({
          salary_type: 'hourly', monthly_salary: null, hourly_rate: 200, foreign_social_insurance_from: from, foreign_social_insurance_to: to,
        })
        Object.assign(seed.salary_runs[0], { deviation_period_start: '2026-10-01', deviation_period_end: '2026-09-30' })
        Object.assign(seed.salary_run_employees[0], { hours_worked: 100 })
        seed.salary_line_items = [line(C, SRE, 'li-base', { item_type: 'hourly_salary', description: 'Timlön', amount: 0 })]
        return calculate(seed)
      }
      const ended = await typed('2026-09-30')
      expect(ended.sre).toMatchObject({ gross_salary: 20000, avgifter_category: 'standard' })
      expect(ended.sv).toHaveLength(1)
      expect((await typed('2026-12-31')).sre.avgifter_category).toBe('foreign_social_insurance')
      const begins = await typed('2026-12-31', '2026-10-01')
      expect(begins.sre.avgifter_category).toBe('standard')
      expect(begins.sv).toHaveLength(1)
    })

    it('reads late pay alone in a month with a salary of 0 kr', async () => {
      const paid = async (salary: number) => {
        const seed = scenario({ foreign_social_insurance_to: '2026-09-30' })
        Object.assign(seed.salary_run_employees[0], { monthly_salary: salary })
        seed.salary_line_items = [line(C, SRE, 'li-base', { item_type: 'monthly_salary', description: 'Grundlön', amount: salary })]
        return calculate({
          ...seed,
          salary_pay_types: [
            { id: 'pt', company_id: C, code: 'X', name: 'X', item_type: 'overtime', account_number: null, default_unit_price: null, is_active: true },
          ],
          salary_pay_inputs: [
            {
              id: 'pi', company_id: C, employee_id: 'emp-a1', pay_type_id: 'pt', input_date: '2026-09-28', quantity: null, unit_price: null,
              amount: 5000, description: null, dimensions: {}, source: 'x', external_ref: '', carried_to_run_id: RUN,
            },
          ],
        })
      }
      expect((await paid(0)).sre).toMatchObject({ gross_salary: 5000, avgifter_category: 'foreign_social_insurance' })
      expect((await paid(30000)).sre.avgifter_category).toBe('standard')
    })

    it('keeps the days the run reads for pay without a date beside the late hours', async () => {
      const seed = scenario({ salary_type: 'hourly', monthly_salary: null, hourly_rate: 200, foreign_social_insurance_to: '2026-09-30' })
      seed.salary_line_items = [
        line(C, SRE, 'li-base', { item_type: 'hourly_salary', description: 'Timlön', amount: 0 }),
        line(C, SRE, 'li-bonus', { item_type: 'bonus', description: 'Bonus', amount: 500, sort_order: 5 }),
      ]
      seed.salary_worked_days = worked(C, 'emp-a1', [['2026-09-28', 8, null, null]]).map((day) => ({ ...day, carried_to_run_id: RUN }))
      expect((await calculate(seed)).sre.avgifter_category).toBe('standard')
    })

    it("keeps them for an addition on a run that reads the month before's deviations", async () => {
      const overtime = { item_type: 'overtime', description: 'Övertid', amount: 5000 }
      const before = await withLine(FROM_OCTOBER, overtime, SEPTEMBER)
      expect(before.sre).toMatchObject({ avgifter_category: 'standard', avgifter_basis: 35000 })
      expect(before.sv).toHaveLength(1)
      expect(before.review).toEqual(WARNED)
      expect((await withLine(YEAR, overtime, SEPTEMBER)).sre.avgifter_category).toBe('foreign_social_insurance')
      expect((await withLine(FROM_OCTOBER, overtime)).sre.avgifter_category).toBe('foreign_social_insurance')
    })

    const SEPTEMBER = { deviation_period_start: '2026-09-01', deviation_period_end: '2026-09-30' }
    const withTables = (over: Row, tables: Record<string, Row[]>, run: Row = {}) => {
      const seed = scenario(over)
      Object.assign(seed.salary_runs[0], run)
      return calculate({ ...seed, ...tables })
    }

    it('reads the date of a pay input that is avgiftsgrundande pay, and of no other', async () => {
      const paid = (itemType: string, amount: number) =>
        withTables(FROM_OCTOBER, {
          salary_pay_types: [
            { id: 'pt', company_id: C, code: 'X', name: 'X', item_type: itemType, account_number: null, default_unit_price: null, is_active: true },
          ],
          salary_pay_inputs: [
            {
              id: 'pi', company_id: C, employee_id: 'emp-a1', pay_type_id: 'pt', input_date: '2026-09-28', quantity: null, unit_price: null,
              amount, description: null, dimensions: {}, source: 'x', external_ref: '', carried_to_run_id: RUN,
            },
          ],
        })
      expect((await paid('bonus', 250)).sre).toMatchObject({ avgifter_category: 'standard', avgifter_basis: 30250 })
      for (const [itemType, amount] of [['expense_reimbursement', 250], ['net_deduction_other', -250]] as const) {
        expect((await paid(itemType, amount)).sre.avgifter_category).toBe('foreign_social_insurance')
      }
    })

    it('reads the days a premium is paid for, not every day worked', async () => {
      const rule = {
        id: 'rule-1', company_id: C, name: 'OB kväll', day_of_week: [1, 2, 3, 4, 5], start_time: '18:00', end_time: '22:00',
        amount_form: 'percent_of_hourly', premium_percent: 50, valid_from: '2026-01-01', valid_to: null, item_type: 'ob_weekday_evening',
        priority: 1, applies_to_all_employees: true, applies_to_employee_ids: [], is_active: true,
      }
      const premium = (from: string) =>
        withTables(
          { foreign_social_insurance_from: from, foreign_social_insurance_to: '2027-09-09' },
          {
            shift_premium_rules: [rule],
            salary_worked_days: worked(C, 'emp-a1', [['2026-09-03', 8, '08:00', '17:00'], ['2026-09-22', 4, '18:00', '22:00']]),
          },
          SEPTEMBER,
        )
      expect((await premium('2026-09-10')).sre.avgifter_category).toBe('foreign_social_insurance')
      expect((await premium('2026-09-23')).sre.avgifter_category).toBe('standard')
    })

    it('reads the days of late sjuklön to hourly pay', async () => {
      const sick = (over: Row) =>
        withTables({ salary_type: 'hourly', monthly_salary: null, hourly_rate: 200, ...over }, {
          salary_line_items: [line(C, SRE, 'li-base', { item_type: 'hourly_salary', description: 'Timlön', amount: 0 })],
          salary_worked_days: worked(C, 'emp-a1', [['2026-10-01', 8, null, null]]),
          salary_absence_days: absence(C, 'emp-a1', [
            ['2026-09-28', 'sick', 8], ['2026-09-29', 'sick', 8], ['2026-09-30', 'sick', 8],
          ]).map((day) => ({ ...day, carried_to_run_id: RUN })),
        })
      expect((await sick(FROM_OCTOBER)).sre.avgifter_category).toBe('standard')
      expect((await sick(YEAR)).sre.avgifter_category).toBe('foreign_social_insurance')
    })

    it('leaves out a sick day the employer pays nothing for', async () => {
      const days = (month: string, from: number, to: number) =>
        Array.from({ length: to - from + 1 }, (_, i): [string, string, number] => [`${month}-${String(from + i).padStart(2, '0')}`, 'sick', 8])
      const { sre } = await withTables({ salary_type: 'hourly', monthly_salary: null, hourly_rate: 200, ...FROM_OCTOBER }, {
        salary_line_items: [line(C, SRE, 'li-base', { item_type: 'hourly_salary', description: 'Timlön', amount: 0 })],
        salary_worked_days: worked(C, 'emp-a1', [['2026-10-01', 8, null, null]]),
        // 1-15 September was paid by an earlier run; the 16th, day 16, comes late.
        salary_absence_days: [
          ...absence(C, 'emp-a1', days('2026-09', 1, 15)),
          ...absence(C, 'emp-a1', days('2026-09', 16, 16)).map((day) => ({ ...day, carried_to_run_id: RUN })),
          ...absence(C, 'emp-a1', days('2026-10', 12, 13)),
        ],
      })
      expect(Number(sre.gross_salary)).toBeGreaterThan(1600)
      expect(sre.avgifter_category).toBe('foreign_social_insurance')
    })

    it('reads the days earlier variable pay was for when its semesterlön is paid, not the day it was paid', async () => {
      const payout = (from: string, category = 'foreign_social_insurance') => {
        const seed = scenario({ vacation_rule: 'sammaloneregeln', foreign_social_insurance_from: from })
        seed.salary_runs.push({
          ...draftRun(C, 'run-2025', { period_year: 2025, period_month: 6, payment_date: '2025-06-25', deviation_period_start: '2025-05-01', deviation_period_end: '2025-05-31' }),
          status: 'booked',
        })
        seed.salary_run_employees.push(
          rosterRow(C, 'run-2025', seed.employees[0], {
            monthly_salary: 30000,
            avgifter_category: category,
            avgifter_basis: category === 'standard' ? 35000 : 0,
            calculation_breakdown: { steps: [{ label: 'Semesteravsättning (sammalöneregeln, tillägg 0,43 %)', output: 1 }] },
          }),
        )
        seed.salary_line_items.push(line(C, 'sre-run-2025-emp-a1', 'li-ot', { item_type: 'overtime', description: 'Övertid', amount: 5000 }))
        return calculate(seed)
      }
      const covered = await payout('2025-05-01')
      expect(Number(covered.sre.gross_salary)).toBeGreaterThan(30000)
      expect(covered.sre.avgifter_category).toBe('foreign_social_insurance')
      const paidWhileCovered = await payout('2025-06-01')
      expect(paidWhileCovered.sre.avgifter_category).toBe('standard')
      expect(paidWhileCovered.sv).toHaveLength(1)
      // It carried avgifter though its own days are covered: it paid for late days as well.
      const charged = await payout('2025-05-01', 'standard')
      expect(charged.sre.avgifter_category).toBe('standard')
      expect(charged.sv).toHaveLength(1)
    })

    it('reads the days of the vacation a semestertillägg is for', async () => {
      const vacation = (over: Row, tables: Record<string, Row[]> = {}) =>
        withTables(
          { vacation_rule: 'sammaloneregeln', ...over },
          { salary_absence_days: absence(C, 'emp-a1', [['2026-09-21', 'vacation', 8], ['2026-09-22', 'vacation', 8]]), ...tables },
          SEPTEMBER,
        )
      const fromThe15th = { foreign_social_insurance_from: '2026-09-15' }
      expect((await vacation(FROM_OCTOBER)).sre.avgifter_category).toBe('standard')
      expect((await vacation(fromThe15th)).sre.avgifter_category).toBe('foreign_social_insurance')
      // A day typed as a number can be any day the run reads, when it is paid.
      const typed = (category: string) => ({
        salary_line_items: [
          line(C, SRE, 'li-base', { item_type: 'monthly_salary', description: 'Grundlön', amount: 30000 }),
          line(C, SRE, 'li-days', { item_type: 'vacation', description: 'Semester', quantity: 1, amount: 0, vacation_category: category, sort_order: 5 }),
        ],
      })
      expect((await vacation(fromThe15th, typed('paid'))).sre.avgifter_category).toBe('standard')
      expect((await vacation(fromThe15th, typed('unpaid'))).sre.avgifter_category).toBe('foreign_social_insurance')
    })

    it('takes a typed förmån as this month\'s', async () => {
      const benefit = { item_type: 'benefit_housing', description: 'Bostadsförmån oktober', amount: 4000 }
      expect((await withLine(FROM_OCTOBER, benefit, SEPTEMBER)).sre.avgifter_category).toBe('foreign_social_insurance')
    })

    it('takes semesterersättning paid with every salary as earned with it, on lines sent in finished too', async () => {
      const seed = scenario({ ...FROM_OCTOBER, salary_type: 'hourly', monthly_salary: null, hourly_rate: 200, vacation_rule: 'semesterersattning', employment_start: '2019-01-01' })
      Object.assign(seed.salary_runs[0], { external_pay_lines: true })
      seed.salary_line_items = [
        line(C, SRE, 'li-base', { item_type: 'hourly_salary', description: 'Timlön', quantity: 100, unit_price: 200, amount: 20000 }),
        line(C, SRE, 'li-se', { item_type: 'semesterersattning', description: 'Semesterersättning 12 %', amount: 2400, sort_order: 5 }),
      ]
      expect((await calculate(seed)).sre).toMatchObject({ gross_salary: 22400, avgifter_category: 'foreign_social_insurance' })
    })

    it("keeps them for this month's förmån when the hours are the month before's", async () => {
      const seed = scenario({ salary_type: 'hourly', monthly_salary: null, hourly_rate: 200, foreign_social_insurance_to: '2026-09-30' })
      Object.assign(seed.salary_runs[0], SEPTEMBER)
      seed.salary_line_items = [line(C, SRE, 'li-base', { item_type: 'hourly_salary', description: 'Timlön', amount: 0 })]
      seed.salary_worked_days = worked(C, 'emp-a1', [['2026-09-02', 8, null, null]])
      expect((await calculate(seed)).sre.avgifter_category).toBe('foreign_social_insurance')
      seed.salary_line_items.push(line(C, SRE, 'li-car', { item_type: 'benefit_housing', description: 'Bostadsförmån oktober', amount: 4000, sort_order: 5 }))
      const { sre, sv } = await calculate(seed)
      expect(sre.avgifter_category).toBe('standard')
      expect(sv).toHaveLength(1)
    })

    it("takes a förmån alone as this month's, also where the hours would be the month before's", async () => {
      const seed = scenario({ salary_type: 'hourly', monthly_salary: null, hourly_rate: 200, ...FROM_OCTOBER })
      Object.assign(seed.salary_runs[0], SEPTEMBER)
      seed.salary_line_items = [
        line(C, SRE, 'li-base', { item_type: 'hourly_salary', description: 'Timlön', amount: 0 }),
        line(C, SRE, 'li-home', { item_type: 'benefit_housing', description: 'Bostadsförmån oktober', amount: 4000, sort_order: 5 }),
      ]
      expect((await calculate(seed)).sre).toMatchObject({ avgifter_category: 'foreign_social_insurance', avgifter_basis: 0 })
      // September hours beside it are before the certificate: avgifter, and it says so.
      seed.salary_worked_days = worked(C, 'emp-a1', [['2026-09-02', 8, null, null]])
      const both = await calculate(seed)
      expect(both.sre).toMatchObject({ avgifter_category: 'standard', avgifter_basis: 5600 })
      expect(both.sv).toHaveLength(1)
      expect(both.review).toEqual(WARNED)
    })

    it("takes a förmån sent in finished as this month's, whatever hours the payslip still holds from before", async () => {
      const seed = scenario({ salary_type: 'hourly', monthly_salary: null, hourly_rate: 200, ...FROM_OCTOBER })
      Object.assign(seed.salary_runs[0], { external_pay_lines: true, ...SEPTEMBER })
      Object.assign(seed.salary_run_employees[0], { hours_worked: 100 })
      seed.salary_line_items = [line(C, SRE, 'li-home', { item_type: 'benefit_housing', description: 'Bostadsförmån oktober', amount: 4000 })]
      expect((await calculate(seed)).sre).toMatchObject({ avgifter_category: 'foreign_social_insurance', avgifter_basis: 0 })
    })

    it('does not count a förmån the employee has paid for in full', async () => {
      const seed = scenario({ salary_type: 'hourly', monthly_salary: null, hourly_rate: 200, foreign_social_insurance_to: '2026-09-30' })
      Object.assign(seed.salary_runs[0], SEPTEMBER)
      const meals = (paid: number) => [
        line(C, SRE, 'li-base', { item_type: 'hourly_salary', description: 'Timlön', amount: 0 }),
        line(C, SRE, 'li-meals', { item_type: 'benefit_meals', description: 'Kostförmån', amount: 500, sort_order: 5 }),
        line(C, SRE, 'li-paid', { item_type: 'net_deduction_benefit_payment', description: 'Betalning kost', amount: -paid, sort_order: 6 }),
      ]
      seed.salary_worked_days = worked(C, 'emp-a1', [['2026-09-02', 8, null, null]])
      seed.salary_line_items = meals(500)
      expect((await calculate(seed)).sre).toMatchObject({ gross_salary: 1600, avgifter_category: 'foreign_social_insurance', avgifter_basis: 0 })
      seed.salary_line_items = meals(200)
      expect((await calculate(seed)).sre).toMatchObject({ avgifter_category: 'standard', avgifter_basis: 1900 })
    })

    it('reads no absence day on lines sent in finished, which pay nothing for it', async () => {
      const seed = scenario({ ...FROM_OCTOBER, salary_type: 'hourly', monthly_salary: null, hourly_rate: 200, vacation_rule: 'semesterersattning' })
      Object.assign(seed.salary_runs[0], { external_pay_lines: true })
      seed.salary_line_items = [
        line(C, SRE, 'li-base', { item_type: 'hourly_salary', description: 'Timlön', quantity: 100, unit_price: 200, amount: 20000 }),
        line(C, SRE, 'li-se', { item_type: 'semesterersattning', description: 'Semesterersättning 12 %', amount: 2400, sort_order: 5 }),
      ]
      seed.salary_absence_days = absence(C, 'emp-a1', [['2026-09-28', 'vab', 8]]).map((day) => ({ ...day, carried_to_run_id: RUN }))
      expect((await calculate(seed)).sre).toMatchObject({ gross_salary: 22400, avgifter_category: 'foreign_social_insurance' })
    })

    it('reads the late days a row sent in finished pays for', async () => {
      const monthly = { salary_type: 'monthly', monthly_salary: 30000, hourly_rate: null }
      const sent = (over: Row, rows: Row[], tables: Record<string, Row[]>) => {
        const seed = scenario({ salary_type: 'hourly', monthly_salary: null, hourly_rate: 200, ...over })
        Object.assign(seed.salary_runs[0], { external_pay_lines: true })
        const base = over.salary_type === 'monthly' ? 'monthly_salary' : 'hourly_salary'
        seed.salary_line_items = [
          line(C, SRE, 'li-base', { item_type: base, description: 'Lön', amount: 20000 }),
          ...rows.map((row, i) => line(C, SRE, `li-sent-${i}`, { sort_order: 5 + i, ...row })),
        ]
        const late = Object.entries(tables).map(([table, days]) => [table, days.map((day) => ({ ...day, carried_to_run_id: RUN }))])
        return calculate({ ...seed, ...Object.fromEntries(late) })
      }
      const away = (type: string) => ({ salary_absence_days: absence(C, 'emp-a1', [['2026-09-29', type, 8], ['2026-09-30', type, 8]]) })
      const hours = { salary_worked_days: worked(C, 'emp-a1', [['2026-09-30', 8, null, null]]) }
      for (const [rows, tables, pay] of [
        [[{ item_type: 'sick_day2_14', description: 'Sjuklön', amount: 640 }], away('sick'), {}],
        [[{ item_type: 'vacation', description: 'Semesterlön', quantity: 2, amount: 3200 }], away('vacation'), {}],
        [[{ item_type: 'parental_leave', description: 'Föräldralön', amount: 3000 }], away('parental'), monthly],
        [[{ item_type: 'parental_leave', description: 'Havandeskapslön', amount: 3000 }], away('pregnancy'), monthly],
        [[], hours, {}],
        [[{ item_type: 'ob_weekend', description: 'OB helg', amount: 500 }], hours, monthly],
        [[{ item_type: 'other', description: 'Arbete 30 september', amount: 1600 }], hours, monthly],
        [[{ item_type: 'other', description: 'Föräldralön september', amount: 1600 }], away('parental'), monthly],
      ] as Array<[Row[], Record<string, Row[]>, Row]>) {
        const before = await sent({ ...FROM_OCTOBER, ...pay }, rows, tables)
        expect(before.sre.avgifter_category).toBe('standard')
        expect(before.sv).toHaveLength(1)
        expect(before.review).toEqual(WARNED)
        expect((await sent({ ...YEAR, ...pay }, rows, tables)).sre.avgifter_category).toBe('foreign_social_insurance')
      }
      // Registered days that no sent row pays for.
      const sickPay = { item_type: 'sick_day2_14', description: 'Sjuklön oktober', amount: 640 }
      for (const [rows, tables, pay] of [
        [[], away('sick'), {}],
        [[], away('vacation'), {}],
        [[], away('parental'), monthly],
        [[], away('pregnancy'), monthly],
        [[], hours, monthly],
        [[sickPay], away('vab'), monthly],
        [[sickPay], hours, monthly],
      ] as Array<[Row[], Record<string, Row[]>, Row]>) {
        expect((await sent({ ...FROM_OCTOBER, ...pay }, rows, tables)).sre.avgifter_category).toBe('foreign_social_insurance')
      }
    })

    it('counts no sjuklön sent in finished for hourly pay that the karensavdrag takes all of', async () => {
      const sick = async (karens: number, over: Row, run: Row = {}) => {
        const seed = scenario({ ...FROM_OCTOBER, ...over })
        Object.assign(seed.salary_runs[0], { external_pay_lines: true, ...run })
        const base = over.salary_type === 'hourly' ? 'hourly_salary' : 'monthly_salary'
        seed.salary_line_items = [
          line(C, SRE, 'li-base', { item_type: base, description: 'Lön', amount: 20000 }),
          line(C, SRE, 'li-sick', { item_type: 'sick_day2_14', description: 'Sjuklön', amount: 1280, sort_order: 5 }),
          line(C, SRE, 'li-karens', { item_type: 'sick_karens', description: 'Karensavdrag', amount: karens, sort_order: 6 }),
        ]
        seed.salary_absence_days = absence(C, 'emp-a1', [['2026-09-30', 'sick', 8]]).map((day) => ({ ...day, carried_to_run_id: run === SEPTEMBER ? null : RUN }))
        return (await calculate(seed)).sre.avgifter_category
      }
      const byTheHour = { salary_type: 'hourly', monthly_salary: null, hourly_rate: 200 }
      expect(await sick(-1280, byTheHour)).toBe('foreign_social_insurance')
      expect(await sick(-1000, byTheHour)).toBe('standard')
      // Monthly pay: the karensavdrag can be made on the salary, and the row be an earlier sjukavdrag paid back.
      expect(await sick(-1280, {}, SEPTEMBER)).toBe('standard')
    })

    it('reads sjuklön from day 15 sent in finished as pay for the days the run reads', async () => {
      const seed = scenario(FROM_OCTOBER)
      Object.assign(seed.salary_runs[0], { external_pay_lines: true, ...SEPTEMBER })
      seed.salary_line_items.push(line(C, SRE, 'li-sick', { item_type: 'sick_day15_plus', description: 'Sjuklön dag 15-', amount: 1500, sort_order: 5 }))
      const { sre, sv, review } = await calculate(seed)
      expect(sre).toMatchObject({ gross_salary: 31500, avgifter_category: 'standard', avgifter_basis: 31500 })
      expect(sv).toHaveLength(1)
      expect(review).toEqual(WARNED)
    })

    it('reads semesterersättning sent in finished as earned with the pay beside it, and what is above that as older', async () => {
      const sent = async (amounts: number[], sick: string[] = [], over: Row = {}) => {
        const seed = scenario({
          ...FROM_OCTOBER, salary_type: 'hourly', monthly_salary: null, hourly_rate: 200, vacation_rule: 'semesterersattning', employment_start: '2019-01-01', ...over,
        })
        Object.assign(seed.salary_runs[0], { external_pay_lines: true })
        seed.salary_line_items = [
          line(C, SRE, 'li-base', { item_type: 'hourly_salary', description: 'Timlön', amount: 20000 }),
          ...amounts.map((amount, i) => line(C, SRE, `li-se-${i}`, { item_type: 'semesterersattning', description: 'Semesterersättning', amount, sort_order: 5 + i })),
        ]
        seed.salary_absence_days = absence(C, 'emp-a1', sick.map((day) => [day, 'sick', 8])).map((day) => ({
          ...day,
          carried_to_run_id: String(day.absence_date) < '2026-10-01' ? RUN : null,
        }))
        return (await calculate(seed)).sre.avgifter_category
      }
      for (const amounts of [[2400, 40000], [42400], [2402]]) {
        expect(await sent(amounts)).toBe('standard')
        expect(await sent(amounts, [], { ...YEAR, employment_start: '2026-01-01' })).toBe('foreign_social_insurance')
      }
      // 12 % of 20 000 kr, and of the 1 600 kr that eight sick hours would have paid.
      expect(await sent([2401])).toBe('foreign_social_insurance')
      expect(await sent([2592], ['2026-10-20'])).toBe('foreign_social_insurance')
      expect(await sent([2592], ['2026-09-30'])).toBe('standard')
      expect(await sent([2400], ['2026-09-30'])).toBe('foreign_social_insurance')
    })

    it('reads finished lines the same on every calculation after a switch from hourly to monthly pay', async () => {
      const seed = scenario(FROM_OCTOBER)
      Object.assign(seed.salary_runs[0], { external_pay_lines: true, ...SEPTEMBER })
      seed.salary_line_items.push(line(C, SRE, 'li-hours', { item_type: 'hourly_salary', description: 'Timlön september', amount: 10000, sort_order: 5 }))
      for (const stored of ['hourly', 'monthly']) {
        Object.assign(seed.salary_run_employees[0], { salary_type: stored })
        const { sre, sv } = await calculate(seed)
        expect(sre).toMatchObject({ gross_salary: 40000, avgifter_category: 'standard', avgifter_basis: 40000 })
        expect(sv).toHaveLength(1)
      }
    })

    it('keeps them for semesterersättning typed beside the one paid with the salary', async () => {
      const typed = { item_type: 'semesterersattning', description: 'Semesterersättning 2025', amount: 40000 }
      const rule = { vacation_rule: 'semesterersattning', employment_start: '2019-01-01' }
      const before = await withLine({ ...FROM_OCTOBER, ...rule }, typed)
      expect(before.sre).toMatchObject({ gross_salary: 73600, avgifter_category: 'standard', avgifter_basis: 73600 })
      expect(before.review).toEqual(WARNED)
      const covered = { ...YEAR, vacation_rule: 'semesterersattning', employment_start: '2026-01-01' }
      expect((await withLine(covered, typed)).sre.avgifter_category).toBe('foreign_social_insurance')
    })

    it('takes a typed addition of somebody hired this month as for the employment', async () => {
      const hired = { ...FROM_OCTOBER, employment_start: '2026-10-01' }
      const bonus = { item_type: 'bonus', description: 'Bonus', amount: 5000 }
      expect((await withLine(hired, bonus, SEPTEMBER)).sre.avgifter_category).toBe('foreign_social_insurance')
    })

    it('keeps them for semesterersättning earned before it, not when it covers the whole employment', async () => {
      const paidOut = { item_type: 'semesterersattning', description: 'Semesterersättning 25 dagar', amount: 40000 }
      const leaves = { employment_start: '2026-02-01', employment_end: '2026-10-31' }
      const before = await withLine({ ...FROM_OCTOBER, ...leaves }, paidOut)
      expect(before.sre).toMatchObject({ avgifter_category: 'standard', avgifter_basis: 70000 })
      expect(before.review).toEqual(WARNED)
      expect((await withLine({ ...YEAR, ...leaves }, paidOut)).sre.avgifter_category).toBe('foreign_social_insurance')
    })
  })

  it('says nothing about a certificate that has not started, nor beside F-skatt', async () => {
    const later = await calculate(scenario({ foreign_social_insurance_from: '2026-11-01' }))
    expect(later).toMatchObject({ sv: [], en: [], review: [] })
    expect(later.sre.avgifter_category).toBe('standard')
    const fSkatt = await calculate(scenario({ f_skatt_status: 'f_skatt', foreign_social_insurance_to: '2026-09-30' }))
    expect(fSkatt).toMatchObject({ sv: [], en: [], review: [] })
    expect(fSkatt.sre.avgifter_category).toBe('exempt')
  })

  describe('a correction reads the certificate of today', () => {
    const correct = async (corrected: Row, over: Row) => {
      const seed = scenario(over)
      Object.assign(seed.salary_runs[0], { corrects_run_id: 'run-2026-9', is_correction: true })
      seed.salary_runs.push({
        ...draftRun(C, 'run-2026-9', { period_year: 2026, period_month: 9, payment_date: '2026-09-25' }),
        status: 'corrected',
      })
      seed.salary_run_employees.push(
        rosterRow(C, 'run-2026-9', seed.employees[0], {
          gross_salary: 30000,
          taxable_income: 30000,
          avgifter_basis: 30000,
          ...corrected,
        }),
      )
      return (await calculate(seed)).sv.filter((w) => w.startsWith('Månaden som rättas'))
    }

    it('and says so when the month gains or loses its avgifter', async () => {
      const added = await correct({ avgifter_category: 'standard' }, {})
      expect(added).toHaveLength(1)
      expect(added[0]).toContain('rättelsen räknar den utan')
      const dropped = await correct({ avgifter_category: 'foreign_social_insurance', avgifter_basis: 0 }, NONE)
      expect(dropped).toHaveLength(1)
      expect(dropped[0]).toContain('rättelsen räknar den med arbetsgivaravgifter')
    })

    it('and is silent when the month is declared as before', async () => {
      expect(await correct({ avgifter_category: 'foreign_social_insurance', avgifter_basis: 0 }, {})).toEqual([])
      expect(await correct({ avgifter_category: 'standard' }, NONE)).toEqual([])
      // Adjusted by hand to no avgiftsunderlag before the certificate was entered.
      expect(await correct({ avgifter_category: 'standard', avgifter_basis_override: 0 }, {})).toEqual([])
    })
  })
})
