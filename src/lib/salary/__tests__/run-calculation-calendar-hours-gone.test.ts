/**
 * An hourly employee's hours_worked holds, after a calculation, the sum of
 * the worked days in the run's window (run-calculation.ts, step 8g), and the
 * row says so in hours_worked_from_calendar, written in the same update
 * (entered-hours-warnings.ts).
 *
 * That sum is no total anyone entered. Once every worked day it added up has
 * left the window (deleted, moved to another date or carried to another
 * run), the next calculation pays none of it, clears it and names it. It used
 * to pay it as if someone had entered it: hours no day of the window held,
 * and hours moved to another run's window paid by both runs. A total someone
 * does enter is paid, also when it is the same figure.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createLogger } from '@/lib/logger'
import { clearTaxTableCache } from '../tax-tables'
import { addEmployeeToRun, removeEmployeeFromRun, setRunEmployeeSalary } from '../run-employees'
import { correctSalaryRun } from '../correct-run'
import { createPayrollFakeDb, type Row } from './payroll-fake-db'
import { draftRun, employee, line, PAYROLL_CONFIG_2026, rosterRow, skatteverketFetch, worked } from './payroll-fixtures'
import { runSalaryCalculation } from '../run-calculation'

// A correction (correct-run.ts) revokes the original's payslip links and
// resyncs the vacation ledger; neither is what these tests read.
vi.mock('@/lib/salary/payslips/links', () => ({ revokeLinksForRun: vi.fn(async () => {}) }))
vi.mock('@/lib/salary/vacation-ledger', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/salary/vacation-ledger')>()),
  syncVacationLedgerForEmployees: vi.fn(async () => ({ ok: true })),
}))

const H = 'company-h'
const NOV = 'run-h-2026-11'
const DEC = 'run-h-2026-12'
const TIM = 'emp-tim'

const NOVEMBER_RUN = draftRun(H, NOV, { period_year: 2026, period_month: 11, payment_date: '2026-11-25' })
const DECEMBER_RUN = draftRun(H, DEC, { period_year: 2026, period_month: 12, payment_date: '2026-12-25' })

/** 14 hours on two December days, unless the test says otherwise. */
const DECEMBER_DAYS: Array<[string, number, string | null, string | null]> = [
  ['2026-12-07', 8, null, null],
  ['2026-12-08', 6, null, null],
]

function seed(options: { runs?: Row[]; days?: Array<[string, number, string | null, string | null]> } = {}): Record<string, Row[]> {
  const tim = employee(H, TIM, {
    first_name: 'Tim',
    salary_type: 'hourly',
    monthly_salary: 0,
    hourly_rate: 187.5,
    hours_per_week: 40,
    workdays_per_week: 5,
  })
  const runs = options.runs ?? [DECEMBER_RUN]
  return {
    salary_payroll_config: [PAYROLL_CONFIG_2026],
    company_settings: [{ company_id: H, salary_net_rounding: false, salary_calculation_policy: {} }],
    salary_runs: runs.map((run) => ({ ...run })),
    employees: [tim],
    salary_run_employees: runs.map((run) => rosterRow(H, run.id as string, tim)),
    // Seeded the way addEmployeeToRun seeds an hourly row without hours.
    salary_line_items: runs.map((run) =>
      line(H, `sre-${run.id as string}-${TIM}`, `li-${run.id as string}-base`, {
        item_type: 'hourly_salary',
        description: 'Timlön',
        unit_price: 187.5,
        amount: 0,
      }),
    ),
    employee_opening_balances: [],
    salary_absence_days: [],
    salary_worked_days: worked(H, TIM, options.days ?? DECEMBER_DAYS),
    shift_premium_rules: [],
    employee_benefits: [],
    employee_recurring_lines: [],
  }
}

type Db = ReturnType<typeof createPayrollFakeDb>

async function calculate(db: Db, runId = DEC) {
  const result = await runSalaryCalculation({
    supabase: db.supabase,
    companyId: H,
    salaryRunId: runId,
    log: createLogger('test/run-calculation-calendar-hours-gone'),
    requestId: 'req_calendar_hours_gone',
  })
  if (!result.ok) throw new Error(`calculation refused: ${result.code} ${JSON.stringify(result.details)}`)
  return result
}

