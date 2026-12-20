import { describe, expect, it } from 'vitest'
import { buildRunReview, reviewEmployee, type ReviewEmployeeFacts } from '../run-review'

const PERIOD = { start: '2026-12-01', end: '2026-12-31' }

function facts(overrides: Partial<ReviewEmployeeFacts> = {}): ReviewEmployeeFacts {
  return {
    employee_id: 'e1',
    name: 'Anna Andersson',
    sre: {
      gross_salary: 35000,
      net_salary: 26300,
      tax_withheld: 8700,
      tax_withheld_override: null,
      monthly_salary: 35000,
      employment_degree: 100,
      tax_table_number: 33,
      hours_worked: null,
      calculated: true,
    },
    employee: {
      clearing_number: '8327',
      bank_account_number: '9123456789',
      email: 'anna@example.se',
      f_skatt_status: 'a_skatt',
      salary_type: 'monthly',
      tax_table_number: 33,
      is_sidoinkomst: false,
      jamkning_percentage: null,
      employment_end: null,
    },
    previous: {
      gross_salary: 35000,
      net_salary: 26300,
      tax_withheld: 8700,
      tax_withheld_override: null,
      monthly_salary: 35000,
      employment_degree: 100,
      tax_table_number: 33,
    },
    lines: [],
    absence: [],
    worked_hours: 0,
    reports_waiting: 0,
    check: null,
    ...overrides,
  }
}

