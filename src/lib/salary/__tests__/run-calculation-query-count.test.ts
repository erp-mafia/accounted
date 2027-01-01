/**
 * How a salary calculation talks to the database as the roster grows, and
 * what it leaves behind when it stops part-way.
 *
 * A run used to read absence, worked days, förmåner and recurring lines and
 * write every derived payslip line once per employee: 27 statements for one
 * employee, 925 for fifty. The inputs are now read once per run and the
 * derived lines written in bulk. What still grows with the roster is one
 * update per roster row (only the computed columns, so an edit made
 * meanwhile survives) and the writes that touch rows only when something
 * changed (the Grundlön amount, a stale pay-type snapshot).
 *
 * The figures themselves are pinned by run-calculation-golden.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createLogger } from '@/lib/logger'
import { clearTaxTableCache } from '../tax-tables'
import { runCalculationState } from '../calculation-state'
import { runSalaryCalculation } from '../run-calculation'
import { setRunEmployeeSalary } from '../run-employees'
import { createPayrollFakeDb, type PayrollFakeDbOptions, type Row } from './payroll-fake-db'
import {
  absence,
  draftRun,
  employee,
  line,
  PAYROLL_CONFIG_2026,
  rosterRow,
  skatteverketFetch,
  worked,
} from './payroll-fixtures'

const COMPANY = 'company-count'
const RUN = 'run-count-2026-09'

/**
 * N employees, every `hourlyEvery`-th one hourly with three registered
 * shifts; each monthly employee has a förmån, a recurring line, a sick day
 * and a Grundlön line already at this month's amount. Four tax tables, two
 * columns, one OB rule.
 */
function roster(n: number, hourlyEvery = 3): Record<string, Row[]> {
  const employees: Row[] = []
  const rows: Row[] = []
  const lines: Row[] = []
  const absences: Row[] = []
  const workedDays: Row[] = []
  const benefits: Row[] = []
  const recurring: Row[] = []
  for (let i = 0; i < n; i++) {
    const id = `emp-${String(i).padStart(3, '0')}`
    const hourly = i % hourlyEvery === hourlyEvery - 1
    const emp = employee(COMPANY, id, {
      salary_type: hourly ? 'hourly' : 'monthly',
      monthly_salary: hourly ? null : 30000 + i * 100,
      hourly_rate: hourly ? 190 : null,
      tax_table_number: 30 + (i % 4),
      tax_column: i % 5 === 4 ? 2 : 1,
    })
    employees.push(emp)
    const sre = rosterRow(COMPANY, RUN, emp)
    rows.push(sre)
    lines.push(
      line(COMPANY, sre.id as string, `li-${id}-base`, {
        item_type: hourly ? 'hourly_salary' : 'monthly_salary',
        description: hourly ? 'Timlön' : 'Grundlön',
        amount: hourly ? 0 : 30000 + i * 100,
      }),
    )
    if (hourly) {
      workedDays.push(
        ...worked(COMPANY, id, [
          ['2026-09-01', 8, '08:00:00', '16:00:00'],
          ['2026-09-02', 8, '14:00:00', '22:00:00'],
          ['2026-09-05', 6, '10:00:00', '16:00:00'],
        ]),
      )
    } else {
      absences.push(...absence(COMPANY, id, [['2026-09-08', 'sick']]))
      benefits.push({
        id: `ben-${id}`,
        company_id: COMPANY,
        employee_id: id,
        benefit_type: 'meals',
        description: 'Kostförmån',
        monthly_value: 1240,
        is_active: true,
        valid_from: '2026-01-01',
        valid_to: null,
        created_at: '2026-01-02T08:00:00Z',
      })
      recurring.push({
        id: `rec-${id}`,
        company_id: COMPANY,
        employee_id: id,
        item_type: 'net_deduction_union',
        description: 'Fackavgift',
        amount: -450,
        account_number: null,
        is_active: true,
        valid_from: '2026-01-01',
        valid_to: null,
        created_at: '2026-01-02T08:00:00Z',
      })
    }
  }
  return {
    salary_payroll_config: [PAYROLL_CONFIG_2026],
    company_settings: [{ company_id: COMPANY, entity_type: 'aktiebolag', salary_net_rounding: true, salary_calculation_policy: {} }],
    salary_runs: [draftRun(COMPANY, RUN, { period_year: 2026, period_month: 9, payment_date: '2026-09-25' })],
    employees,
    salary_run_employees: rows,
    salary_line_items: lines,
    employee_opening_balances: [],
    salary_absence_days: absences,
    salary_worked_days: workedDays,
    shift_premium_rules: [
      {
        id: 'rule-weekend',
        company_id: COMPANY,
        name: 'OB helg',
        applies_to_all_employees: true,
        applies_to_employee_ids: [],
        day_of_week: [6, 7],
        start_time: '00:00:00',
        end_time: '00:00:00',
        premium_percent: 50,
        item_type: 'ob_weekend',
        priority: 1,
        is_active: true,
      },
    ],
    employee_benefits: benefits,
    employee_recurring_lines: recurring,
  }
}