/**
 * PostgREST before the migration that adds hours_worked_from_calendar: a
 * payslip write naming it is refused (PGRST204) and writes nothing.
 */
const BEFORE_THE_MIGRATION = {
  failOn: ({ table, values }: { table: string; values?: Row | Row[] }) =>
    table === 'salary_run_employees' && [values ?? []].flat().some((row) => 'hours_worked_from_calendar' in row)
      ? { code: 'PGRST204', message: "Could not find the 'hours_worked_from_calendar' column of 'salary_run_employees' in the schema cache" }
      : false,
}

/** Tim's payslip on a run: what it pays, the hours it keeps and its Timlön line. */
function payslip(db: Db, runId = DEC) {
  const row = db.rows('salary_run_employees').find((r) => r.salary_run_id === runId && r.employee_id === TIM)!
  const timlon = db
    .rows('salary_line_items')
    .filter((li) => li.salary_run_employee_id === row.id && li.item_type === 'hourly_salary')
    .map(({ description, quantity, amount }) => ({ description, quantity, amount }))
  return { id: row.id as string, gross: row.gross_salary, hoursWorked: row.hours_worked, timlon }
}

function recorded(db: Db, runId = DEC) {
  return (db.rows('salary_runs').find((r) => r.id === runId)!.calculation_params as Row).hours_worked_from_calendar
}

/** The warnings that name Tim, with their English at the same place. */
function timWarnings(result: Awaited<ReturnType<typeof calculate>>) {
  return result.warnings
    .map((sv, index) => ({ sv, en: result.warningsEn?.[index] }))
    .filter(({ sv }) => sv.includes('Tim Testsson'))
}

async function deleteTimsDays(db: Db) {
  const { error } = await db.supabase.from('salary_worked_days').delete().eq('company_id', H).eq('employee_id', TIM)
  expect(error).toBeNull()
}

