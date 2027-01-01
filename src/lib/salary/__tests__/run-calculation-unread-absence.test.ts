/**
 * Registered absence no salary run reads (loadUnreadAbsence,
 * lib/salary/derive-absence-line-items.ts).
 *
 * The case behind it: the salary of the month before was paid in another
 * payroll program, and sick days at the end of that month were registered
 * here before the first run. The run reads its own month only, so the days
 * were deducted nowhere and nothing said so. It is named in a warning now,
 * and each absence line names the dates it is for.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createLogger } from '@/lib/logger'
import { clearTaxTableCache } from '../tax-tables'
import { createPayrollFakeDb, type Row } from './payroll-fake-db'
import { absence, draftRun, employee, line, PAYROLL_CONFIG_2026, rosterRow, skatteverketFetch } from './payroll-fixtures'
import { runSalaryCalculation } from '../run-calculation'

const C = 'company-unread'
const NOVEMBER = 'run-2026-11'

const november = (fields: Row = {}) =>
  draftRun(C, NOVEMBER, {
    period_year: 2026,
    period_month: 11,
    payment_date: '2026-11-25',
    deviation_period_start: '2026-11-01',
    deviation_period_end: '2026-11-30',
    ...fields,
  })
const october = (fields: Row = {}) =>
  draftRun(C, 'run-2026-10', { period_year: 2026, period_month: 10, payment_date: '2026-10-23', ...fields })

/** Sick a quarter of the day, Monday 26 to Friday 30 October and the first week of November. */
const OCTOBER_SICK = absence(
  C,
  'emp-anna',
  ['2026-10-26', '2026-10-27', '2026-10-28', '2026-10-29', '2026-10-30'].map((date) => [date, 'sick', 2]),
)
const NOVEMBER_SICK = absence(
  C,
  'emp-anna',
  ['2026-11-02', '2026-11-03', '2026-11-04', '2026-11-05', '2026-11-06'].map((date) => [date, 'sick', 2]),
)