async function calculate(seed: Record<string, Row[]>, options?: PayrollFakeDbOptions) {
  const db = createPayrollFakeDb(seed, options)
  const result = await runSalaryCalculation({
    supabase: db.supabase,
    companyId: COMPANY,
    salaryRunId: RUN,
    log: createLogger('test/run-calculation-query-count'),
    requestId: 'req_count',
  })
  return { db, result }
}

const writes = (db: ReturnType<typeof createPayrollFakeDb>) => db.queries.filter((q) => q.op !== 'select')

describe('runSalaryCalculation statements', () => {
  let fetchSpy: ReturnType<typeof vi.fn>
  beforeEach(() => {
    clearTaxTableCache()
    fetchSpy = vi.fn(skatteverketFetch)
    vi.stubGlobal('fetch', fetchSpy)
  })
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('sends a fixed set of statements plus one roster update per employee', async () => {
    const small = await calculate(roster(10))
    clearTaxTableCache()
    const large = await calculate(roster(90))

    expect(small.result.ok).toBe(true)
    expect(large.result.ok).toBe(true)
    // 28: the 20 run-level statements, plus the late days carried to the
    // run (lib/salary/late-days.ts) read once for absence and once for
    // worked days, plus the pay-input register (lib/salary/pay-inputs.ts):
    // its rows in the window, its rows carried here, the company's pay
    // types, and the delete of the lines derived from it last time, plus the
    // absence before the window that no run reads (loadUnreadAbsence), plus
    // the check of the roster before the first write. All whatever the roster
    // size.
    expect(small.db.queries.length).toBe(28 + 10)
    expect(large.db.queries.length).toBe(28 + 90)
    const rosterUpdates = large.db.queries.filter((q) => q.table === 'salary_run_employees' && q.op === 'update')
    expect(rosterUpdates).toHaveLength(90)
    expect(rosterUpdates.every((q) => q.rows === 1)).toBe(true)
    // One insert carries every derived line.
    expect(large.db.queries.filter((q) => q.table === 'salary_line_items' && q.op === 'insert')).toHaveLength(1)
  })

  it("keeps an edit of this month's salary made while the run was calculated, and refuses the calculation that missed it", async () => {
    const rowId = `sre-${RUN}-emp-000`
    // The same run with 45 000 set before the calculation: what the edited
    // run must come to.
    const seededEdit = roster(3)
    seededEdit.salary_run_employees = seededEdit.salary_run_employees.map((row) =>
      row.id === rowId ? { ...row, monthly_salary: 45000 } : row,
    )
    const control = await calculate(seededEdit)
    clearTaxTableCache()

    let edited = false
    const db = createPayrollFakeDb(roster(3), {
      // After every read, before the first write: another session sets this
      // month's salary on the draft, through the door that clears the
      // calculation before it writes.
      beforeStatement: async ({ op }) => {
        if (edited || op === 'select') return
        edited = true
        const saved = await setRunEmployeeSalary(db.supabase, {
          companyId: COMPANY,
          salaryRunId: RUN,
          employeeId: 'emp-000',
          monthlySalary: 45000,
        })
        expect(saved).toMatchObject({ ok: true })
      },
    })
    const calculateRun = () =>
      runSalaryCalculation({
        supabase: db.supabase,
        companyId: COMPANY,
        salaryRunId: RUN,
        log: createLogger('test/run-calculation-query-count'),
        requestId: 'req_count',
      })
    const row = () => db.rows('salary_run_employees').find((r) => r.id === rowId)!
    const state = () => runCalculationState(db.rows('salary_runs')[0] as never, db.rows('salary_run_employees') as never)

    const result = await calculateRun()

    expect(edited).toBe(true)
    // Figures from 30 000 are not saved as the run's: the run stays stale,
    // so review, approval and booking refuse it until it is calculated again.
    expect(result).toEqual({ ok: false, code: 'SALARY_RUN_CALCULATE_INPUT_CHANGED' })
    expect(row().monthly_salary).toBe(45000)
    expect(row().calculation_breakdown).toBeNull()
    expect(state()).not.toBe('current')

    expect(await calculateRun()).toMatchObject({ ok: true })
    expect(state()).toBe('current')
    const controlRow = control.db.rows('salary_run_employees').find((r) => r.id === rowId)!
    const figures = ({ gross_salary, tax_withheld, net_salary, avgifter_amount, calculation_breakdown }: Row) => ({
      gross_salary,
      tax_withheld,
      net_salary,
      avgifter_amount,
      calculation_breakdown,
    })
    expect(figures(row())).toEqual(figures(controlRow))
  })

  it('refused part-way through the roster, leaves the whole run stale, not rows of two calculations over old totals', async () => {
    // Calculated once: every row current, the run's totals and params set.
    const { db } = await calculate(roster(3))
    clearTaxTableCache()
    const totalsBefore = db.rows('salary_runs')[0].total_gross
    const second = `sre-${RUN}-emp-001`
    let saves = 0
    const racing = createPayrollFakeDb(
      { ...roster(3), salary_runs: db.rows('salary_runs'), salary_run_employees: db.rows('salary_run_employees') },
      {
        // Another calculation of the run saves the second row just before
        // this one does: the first row is this calculation's, the second the
        // other's, both with a breakdown.
        beforeStatement: ({ table, op }) => {
          if (table !== 'salary_run_employees' || op !== 'update') return
          saves += 1
          if (saves === 2) racing.edit('salary_run_employees', second, { calculation_breakdown: { steps: [] }, gross_salary: 1 })
        },
      },
    )

    const result = await runSalaryCalculation({
      supabase: racing.supabase,
      companyId: COMPANY,
      salaryRunId: RUN,
      log: createLogger('test/run-calculation-query-count'),
      requestId: 'req_count',
    })

    expect(result).toEqual({ ok: false, code: 'SALARY_RUN_CALCULATE_INPUT_CHANGED' })
    // The run's totals are an earlier calculation's: no row may read current over them.
    expect(racing.rows('salary_runs')[0].total_gross).toBe(totalsBefore)
    expect(racing.rows('salary_run_employees').every((row) => row.calculation_breakdown === null)).toBe(true)
    expect(runCalculationState(racing.rows('salary_runs')[0] as never, racing.rows('salary_run_employees') as never)).toBe('stale')
  })

  it('fetches each tax table once, whatever the number of columns used', async () => {
    await calculate(roster(10))
    // Tables 30-33 with columns 1 and 2: two section requests per table.
    expect(fetchSpy).toHaveBeenCalledTimes(8)
  })

  it('pages the run-level reads past the 1000-row cap', async () => {
    // 350 hourly employees x 3 shifts = 1050 worked-day rows.
    const { db, result } = await calculate(roster(350, 1))

    expect(result.ok).toBe(true)
    expect(db.queries.filter((q) => q.table === 'salary_worked_days')).toEqual([
      { table: 'salary_worked_days', op: 'select', rows: 1000 },
      // The late days carried to the run: none, one page.
      { table: 'salary_worked_days', op: 'select', rows: 0 },
      { table: 'salary_worked_days', op: 'select', rows: 50 },
    ])
    const hours = db.rows('salary_run_employees').map((row) => row.hours_worked)
    expect(hours).toHaveLength(350)
    expect(new Set(hours)).toEqual(new Set([22]))
  })

  it('writes nothing when an employee is refused part-way through the roster', async () => {
    const seed = roster(6)
    // emp-004: a second förmån type next to a payment for a förmån.
    seed.employee_benefits.push({
      id: 'ben-emp-004-housing',
      company_id: COMPANY,
      employee_id: 'emp-004',
      benefit_type: 'housing',
      description: 'Bostadsförmån',
      monthly_value: 2500,
      is_active: true,
      valid_from: '2026-01-01',
      valid_to: null,
      created_at: '2026-01-03T08:00:00Z',
    })
    seed.employee_recurring_lines.push({
      id: 'rec-emp-004-payment',
      company_id: COMPANY,
      employee_id: 'emp-004',
      item_type: 'net_deduction_benefit_payment',
      description: 'Egen betalning',
      amount: -500,
      account_number: null,
      is_active: true,
      valid_from: '2026-01-01',
      valid_to: null,
      created_at: '2026-01-03T08:00:00Z',
    })

    const { db, result } = await calculate(seed)

    expect(result).toMatchObject({ ok: false, code: 'VALIDATION_ERROR' })
    expect(writes(db)).toEqual([])
  })

  it('stops at a failed line insert before the roster rows and the run totals', async () => {
    const { db, result } = await calculate(roster(6), {
      failOn: ({ table, op }) => table === 'salary_line_items' && op === 'insert',
    })

    expect(result).toMatchObject({ ok: false, code: 'DATABASE_ERROR' })
    // No roster row is saved and no totals are written. The one roster
    // update is the clear of the run's calculation that every failure past
    // the first write makes.
    expect(writes(db).filter((q) => q.table === 'salary_run_employees' && q.op === 'update')).toHaveLength(1)
    expect(writes(db).map((q) => `${q.table}.${q.op}`)).not.toContain('salary_runs.update')
    expect(db.rows('salary_run_employees').every((row) => row.calculation_breakdown === null && row.gross_salary === 0)).toBe(true)
    expect(db.rows('salary_runs')[0].calculation_params).toBeNull()
  })

  it('clears an earlier calculation when it stops part-way, so its rows never read current over lines it replaced', async () => {
    const { db } = await calculate(roster(3))
    clearTaxTableCache()
    const failing = createPayrollFakeDb(
      { ...roster(3), salary_runs: db.rows('salary_runs'), salary_run_employees: db.rows('salary_run_employees') },
      { failOn: ({ table, op }) => table === 'salary_line_items' && op === 'insert' },
    )

    const result = await runSalaryCalculation({
      supabase: failing.supabase,
      companyId: COMPANY,
      salaryRunId: RUN,
      log: createLogger('test/run-calculation-query-count'),
      requestId: 'req_count',
    })

    // The derived lines were deleted and not written back: the earlier
    // calculation's rows must not read current without them.
    expect(result).toMatchObject({ ok: false, code: 'DATABASE_ERROR' })
    expect(runCalculationState(failing.rows('salary_runs')[0] as never, failing.rows('salary_run_employees') as never)).toBe('stale')
  })

  it('answers DATABASE_ERROR and writes nothing when a run-level read fails', async () => {
    const { db, result } = await calculate(roster(6), {
      failOn: ({ table, op }) => table === 'employee_benefits' && op === 'select',
    })

    expect(result).toMatchObject({
      ok: false,
      code: 'DATABASE_ERROR',
      details: { message: 'injected failure: select employee_benefits', code: 'XX000' },
    })
    expect(writes(db)).toEqual([])
  })

  it('lets a failed absence read propagate, as before', async () => {
    await expect(
      calculate(roster(6), { failOn: ({ table }) => table === 'salary_absence_days' }),
    ).rejects.toThrow(/Failed to load absence/)
  })
})