describe('runSalaryCalculation: the calendar sum stored in hours_worked once its days are gone', () => {
  beforeEach(() => {
    clearTaxTableCache()
    vi.stubGlobal('fetch', vi.fn(skatteverketFetch))
  })
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('pays hours moved to another run once, by the run that reads them', async () => {
    const db = createPayrollFakeDb(seed({ runs: [NOVEMBER_RUN, DECEMBER_RUN] }))
    await calculate(db, DEC)
    expect(payslip(db, DEC)).toMatchObject({ gross: 2625, hoursWorked: 14 })
    expect(recorded(db, DEC)).toEqual({ [payslip(db, DEC).id]: 14 })

    // The hours were worked in November: both days move there.
    db.edit('salary_worked_days', 'wd-emp-tim-2026-12-07', { work_date: '2026-11-09' })
    db.edit('salary_worked_days', 'wd-emp-tim-2026-12-08', { work_date: '2026-11-10' })
    await calculate(db, NOV)
    expect(payslip(db, NOV)).toMatchObject({ gross: 2625, hoursWorked: 14 })

    // December reads no day of them any more: it pays none, and keeps none.
    const result = await calculate(db, DEC)
    expect(payslip(db, DEC)).toEqual({
      id: `sre-${DEC}-${TIM}`,
      gross: 0,
      hoursWorked: null,
      timlon: [{ description: 'Timlön', quantity: null, amount: 0 }],
    })
    expect(recorded(db, DEC)).toEqual({})
    expect(timWarnings(result)).toEqual([
      {
        sv:
          'Timmar som räknades från kalendern vid förra beräkningen finns inte längre bland dagarna som den här lönekörningen läser, så de betalas inte: Tim Testsson (14 tim). ' +
          'Ska de betalas här, för in dem i kalendern igen eller ange dem som ett totalt antal timmar och beräkna om.',
        en:
          'Hours taken from the calendar at the last calculation are no longer among the days this salary run reads, so they are not paid: Tim Testsson (14 h). ' +
          'If they should be paid here, enter them in the calendar again or as a total number of hours, and recalculate.',
      },
    ])

    // The next calculation has nothing left to say.
    expect(timWarnings(await calculate(db, DEC))).toEqual([])
    expect(payslip(db, DEC)).toMatchObject({ gross: 0, hoursWorked: null })
  })

  it('pays none of it once the days are deleted', async () => {
    const db = createPayrollFakeDb(seed())
    await calculate(db)
    await deleteTimsDays(db)

    const result = await calculate(db)
    expect(payslip(db)).toMatchObject({ gross: 0, hoursWorked: null })
    expect(timWarnings(result).map(({ sv }) => sv)).toEqual([expect.stringContaining('Tim Testsson (14 tim)')])
  })

  it('pays none of it once the days are carried to another run', async () => {
    const db = createPayrollFakeDb(seed())
    await calculate(db)
    db.edit('salary_worked_days', 'wd-emp-tim-2026-12-07', { carried_to_run_id: 'run-h-2027-01' })
    db.edit('salary_worked_days', 'wd-emp-tim-2026-12-08', { carried_to_run_id: 'run-h-2027-01' })

    await calculate(db)
    expect(payslip(db)).toMatchObject({ gross: 0, hoursWorked: null })
  })

  it('pays days moved to their real dates in a paid month once, as late days, and names nothing unpaid', async () => {
    const db = createPayrollFakeDb(seed())
    await calculate(db)

    // The hours were worked on 5 and 6 October, a month already paid: the
    // days move to their dates and are carried to December (late-days.ts).
    db.edit('salary_worked_days', 'wd-emp-tim-2026-12-07', { work_date: '2026-10-05', carried_to_run_id: DEC })
    db.edit('salary_worked_days', 'wd-emp-tim-2026-12-08', { work_date: '2026-10-06', carried_to_run_id: DEC })

    const result = await calculate(db)
    expect(payslip(db)).toEqual({
      id: `sre-${DEC}-${TIM}`,
      gross: 2625,
      hoursWorked: null,
      timlon: [{ description: 'Timlön, från tidigare period: 2026-10-05 till 2026-10-06', quantity: 14, amount: 2625 }],
    })
    expect(timWarnings(result).filter(({ sv }) => sv.includes('betalas inte'))).toEqual([])
  })

  it('still pays a late day carried to the run once the days of the sum are deleted', async () => {
    const db = createPayrollFakeDb(seed({ days: [...DECEMBER_DAYS, ['2026-10-05', 4, null, null]] }))
    db.edit('salary_worked_days', 'wd-emp-tim-2026-10-05', { carried_to_run_id: DEC })
    await calculate(db)
    // 14 own hours and 4 late ones; hours_worked keeps the period's own.
    expect(payslip(db)).toMatchObject({
      gross: 3375,
      hoursWorked: 14,
      timlon: [{ description: 'Timlön, varav från tidigare period: 2026-10-05', quantity: 18, amount: 3375 }],
    })

    // December's own days are deleted; the late day stays and is paid.
    const { error } = await db.supabase.from('salary_worked_days').delete().in('id', ['wd-emp-tim-2026-12-07', 'wd-emp-tim-2026-12-08'])
    expect(error).toBeNull()
    await calculate(db)
    expect(payslip(db)).toMatchObject({
      gross: 750,
      hoursWorked: null,
      timlon: [{ description: 'Timlön, från tidigare period: 2026-10-05', quantity: 4, amount: 750 }],
    })
  })

  it('pays a total entered once the sum is cleared, also the same hours', async () => {
    const db = createPayrollFakeDb(seed())
    await calculate(db)
    await deleteTimsDays(db)
    await calculate(db)

    // The company keeps the hours in its own sheet from now on.
    const set = await setRunEmployeeSalary(db.supabase, { companyId: H, salaryRunId: DEC, employeeId: TIM, hoursWorked: 14 })
    expect(set.ok).toBe(true)

    const result = await calculate(db)
    expect(payslip(db)).toMatchObject({
      gross: 2625,
      hoursWorked: 14,
      timlon: [{ description: 'Timlön', quantity: 14, amount: 2625 }],
    })
    expect(timWarnings(result)).toEqual([])
  })

  it('pays a total entered before the next calculation, also the same hours', async () => {
    const db = createPayrollFakeDb(seed())
    await calculate(db)
    await deleteTimsDays(db)

    // The same 14 h, now as the total from the company's own sheet.
    const set = await setRunEmployeeSalary(db.supabase, { companyId: H, salaryRunId: DEC, employeeId: TIM, hoursWorked: 14 })
    expect(set.ok).toBe(true)

    const result = await calculate(db)
    expect(payslip(db)).toMatchObject({ gross: 2625, hoursWorked: 14 })
    expect(timWarnings(result)).toEqual([])
  })

  it('knows the sum a calculation stored even when that calculation failed before it wrote the run', async () => {
    let failRunWrite = false
    const db = createPayrollFakeDb(seed(), {
      failOn: ({ table, op }) => failRunWrite && table === 'salary_runs' && op === 'update',
    })
    await calculate(db)
    const { error } = await db.supabase.from('salary_worked_days').insert(worked(H, TIM, [['2026-12-09', 2, null, null]]))
    expect(error).toBeNull()

    // The payslip is saved with 16 h; the run, and its record of the sums, is not.
    failRunWrite = true
    const refused = await runSalaryCalculation({
      supabase: db.supabase,
      companyId: H,
      salaryRunId: DEC,
      log: createLogger('test/run-calculation-calendar-hours-gone'),
      requestId: 'req_calendar_hours_gone',
    })
    expect(refused.ok).toBe(false)
    failRunWrite = false
    expect(payslip(db).hoursWorked).toBe(16)
    expect(recorded(db)).toEqual({ [`sre-${DEC}-${TIM}`]: 14 })

    await deleteTimsDays(db)
    await calculate(db)
    expect(payslip(db)).toMatchObject({ gross: 0, hoursWorked: null })
  })

  it('calculates as before while hours_worked_from_calendar does not exist yet, the run record deciding', async () => {
    const db = createPayrollFakeDb(seed(), BEFORE_THE_MIGRATION)
    await calculate(db)
    expect(payslip(db)).toMatchObject({ gross: 2625, hoursWorked: 14 })
    expect(db.rows('salary_run_employees')[0]).not.toHaveProperty('hours_worked_from_calendar')
    expect(recorded(db)).toEqual({ [`sre-${DEC}-${TIM}`]: 14 })

    await deleteTimsDays(db)
    await calculate(db)
    expect(payslip(db)).toMatchObject({ gross: 0, hoursWorked: null })

    // An hours write gets in as before too.
    const set = await setRunEmployeeSalary(db.supabase, { companyId: H, salaryRunId: DEC, employeeId: TIM, hoursWorked: 10 })
    expect(set.ok).toBe(true)
    await calculate(db)
    expect(payslip(db)).toMatchObject({ gross: 1875, hoursWorked: 10 })
  })

  it('pays a total entered while hours_worked_from_calendar does not exist yet, also the same hours', async () => {
    const db = createPayrollFakeDb(seed(), BEFORE_THE_MIGRATION)
    // Postgres stamps it on every write of the run (salary_runs_updated_at).
    db.edit('salary_runs', DEC, { updated_at: '2026-12-01T00:00:00.000Z' })
    await calculate(db)
    await deleteTimsDays(db)

    const set = await setRunEmployeeSalary(db.supabase, { companyId: H, salaryRunId: DEC, employeeId: TIM, hoursWorked: 14 })
    expect(set.ok).toBe(true)
    // The record no longer calls the row's hours the calendar's.
    expect(recorded(db)).toEqual({})

    const result = await calculate(db)
    expect(payslip(db)).toMatchObject({ gross: 2625, hoursWorked: 14 })
    expect(timWarnings(result)).toEqual([])
  })

  it('keeps paying hours_worked on a run whose last calculation recorded no sums', async () => {
    // Calculated before the record existed: nothing says the 14 h are the
    // calendar's, so they are paid as before.
    const db = createPayrollFakeDb(seed({ days: [] }))
    db.edit('salary_runs', DEC, { calculation_params: { configYear: 2026 } })
    db.edit('salary_run_employees', `sre-${DEC}-${TIM}`, { hours_worked: 14, tax_table_year: 2026 })

    const result = await calculate(db)
    expect(payslip(db)).toMatchObject({ gross: 2625, hoursWorked: 14 })
    expect(timWarnings(result)).toEqual([])
  })

  describe('a correction of a booked run', () => {
    async function bookAndCorrect(db: Db): Promise<string> {
      db.edit('salary_runs', DEC, { status: 'booked' })
      const corrected = await correctSalaryRun(db.supabase, { companyId: H, userId: 'user-h', runId: DEC })
      if (!corrected.ok || corrected.dryRun) throw new Error(`correction refused: ${JSON.stringify(corrected)}`)
      // The column default (draft) that the fake does not apply.
      db.edit('salary_runs', corrected.correctionRun.id, { status: 'draft' })
      return corrected.correctionRun.id
    }

    it('pays none of the sum it copied once the days are deleted', async () => {
      const db = createPayrollFakeDb(seed())
      await calculate(db)
      const correctionId = await bookAndCorrect(db)
      // The copy carries the booked run's hours_worked (correct-run.ts).
      expect(payslip(db, correctionId).hoursWorked).toBe(14)

      // The days were registered on the wrong employee.
      await deleteTimsDays(db)
      const result = await calculate(db, correctionId)
      expect(payslip(db, correctionId)).toMatchObject({ gross: 0, hoursWorked: null })
      expect(timWarnings(result).map(({ sv }) => sv)).toEqual([expect.stringContaining('Tim Testsson (14 tim)')])
    })

    it('pays a total entered for an employee added to it again, also the same hours', async () => {
      const db = createPayrollFakeDb(seed())
      await calculate(db)
      const correctionId = await bookAndCorrect(db)
      await deleteTimsDays(db)

      // Taken off the correction and added back with the hours as a total.
      const removed = await removeEmployeeFromRun(db.supabase, { companyId: H, salaryRunId: correctionId, employeeId: TIM })
      expect(removed.ok).toBe(true)
      const added = await addEmployeeToRun(db.supabase, { companyId: H, salaryRunId: correctionId, employeeId: TIM, hoursWorked: 14 })
      expect(added.ok).toBe(true)

      const result = await calculate(db, correctionId)
      expect(payslip(db, correctionId)).toMatchObject({ gross: 2625, hoursWorked: 14 })
      expect(timWarnings(result).filter(({ sv }) => sv.includes('betalas inte'))).toEqual([])
    })

    it('pays that total also after a first calculation that failed before it wrote the run', async () => {
      let failRunWrite = false
      const db = createPayrollFakeDb(seed(), {
        failOn: ({ table, op }) => failRunWrite && table === 'salary_runs' && op === 'update',
      })
      await calculate(db)
      const correctionId = await bookAndCorrect(db)
      await deleteTimsDays(db)
      expect((await removeEmployeeFromRun(db.supabase, { companyId: H, salaryRunId: correctionId, employeeId: TIM })).ok).toBe(true)
      expect((await addEmployeeToRun(db.supabase, { companyId: H, salaryRunId: correctionId, employeeId: TIM, hoursWorked: 14 })).ok).toBe(true)

      // The payslip is saved, tax table year and all; the run is not.
      failRunWrite = true
      const refused = await runSalaryCalculation({
        supabase: db.supabase,
        companyId: H,
        salaryRunId: correctionId,
        log: createLogger('test/run-calculation-calendar-hours-gone'),
        requestId: 'req_calendar_hours_gone',
      })
      expect(refused.ok).toBe(false)
      failRunWrite = false
      expect(payslip(db, correctionId)).toMatchObject({ hoursWorked: 14, gross: 2625 })

      await calculate(db, correctionId)
      expect(payslip(db, correctionId)).toMatchObject({ gross: 2625, hoursWorked: 14 })
    })

    it('still pays a total entered on the booked run', async () => {
      const db = createPayrollFakeDb(seed({ days: [] }))
      const set = await setRunEmployeeSalary(db.supabase, { companyId: H, salaryRunId: DEC, employeeId: TIM, hoursWorked: 14 })
      expect(set.ok).toBe(true)
      await calculate(db)
      const correctionId = await bookAndCorrect(db)

      const result = await calculate(db, correctionId)
      expect(payslip(db, correctionId)).toMatchObject({ gross: 2625, hoursWorked: 14 })
      expect(timWarnings(result)).toEqual([])
    })
  })
})
