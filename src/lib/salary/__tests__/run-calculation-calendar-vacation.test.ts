/**
 * Vacation in the payroll calendar (salary_absence_days, absence_type
 * 'vacation') through the real runSalaryCalculation: the days become a
 * vacation line on the payslip, priced exactly like the same number of days
 * entered by hand (run-calculation-vacation-days.test.ts proves those figures
 * against Semesterlagen 8, 16 a and 16 b §§). Which rows are semesterdagar
 * is proven in register-vacation-days.test.ts.
 *
 * Monday 6 to Friday 10 July 2026 is a week without a holiday.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { addDaysIso } from '@/lib/dates/iso'
import { createLogger } from '@/lib/logger'
import { clearTaxTableCache } from '../tax-tables'
import { splitVacationTaken, type BookedVacationSource } from '../vacation-category'
import { createPayrollFakeDb, type Row } from './payroll-fake-db'
import { absence, draftRun, employee, line, PAYROLL_CONFIG_2026, rosterRow, skatteverketFetch } from './payroll-fixtures'
import { runSalaryCalculation } from '../run-calculation'

const CO = 'company-calendar-vacation'
const RUN = 'run-2026-07'
const EMP = 'emp-vera'
const SRE = `sre-${RUN}-${EMP}`
const MONTHLY = 40000
const NAME = 'Vera Testsson'

interface Scenario {
  employee?: Row
  absences?: Row[]
  lines?: Row[]
  run?: Row
  /** Booked payslips paid 2025-04-25 to 2026-03-25, each on a semesterunderlag of 40 000 kr. */
  history?: boolean
  /** Other runs before this one, with Vera's payslips. */
  earlier?: { runs: Row[]; roster: Row[] }
}

const week = (monday: string): string[] => [0, 1, 2, 3, 4].map((n) => addDaysIso(monday, n))
const vacation = (dates: string[], over: Row = {}): Row[] =>
  absence(CO, EMP, dates.map((date) => [date, 'vacation'] as [string, string])).map((row) => ({ ...row, ...over }))
const JULY_WEEK = week('2026-07-06')

/** The days-only line "Lägg till rad" makes for the same leave. */
const byHand = (quantity: number, over: Row = {}): Row =>
  line(CO, SRE, 'li-vacation', {
    item_type: 'vacation',
    description: 'Semester',
    quantity,
    amount: 0,
    is_taxable: true,
    is_avgift_basis: true,
    is_vacation_basis: false,
    is_gross_deduction: false,
    is_net_deduction: false,
    vacation_category: 'paid',
    sort_order: 30,
    ...over,
  })

function history(): { runs: Row[]; roster: Row[] } {
  const months = [
    '2025-04', '2025-05', '2025-06', '2025-07', '2025-08', '2025-09',
    '2025-10', '2025-11', '2025-12', '2026-01', '2026-02', '2026-03',
  ]
  return {
    runs: months.map((month) =>
      draftRun(CO, `run-${month}`, {
        period_year: Number(month.slice(0, 4)),
        period_month: Number(month.slice(5)),
        payment_date: `${month}-25`,
        status: 'booked',
      }),
    ),
    roster: months.map((month) => ({
      ...rosterRow(CO, `run-${month}`, { id: EMP, employment_degree: 100, salary_type: 'monthly', monthly_salary: MONTHLY }),
      gross_salary: MONTHLY,
      calculation_breakdown: {
        steps: [
          {
            label: 'Semesteravsättning (procentregeln 12 %)',
            formula: '',
            input: { vacation_basis: MONTHLY, rate: 0.12 },
            output: 4800,
          },
        ],
      },
    })),
  }
}