describe('reviewEmployee', () => {
  it('explains a lower pay by the absence in the period, and has nothing to warn about', () => {
    const row = reviewEmployee(
      facts({
        sre: { ...facts().sre, gross_salary: 33240, net_salary: 25110 },
        absence: [{ absence_type: 'sick', days: 2 }, { absence_type: 'vacation', days: 3 }],
      }),
      PERIOD,
    )
    expect(row.change).toBe(-1760)
    expect(row.reasons).toEqual([{ code: 'absence', absence_type: 'sick', days: 2 }, { code: 'vacation', days: 3 }])
    expect(row.warnings).toEqual([])
  })

  it("names a new salary, degree and tax table against last month's", () => {
    const row = reviewEmployee(
      facts({ sre: { ...facts().sre, monthly_salary: 37000, employment_degree: 80, tax_table_number: 34 } }),
      PERIOD,
    )
    expect(row.reasons).toEqual([
      { code: 'salary_changed', from: 35000, to: 37000 },
      { code: 'degree_changed', from: 100, to: 80 },
      { code: 'tax_table_changed', from: 33, to: 34 },
    ])
  })

  it('sums OB and övertid, pay inputs and one-off lines apart, leaving derived lines out of one-off', () => {
    const row = reviewEmployee(
      facts({
        lines: [
          { item_type: 'ob_weekday_evening', amount: 840, quantity: 6, from_pay_input: false, calculated: true },
          { item_type: 'overtime_50', amount: 400, quantity: 2, from_pay_input: false, calculated: true },
          { item_type: 'other', amount: 250, quantity: 1, from_pay_input: true, calculated: false },
          { item_type: 'bonus', amount: 5000, quantity: null, from_pay_input: false, calculated: false },
          { item_type: 'other', amount: 100, quantity: null, from_pay_input: false, calculated: true },
        ],
      }),
      PERIOD,
    )
    expect(row.reasons).toEqual([
      { code: 'premiums', amount: 1240 },
      { code: 'pay_inputs', count: 1, amount: 250 },
      { code: 'one_off', amount: 5000 },
    ])
  })

  it('calls someone with no previous payslip new', () => {
    expect(reviewEmployee(facts({ previous: null }), PERIOD).reasons).toEqual([{ code: 'new_employee' }])
    expect(reviewEmployee(facts({ previous: null }), PERIOD).change).toBe(35000)
  })

  it('warns as approval does, and about what approval does not see', () => {
    const row = reviewEmployee(
      facts({
        employee: {
          ...facts().employee!,
          clearing_number: null,
          bank_account_number: null,
          email: null,
          tax_table_number: null,
          salary_type: 'hourly',
          employment_end: '2026-12-15',
        },
        sre: { ...facts().sre, tax_table_number: null },
        reports_waiting: 2,
      }),
      PERIOD,
    )
    expect(row.warnings.map((w) => w.code)).toEqual([
      'bank_details',
      'email_missing',
      'tax_table_missing',
      'hourly_no_hours',
      'employment_ends',
      'reports_waiting',
    ])
    expect(row.warnings.every((w) => !w.blocking)).toBe(true)
  })

  it('blocks an uncalculated payslip and a negative net', () => {
    expect(reviewEmployee(facts({ sre: { ...facts().sre, calculated: false } }), PERIOD).warnings[0]).toEqual({ code: 'not_calculated', blocking: true })
    const negative = reviewEmployee(facts({ sre: { ...facts().sre, net_salary: -120 } }), PERIOD)
    expect(negative.warnings[0]).toEqual({ code: 'negative_net', blocking: true, net: -120 })
  })

  it('warns when idrottsersättning reaches the limit, and asks for no tax table', () => {
    const noTable = { employee: { ...facts().employee!, tax_table_number: null }, sre: { ...facts().sre, tax_table_number: null } }
    const at = reviewEmployee(facts({ ...noTable, sports_compensation: { current: true, paid: 29600, exempt: 0, prisbasbelopp: 59200 } }), PERIOD)
    expect(at.warnings).toEqual([{ code: 'sports_compensation_limit', blocking: false, paid: 29600, limit: 29600 }])
    const below = reviewEmployee(facts({ ...noTable, sports_compensation: { current: true, paid: 29599.99, exempt: 0, prisbasbelopp: 59200 } }), PERIOD)
    expect(below.warnings).toEqual([])
  })

  it('warns about the avgifter on the earlier months once the payslip is ordinary pay', () => {
    const year = { current: false, paid: 30000, exempt: 20000, prisbasbelopp: 59200 }
    expect(reviewEmployee(facts({ sports_compensation: year }), PERIOD).warnings).toEqual([
      { code: 'sports_compensation_earlier', blocking: false, exempt: 20000, limit: 29600 },
    ])
    expect(reviewEmployee(facts({ sports_compensation: { ...year, exempt: 0 } }), PERIOD).warnings).toEqual([])
    expect(reviewEmployee(facts({ sports_compensation: { ...year, paid: 29599 } }), PERIOD).warnings).toEqual([])
  })

  it('holds a check only for the net it was made at', () => {
    const check = { checked_at: '2026-12-20T10:00:00Z', checked_by: 'u1', checked_net: 26300 }
    expect(reviewEmployee(facts({ check }), PERIOD).checked).toEqual({ at: check.checked_at, by: 'u1' })
    const moved = facts({ check, sre: { ...facts().sre, net_salary: 25000 } })
    expect(reviewEmployee(moved, PERIOD).checked).toBeNull()
  })
})

describe('buildRunReview', () => {
  it('puts the largest change first and counts checks and warnings', () => {
    const review = buildRunReview({
      run: { id: 'r1', status: 'review' },
      previousRun: { salary_run_id: 'r0', period_year: 2026, period_month: 11 },
      period: PERIOD,
      employees: [
        facts({ employee_id: 'small', name: 'Bo', sre: { ...facts().sre, gross_salary: 35100 } }),
        facts({ employee_id: 'big', name: 'Cia', sre: { ...facts().sre, gross_salary: 30000 }, reports_waiting: 1 }),
        facts({ employee_id: 'none', name: 'Ada', check: { checked_at: 'x', checked_by: null, checked_net: 26300 } }),
      ],
    })
    expect(review.employees.map((e) => e.employee_id)).toEqual(['big', 'small', 'none'])
    expect(review).toMatchObject({ checked: 1, total: 3, blocking: 0, warnings: 1 })
  })
})