async function calculate(opts: { absences: Row[]; runs?: Row[]; emp?: Row }) {
  const emp = opts.emp ?? employee(C, 'emp-anna', { first_name: 'Anna', monthly_salary: 42000 })
  const hourly = emp.salary_type === 'hourly'
  const sre = rosterRow(C, NOVEMBER, emp)
  const db = createPayrollFakeDb({
    salary_payroll_config: [PAYROLL_CONFIG_2026],
    company_settings: [{ company_id: C, salary_net_rounding: false, salary_calculation_policy: {} }],
    salary_runs: opts.runs ?? [november()],
    employees: [emp],
    salary_run_employees: [sre],
    salary_line_items: [
      line(C, sre.id as string, 'li-base', {
        item_type: hourly ? 'hourly_salary' : 'monthly_salary',
        description: hourly ? 'Timlön' : 'Grundlön',
        amount: hourly ? 0 : emp.monthly_salary,
      }),
    ],
    employee_opening_balances: [],
    salary_absence_days: opts.absences,
    salary_worked_days: [],
    shift_premium_rules: [],
    employee_benefits: [],
    employee_recurring_lines: [],
  })
  const result = await runSalaryCalculation({
    supabase: db.supabase,
    companyId: C,
    salaryRunId: NOVEMBER,
    log: createLogger('test/run-calculation-unread-absence'),
    requestId: 'req_unread_absence',
  })
  if (!result.ok) throw new Error(JSON.stringify(result))
  const about = (list: string[]) =>
    list.filter((w) => /före körningens avvikelseperiod|before the run's deviation period/.test(w))
  return {
    sv: about(result.warnings),
    en: about(result.warningsEn ?? []),
    lines: db
      .rows('salary_line_items')
      .filter((li) => !['monthly_salary', 'hourly_salary'].includes(li.item_type as string)),
  }
}

describe('runSalaryCalculation: registered absence no run reads', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    clearTaxTableCache()
    vi.stubGlobal('fetch', vi.fn(skatteverketFetch))
  })
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('names the days of the month before the first run, and deducts only its own, with their dates', async () => {
    const { sv, en, lines } = await calculate({ absences: [...OCTOBER_SICK, ...NOVEMBER_SICK] })
    expect(sv).toHaveLength(1)
    expect(sv[0]).toContain('Anna Testsson (2026-10-26 till 2026-10-30)')
    expect(sv[0]).toContain('välj Föregående månad som Avvikelseperiod under Inställningar > Löner')
    expect(en[0]).toContain('Anna Testsson (2026-10-26 to 2026-10-30)')
    expect(en[0]).toContain('choose Previous month as Deviation period under Settings > Payroll')
    expect(lines.find((li) => li.item_type === 'sick_day2_14')).toMatchObject({
      description: 'Sjuklön dag 1-14 (1.25 dagar): 2026-11-02 till 2026-11-06',
      quantity: 1.25,
    })
    // The dates are words on the line, never a column of it.
    for (const li of lines) expect(li).not.toHaveProperty('dates')
  })

  it('is silent when the run itself reads the month before, and the line names those days', async () => {
    const { sv, lines } = await calculate({
      absences: [...OCTOBER_SICK, ...NOVEMBER_SICK],
      runs: [november({ deviation_period_start: '2026-10-01', deviation_period_end: '2026-10-31' })],
    })
    expect(sv).toEqual([])
    expect(lines.find((li) => li.item_type === 'sick_day2_14')?.description).toBe(
      'Sjuklön dag 1-14 (1.25 dagar): 2026-10-26 till 2026-10-30',
    )
  })

  it.each(['draft', 'booked', 'corrected'])('is silent when a %s run reads the days', async (status) => {
    const { sv } = await calculate({ absences: OCTOBER_SICK, runs: [october({ status }), november()] })
    expect(sv).toEqual([])
  })

  it('names days between two windows: October read September, November reads November', async () => {
    const { sv } = await calculate({
      absences: OCTOBER_SICK,
      runs: [
        october({ status: 'booked', deviation_period_start: '2026-09-01', deviation_period_end: '2026-09-30' }),
        november(),
      ],
    })
    expect(sv).toHaveLength(1)
  })

  it('offers the setting only to a run that reads its own pay month', async () => {
    const { sv } = await calculate({
      absences: absence(C, 'emp-anna', [['2026-09-29', 'vab'], ['2026-09-30', 'vab']]),
      runs: [november({ deviation_period_start: '2026-10-01', deviation_period_end: '2026-10-31' })],
    })
    expect(sv[0]).toContain('Anna Testsson (2026-09-29 till 2026-09-30)')
    expect(sv[0]).not.toContain('Föregående månad')
    expect(sv[0]).toContain('lägg in skillnaden som en egen rad på lönebeskedet')
  })

  it('is silent about days carried to the run, days more than a month back, and vacation', async () => {
    const carried = OCTOBER_SICK.map((row) => ({ ...row, carried_to_run_id: NOVEMBER }))
    const { sv } = await calculate({
      absences: [...carried, ...absence(C, 'emp-anna', [['2026-09-30', 'sick'], ['2026-10-05', 'vacation']])],
    })
    expect(sv).toEqual([])
  })

  it('names only sick days for hourly pay: the other absence was never paid', async () => {
    const emp = employee(C, 'emp-tim', {
      first_name: 'Tim',
      salary_type: 'hourly',
      monthly_salary: null,
      hourly_rate: 200,
    })
    const { sv } = await calculate({
      emp,
      absences: absence(C, 'emp-tim', [['2026-10-26', 'vab'], ['2026-10-28', 'sick']]),
    })
    expect(sv[0]).toContain('Tim Testsson (2026-10-28)')
  })

  it('is silent on a correction, which keeps the window of the run it corrects', async () => {
    const { sv } = await calculate({
      absences: OCTOBER_SICK,
      runs: [
        november({ id: 'run-2026-11-original', status: 'corrected' }),
        november({ is_correction: true, corrects_run_id: 'run-2026-11-original' }),
      ],
    })
    expect(sv).toEqual([])
  })
})