async function run(scenario: Scenario) {
  const vera = employee(CO, EMP, {
    first_name: 'Vera',
    monthly_salary: MONTHLY,
    vacation_rule: 'sammaloneregeln',
    vacation_days_per_year: 25,
    semestertillagg_rate: 0.0043,
    ...scenario.employee,
  })
  const earlier = scenario.earlier ?? (scenario.history ? history() : { runs: [], roster: [] })
  const db = createPayrollFakeDb({
    salary_payroll_config: [PAYROLL_CONFIG_2026],
    company_settings: [
      {
        company_id: CO,
        salary_net_rounding: false,
        salary_calculation_policy: {},
        salary_vacation_year_basis: 'statutory_apr_mar',
      },
    ],
    salary_runs: [
      draftRun(CO, RUN, { period_year: 2026, period_month: 7, payment_date: '2026-07-25', ...scenario.run }),
      ...earlier.runs,
    ],
    employees: [vera],
    salary_run_employees: [rosterRow(CO, RUN, vera), ...earlier.roster],
    salary_line_items: [
      ...(vera.salary_type === 'hourly'
        ? []
        : [line(CO, SRE, 'li-base', { item_type: 'monthly_salary', description: 'Grundlön', amount: vera.monthly_salary })]),
      ...(scenario.lines ?? []),
    ],
    employee_opening_balances: [],
    salary_absence_days: scenario.absences ?? [],
    salary_worked_days: [],
    shift_premium_rules: [],
    employee_benefits: [],
    employee_recurring_lines: [],
  })
  const calculate = () =>
    runSalaryCalculation({
      supabase: db.supabase,
      companyId: CO,
      salaryRunId: RUN,
      log: createLogger('test/run-calculation-calendar-vacation'),
      requestId: 'req_calendar_vacation',
    })
  const result = await calculate()
  return {
    db,
    calculate,
    result,
    warnings: result.ok ? result.warnings : [],
    roster: db.rows('salary_run_employees').find((row) => row.id === SRE) as Row,
    derived: db.rows('salary_line_items').filter((row) => row.calculation_source === 'vacation_pay'),
  }
}

/** The figures of a payslip that vacation can move. */
function figures(roster: Row) {
  return {
    gross: roster.gross_salary,
    tax: roster.tax_withheld,
    net: roster.net_salary,
    avgifterBasis: roster.avgifter_basis,
    avgifter: roster.avgifter_amount,
    accrual: roster.vacation_accrual,
    daysTaken: roster.vacation_days_taken,
    factor: roster.vacation_paid_days_per_day_off,
  }
}

describe('runSalaryCalculation: vacation in the payroll calendar', () => {
  beforeEach(() => {
    clearTaxTableCache()
    vi.stubGlobal('fetch', vi.fn(skatteverketFetch))
  })
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('a week becomes a vacation line of 5 days with its dates, and the semestertillägg next to it', async () => {
    const { roster, derived } = await run({ absences: vacation(JULY_WEEK) })
    expect(derived).toEqual([
      expect.objectContaining({
        item_type: 'vacation',
        calculation_source: 'vacation_pay',
        description: 'Semester 2026-07-06 till 2026-07-10',
        quantity: 5,
        amount: 0,
        vacation_category: null,
      }),
      // 5 x 0,43 % x 40 000 kr (16 a §).
      expect.objectContaining({ quantity: null, amount: 860 }),
    ])
    expect(roster.gross_salary).toBe(MONTHLY + 860)
    expect(roster.vacation_days_taken).toBe(5)
  }, 30_000)

  it.each([
    ['sammalöneregeln', { vacation_rule: 'sammaloneregeln' }, 5, 'paid'],
    ['procentregeln', { vacation_rule: 'procentregeln' }, 5, 'paid'],
    ['semesterersättning with every salary: the leave is unpaid', { vacation_rule: 'semesterersattning' }, 5, 'unpaid'],
    [
      'four days a week',
      { vacation_rule: 'sammaloneregeln', workdays_per_week: 4, hours_per_week: 32, employment_degree: 80 },
      4,
      'paid',
    ],
    ['no vacation rule: the days give nothing beside the salary', { vacation_rule: 'none' }, 5, 'paid'],
    [
      'procentregeln by the hour',
      { vacation_rule: 'procentregeln', salary_type: 'hourly', hourly_rate: 200, monthly_salary: 0 },
      5,
      'paid',
    ],
  ])('pays the same as the days entered by hand: %s', async (_name, emp, days, category) => {
    const calendar = await run({ employee: emp, absences: vacation(JULY_WEEK), history: true })
    const hand = await run({ employee: emp, lines: [byHand(days, { vacation_category: category })], history: true })
    expect(calendar.result).toMatchObject({ ok: true })
    expect(hand.result).toMatchObject({ ok: true })
    expect(figures(calendar.roster)).toEqual(figures(hand.roster))
    expect(figures(calendar.roster).daysTaken).toBe(days)

    // And the vacation ledger takes the same days from the same pool.
    const ledger = (out: typeof calendar) =>
      splitVacationTaken(
        [
          {
            ...(out.roster as unknown as BookedVacationSource),
            line_items: out.db.rows('salary_line_items').filter((row) => row.salary_run_employee_id === SRE) as never,
          },
        ],
        {},
        '2025',
      )
    expect(ledger(calendar)).toEqual(ledger(hand))
    expect(ledger(calendar)).toMatchObject({ paid: category === 'paid' ? 5 : 0, unpaid: category === 'unpaid' ? 5 : 0 })
  }, 60_000)

  it('calculating again replaces the rows, and a day removed from the calendar leaves the payslip', async () => {
    const { db, calculate } = await run({ absences: vacation(JULY_WEEK) })
    expect((await calculate()).ok).toBe(true)
    const derived = () => db.rows('salary_line_items').filter((row) => row.calculation_source === 'vacation_pay')
    expect(derived().map((row) => [row.quantity, row.amount])).toEqual([
      [5, 0],
      [null, 860],
    ])

    await db.supabase.from('salary_absence_days').delete().eq('absence_date', '2026-07-10')
    expect((await calculate()).ok).toBe(true)
    expect(derived().map((row) => [row.description, row.quantity])).toEqual([
      ['Semester 2026-07-06 till 2026-07-09', 4],
      [expect.stringContaining('Semestertillägg 4 dagar'), null],
    ])
    expect(db.rows('salary_run_employees').find((row) => row.id === SRE)?.vacation_days_taken).toBe(4)
  }, 30_000)

  it('vacation is no absence deduction: nothing is taken off the salary as sick, VAB or unpaid leave', async () => {
    const { db, roster } = await run({ absences: vacation(JULY_WEEK) })
    expect(db.rows('salary_line_items').map((row) => row.item_type)).toEqual(['monthly_salary', 'vacation', 'vacation'])
    expect([roster.sick_days, roster.vab_days, roster.parental_days]).toEqual([0, 0, 0])
  }, 30_000)

  it('days that cannot be priced refuse the run by name and say where to remove them', async () => {
    const { result, db } = await run({ employee: { vacation_rule: 'procentregeln' }, absences: vacation(JULY_WEEK) })
    expect(result).toMatchObject({
      ok: false,
      code: 'SALARY_RUN_VACATION_PAY_UNDETERMINED',
      messageSv: expect.stringMatching(/^Vera Testsson: .*registrerad i lönekalendern: ta bort den där/),
      messageEn: expect.stringContaining('registered in the payroll calendar: remove it there'),
    })
    expect(db.rows('salary_line_items').map((row) => row.id)).toEqual(['li-base'])
  }, 30_000)

  it('a day with both vacation and sick leave refuses the run and names the day (15 §)', async () => {
    const { result } = await run({
      absences: [...vacation(JULY_WEEK), ...absence(CO, EMP, [['2026-07-08', 'sick']])],
    })
    expect(result).toMatchObject({
      ok: false,
      code: 'SALARY_RUN_VACATION_PAY_UNDETERMINED',
      messageSv: expect.stringContaining('2026-07-08 har både semester och annan frånvaro'),
    })
  }, 30_000)

  it('warns when the payslip has a vacation line entered by hand too', async () => {
    const { warnings, roster } = await run({ absences: vacation(JULY_WEEK), lines: [byHand(5)] })
    expect(warnings).toContainEqual(expect.stringContaining(`både i lönekalendern och på en inlagd semesterrad: ${NAME}`))
    expect(roster.vacation_days_taken).toBe(10)
  }, 30_000)

  it('warns when the days are more than the paid days left, and pays them all the same (4, 7 §§)', async () => {
    // Hired 1 May 2026: nothing earned in April 2025 to March 2026.
    const unearned = await run({ employee: { employment_start: '2026-05-01' }, absences: vacation(JULY_WEEK) })
    expect(unearned.warnings).toContainEqual(expect.stringContaining(`enligt de bokförda lönekörningarna: ${NAME} (5 uttagna, 0 kvar)`))
    expect(unearned.roster).toMatchObject({ vacation_days_taken: 5, gross_salary: MONTHLY + 860 })

    // 25 days earned, 22 taken in June: three left for five days.
    const june = draftRun(CO, 'run-2026-06', { period_year: 2026, period_month: 6, payment_date: '2026-06-25', status: 'booked' })
    const juneSlip = {
      ...rosterRow(CO, 'run-2026-06', { id: EMP, employment_degree: 100, salary_type: 'monthly', monthly_salary: MONTHLY }),
      vacation_days_taken: 22,
    }
    const short = await run({ absences: vacation(JULY_WEEK), earlier: { runs: [june], roster: [juneSlip] } })
    expect(short.warnings).toContainEqual(expect.stringContaining(`${NAME} (5 uttagna, 3 kvar)`))

    // A line by hand counts too, also one with its own amount: 8 left, 5 + 4 taken.
    const june17 = { ...juneSlip, vacation_days_taken: 17 }
    const withLine = await run({
      absences: vacation(JULY_WEEK),
      lines: [byHand(4, { amount: 688 })],
      earlier: { runs: [june], roster: [june17] },
    })
    expect(withLine.warnings).toContainEqual(expect.stringContaining(`${NAME} (9 uttagna, 8 kvar)`))
    const saved = await run({
      absences: vacation(JULY_WEEK),
      lines: [byHand(4, { vacation_category: 'saved' })],
      earlier: { runs: [june], roster: [june17] },
    })
    expect(saved.warnings.filter((text) => text.includes('de bokförda lönekörningarna'))).toEqual([])
  }, 30_000)

  it('says nothing about the balance while the days are left, counted in days off at four days a week', async () => {
    const { warnings } = await run({
      employee: { workdays_per_week: 4, hours_per_week: 32, employment_degree: 80 },
      absences: vacation([...JULY_WEEK, ...week('2026-07-13'), ...week('2026-07-20'), ...week('2026-07-27')].filter((d) => d <= '2026-07-31')),
    })
    expect(warnings.filter((text) => text.includes('de bokförda lönekörningarna'))).toEqual([])
    expect(warnings.filter((text) => text.includes('en del av en vecka'))).toEqual([])
  }, 30_000)

  it('a schedule shortened after the approval leaves the days as they were', async () => {
    // Approved at 6.4 h a day, calculated at 8 h a day.
    const { roster } = await run({ absences: vacation(JULY_WEEK, { hours: 6.4 }) })
    expect(roster.vacation_days_taken).toBe(5)
  }, 30_000)

  it('asks for a check of a part of a week at fewer than five days a week', async () => {
    const { warnings, roster } = await run({
      employee: { workdays_per_week: 3, hours_per_week: 24, employment_degree: 60 },
      absences: vacation(['2026-07-08', '2026-07-09', '2026-07-10', '2026-07-13', '2026-07-14']),
    })
    expect(warnings).toContainEqual(expect.stringContaining(`semester en del av en vecka: ${NAME} (2026-07-08 till 2026-07-14)`))
    expect(roster.vacation_days_taken).toBe(5)
  }, 30_000)

  it('days after the last day of employment are not counted, and are told', async () => {
    const { warnings, derived } = await run({ employee: { employment_end: '2026-07-08' }, absences: vacation(JULY_WEEK) })
    expect(derived.find((row) => row.sort_order === 49)).toMatchObject({ description: 'Semester 2026-07-06 till 2026-07-08', quantity: 3 })
    expect(warnings).toContainEqual(expect.stringContaining(`räknas inte: ${NAME} (2026-07-09 till 2026-07-10)`))
  }, 30_000)

  it('late sick leave on a day an earlier run paid as vacation is told, with the way to put it right (15 §)', async () => {
    const { warnings, result, roster } = await run({
      absences: [
        ...vacation(['2026-06-10']),
        ...absence(CO, EMP, [['2026-06-10', 'sick']]).map((row) => ({ ...row, carried_to_run_id: RUN })),
      ],
    })
    expect(result.ok).toBe(true)
    expect(warnings).toContainEqual(expect.stringContaining(`räknade som semester: ${NAME} (2026-06-10)`))
    expect(result.ok && result.warningsEn).toContainEqual(expect.stringContaining(`counted as vacation: ${NAME} (2026-06-10)`))
    expect(roster).toMatchObject({ vacation_days_taken: 0, sick_days: 1 })
  }, 30_000)

  it('warns about a Saturday, which counts no day', async () => {
    const { warnings, roster } = await run({ absences: vacation([...JULY_WEEK, '2026-07-11']) })
    expect(warnings).toContainEqual(expect.stringContaining(`${NAME} (2026-07-11)`))
    expect(roster.vacation_days_taken).toBe(5)
  }, 30_000)

  it('late vacation is named as from an earlier period', async () => {
    const { derived, roster } = await run({
      absences: [...vacation(['2026-06-10', '2026-06-11'], { carried_to_run_id: RUN }), ...vacation(['2026-07-06'])],
    })
    expect(derived[0]).toMatchObject({
      description: 'Semester 2026-06-10 till 2026-06-11, 2026-07-06, varav från tidigare period: 2026-06-10 till 2026-06-11',
      quantity: 3,
    })
    expect(roster.vacation_days_taken).toBe(3)
  }, 30_000)

  it('a run whose pay lines come from another system counts nothing from the calendar, and says so', async () => {
    const { warnings, derived, roster } = await run({ absences: vacation(JULY_WEEK), run: { external_pay_lines: true } })
    expect(derived).toEqual([])
    expect(roster.vacation_days_taken).toBe(0)
    expect(warnings).toContainEqual(expect.stringContaining(`ingen semesterrad har skickats: ${NAME}`))
  }, 30_000)
})
