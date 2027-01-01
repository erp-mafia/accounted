/**
 * runSalaryCalculation orchestration around the engine: the run totals use
 * the effective figures (review-step overrides applied, an F-skatt row
 * ignoring an avgifter override), a row whose salary_type snapshot is
 * stale is brought in line with the employee before it is priced, and a row
 * whose personnummer could not be read is left uncalculated.
 *
 * The engine itself is mocked (its maths has its own tests): this file pins
 * what run-calculation does with the engine's answer.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createTableMockSupabase, type TableMockResolver } from '@/tests/helpers'
import { createLogger } from '@/lib/logger'

vi.mock('../payroll-config', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../payroll-config')>()
  return { ...actual, loadPayrollConfig: vi.fn().mockResolvedValue({ year: 2026 }) }
})
vi.mock('../tax-tables', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../tax-tables')>()
  return { ...actual, fetchAllTaxTableRatesForRun: vi.fn().mockResolvedValue({ rates: [], source: 'api' }) }
})
vi.mock('../derive-absence-line-items', () => ({
  loadRunAbsence: vi.fn().mockResolvedValue(new Map()),
  loadUnreadAbsence: vi.fn().mockResolvedValue({ byEmployee: new Map(), monthBeforeFree: false }),
  loadVacationWeekRows: vi.fn().mockResolvedValue(new Map()),
  deriveEmployeeAbsence: vi.fn().mockReturnValue({
    lineItems: [],
    aggregated: { sickDays: 0, vabDays: 0, parentalDays: 0 },
    flagLakarintyg: false,
    flagFkReporting: false,
  }),
}))
vi.mock('../ytd', () => ({
  loadOpeningBalances: vi.fn().mockResolvedValue([]),
  computePriorYtd: vi.fn().mockResolvedValue(new Map()),
}))
vi.mock('../calculation-engine', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../calculation-engine')>()
  return { ...actual, calculateSalary: vi.fn() }
})

import { calculateSalary } from '../calculation-engine'
import { runSalaryCalculation } from '../run-calculation'
import { runCalculationState } from '../calculation-state'
import { validateRunForApproval, type ApprovalRosterRow } from '../approve-run'

const RUN_ID = '11111111-1111-4111-8111-111111111111'
const COMPANY_ID = '22222222-2222-4222-8222-222222222222'
/** The roster row's updated_at as the calculation reads it. */
const READ_AT = '2026-09-20T08:00:00.123456+00:00'
/** The save token begin_salary_run_save answers. */
const SAVE_TOKEN = '11111111-2222-4333-8444-555555555555'

const RUN = {
  id: RUN_ID,
  company_id: COMPANY_ID,
  status: 'draft',
  period_year: 2026,
  period_month: 9,
  payment_date: '2026-09-25',
  deviation_period_start: null,
  deviation_period_end: null,
}

const EMPLOYEE = {
  id: 'emp-1',
  first_name: 'Test',
  last_name: 'Testsson',
  personnummer: 'enc',
  salary_type: 'monthly',
  employment_type: 'employee',
  employment_degree: 100,
  employment_start: '2020-01-01',
  employment_end: null,
  monthly_salary: 30000,
  hourly_rate: null,
  hours_per_week: 40,
  workdays_per_week: 5,
  f_skatt_status: 'a_skatt',
  is_sidoinkomst: false,
  tax_table_number: 33,
  tax_column: 1,
  vacation_rule: 'procentregeln',
  vacation_days_per_year: 25,
}

function rosterRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'sre-1',
    salary_run_id: RUN_ID,
    employee_id: 'emp-1',
    company_id: COMPANY_ID,
    salary_type: 'monthly',
    monthly_salary: 30000,
    hours_worked: null,
    tax_withheld_override: null,
    avgifter_amount_override: null,
    updated_at: READ_AT,
    line_items: [],
    employee: EMPLOYEE,
    ...overrides,
  }
}

function engineResult(overrides: Record<string, unknown> = {}) {
  return {
    grossSalary: 30000,
    grossDeductions: 0,
    benefitValues: 0,
    taxableIncome: 30000,
    taxWithheld: 7000,
    netDeductions: 0,
    netSalary: 23000,
    avgifterRate: 0.3142,
    avgifterAmount: 9426,
    avgifterBasis: 30000,
    avgifterCategory: 'standard',
    vacationAccrual: 3600,
    vacationAccrualAvgifter: 1131.12,
    vacationCompensation: 0,
    netRounding: 0,
    totalEmployerCost: 44157.12,
    vaxaStodRefund: null,
    steps: [],
    ...overrides,
  }
}

/** The id a chain's .eq('id', ...) names. */
const idOf = (calls: { method: string; args: unknown[] }[]) =>
  calls.find((c) => c.method === 'eq' && c.args[0] === 'id')?.args[1] ?? null

/**
 * The roster as read, and each roster write answered with its row: the row
 * is still as the calculation read it. `changed` answers it with nothing, as
 * a row cleared or edited since the read would.
 */
function rosterTable(roster: unknown[], changed = false) {
  return (calls: { method: string; args: unknown[] }[]) =>
    calls.some((c) => c.method === 'update')
      ? { data: changed ? null : { id: idOf(calls) } }
      : { data: roster }
}

/**
 * salary_runs: the open runs as a list to a refused calculation's clear
 * (invalidateRunCalculation reads them by status), every other await by
 * `answer`.
 */
function runTable(answer: TableMockResolver = () => ({ data: RUN })): TableMockResolver {
  return (calls) =>
    calls.some((c) => c.method === 'in' && c.args[0] === 'status') ? { data: [RUN] } : answer(calls)
}

/**
 * begin_salary_run_save: the run held by SAVE_TOKEN. `refused` answers null,
 * as for a roster that changed since the read.
 */
function beginSave(refused = false): TableMockResolver {
  return () => ({ data: refused ? null : SAVE_TOKEN })
}

function client(
  roster: unknown[],
  lineItemsRead: unknown = [],
  options: { changed?: boolean; changedBeforeTheSave?: boolean } = {},
) {
  return createTableMockSupabase({
    'rpc:begin_salary_run_save': beginSave(options.changedBeforeTheSave),
    salary_runs: runTable(),
    company_settings: { data: null },
    salary_run_employees: rosterTable(roster, options.changed),
    shift_premium_rules: { data: [] },
    employee_benefits: { data: [] },
    employee_recurring_lines: { data: [] },
    salary_worked_days: { data: [] },
    // The first salary_line_items await is the stale-snapshot base-line
    // read when there is one; every later await is a write.
    salary_line_items: [{ data: lineItemsRead }, { data: null }],
  })
}

function calculate(mock: ReturnType<typeof createTableMockSupabase>) {
  return runSalaryCalculation({
    supabase: mock.supabase as unknown as SupabaseClient,
    companyId: COMPANY_ID,
    salaryRunId: RUN_ID,
    log: createLogger('test/run-calculation-effective'),
    requestId: 'req_test',
  })
}

function runTotalsWrite(mock: ReturnType<typeof createTableMockSupabase>) {
  return mock.findCall('salary_runs', 'update')?.[0] as Record<string, unknown>
}

/** The calculated roster row: the last update of the roster table. */
function rosterWrite(mock: ReturnType<typeof createTableMockSupabase>) {
  return mock.findCalls('salary_run_employees', 'update').at(-1)?.[0] as Record<string, unknown>
}

describe('runSalaryCalculation: run totals use the effective figures', () => {
  beforeEach(() => {
    vi.mocked(calculateSalary).mockReset()
  })

  it('applies a tax and an avgifter override to total_tax, total_net, total_avgifter and total_employer_cost', async () => {
    vi.mocked(calculateSalary).mockReturnValue(engineResult() as never)
    const mock = client([rosterRow({ tax_withheld_override: 9000, avgifter_amount_override: 8000 })])

    const result = await calculate(mock)

    expect(result.ok).toBe(true)
    expect(runTotalsWrite(mock)).toMatchObject({
      total_gross: 30000,
      total_tax: 9000,
      total_net: 21000,
      total_avgifter: 8000,
      total_vacation_accrual: 3600,
      total_employer_cost: 42731.12, // 30 000 + 8 000 + 3 600 + 1 131,12
    })
    // The row keeps the engine's raw figures (the calculation trace).
    expect(rosterWrite(mock)).toMatchObject({ tax_withheld: 7000, net_salary: 23000, avgifter_amount: 9426 })
  })

  it('keeps no avgifter on the semesteravsättning of pay adjusted to no avgiftsunderlag', async () => {
    vi.mocked(calculateSalary).mockReturnValue(engineResult() as never)
    const mock = client([rosterRow({ avgifter_amount_override: 0, avgifter_basis_override: 0 })])

    expect((await calculate(mock)).ok).toBe(true)
    expect(rosterWrite(mock)).toMatchObject({ vacation_accrual: 3600, vacation_accrual_avgifter: 0 })
    expect(runTotalsWrite(mock)).toMatchObject({ total_avgifter: 0, total_employer_cost: 33600 })
  })

  it('ignores an avgifter override on an F-skatt row, as the AGI and the booking do', async () => {
    vi.mocked(calculateSalary).mockReturnValue(
      engineResult({
        grossSalary: 15000,
        taxableIncome: 15000,
        taxWithheld: 0,
        netSalary: 15000,
        avgifterRate: 0,
        avgifterAmount: 0,
        avgifterBasis: 0,
        avgifterCategory: 'exempt',
        vacationAccrual: 0,
        vacationAccrualAvgifter: 0,
        totalEmployerCost: 15000,
      }) as never,
    )
    const mock = client([
      rosterRow({
        avgifter_amount_override: 5000,
        employee: { ...EMPLOYEE, f_skatt_status: 'f_skatt', tax_table_number: null },
      }),
    ])

    const result = await calculate(mock)

    expect(result.ok).toBe(true)
    expect(runTotalsWrite(mock)).toMatchObject({
      total_gross: 15000,
      total_avgifter: 0,
      total_employer_cost: 15000,
    })
  })
})

describe('runSalaryCalculation: förhöjt skatteavdrag (SFL 11 kap. 22 §)', () => {
  beforeEach(() => {
    vi.mocked(calculateSalary).mockReset()
  })

  it("passes the employee's request to the engine and freezes the extra on the row", async () => {
    vi.mocked(calculateSalary).mockReturnValue(
      engineResult({ taxWithheld: 11772, extraTaxWithheld: 6555, netSalary: 18228 }) as never,
    )
    const mock = client([rosterRow({ employee: { ...EMPLOYEE, extra_tax_amount: null, extra_tax_percentage: 45 } })])

    const result = await calculate(mock)

    expect(result.ok).toBe(true)
    expect(vi.mocked(calculateSalary).mock.calls[0][0]).toMatchObject({
      extraTaxAmount: null,
      extraTaxPercentage: 45,
    })
    expect(rosterWrite(mock)).toMatchObject({ tax_withheld: 11772, extra_tax_withheld: 6555 })
    expect(runTotalsWrite(mock)).toMatchObject({ total_tax: 11772, total_net: 18228 })
  })

  it('reads an employee row without the columns as no request', async () => {
    vi.mocked(calculateSalary).mockReturnValue(engineResult({ extraTaxWithheld: 0 }) as never)
    const mock = client([rosterRow()])

    await calculate(mock)

    expect(vi.mocked(calculateSalary).mock.calls[0][0]).toMatchObject({
      extraTaxAmount: null,
      extraTaxPercentage: null,
    })
    expect(rosterWrite(mock)).toMatchObject({ extra_tax_withheld: 0 })
  })
})

describe('runSalaryCalculation: FoU-avdrag', () => {
  beforeEach(() => {
    vi.mocked(calculateSalary).mockReset()
    vi.mocked(calculateSalary).mockReturnValue(engineResult() as never)
  })

  async function snapshot(people: Array<{ rd_deduction?: boolean; rd_month?: string | null; rd_month_period?: string }>) {
    const mock = client(
      people.map(({ rd_deduction, rd_month, rd_month_period = RUN.payment_date.slice(0, 7) }, i) =>
        rosterRow({
          id: `sre-${i + 1}`,
          employee_id: `emp-${i + 1}`,
          ...(rd_month === undefined ? {} : { rd_month, rd_month_period: rd_month && rd_month_period }),
          employee: { ...EMPLOYEE, id: `emp-${i + 1}`, ...(rd_deduction === undefined ? {} : { rd_deduction }) },
        }),
      ),
    )
    const result = await calculate(mock)
    if (!result.ok) throw new Error('calculation failed')
    return {
      params: runTotalsWrite(mock).calculation_params as Record<string, unknown>,
      about: result.warnings.filter((w) => w.includes('FoU-avdrag')),
      english: (result.warningsEn ?? []).filter((w) => w.includes('R&D deduction')),
    }
  }

  it('freezes those whose month was confirmed, whatever the tick says', async () => {
    const { params, about } = await snapshot([
      { rd_deduction: true, rd_month: 'hours_met' },
      { rd_deduction: true, rd_month: 'not_met' },
      { rd_deduction: false, rd_month: 'hours_met' },
    ])
    expect(params.salary_rd_deduction).toEqual({ employee_ids: ['emp-1', 'emp-3'], percent: 20, max_per_month: 3_000_000 })
    expect(about).toEqual([])
  })

  it('makes no avdrag on the tick alone, and says nobody has answered', async () => {
    const { params, about, english } = await snapshot([{ rd_deduction: true, rd_month: null }])
    expect(params).not.toHaveProperty('salary_rd_deduction')
    expect(about).toHaveLength(1)
    expect(about[0]).toContain('ingen har svarat')
    expect(english).toHaveLength(1)
  })

  it('makes no avdrag on an answer about another month: the run was moved after it was given', async () => {
    const { params, about } = await snapshot([{ rd_deduction: true, rd_month: 'hours_met', rd_month_period: '2026-08' }])
    expect(params).not.toHaveProperty('salary_rd_deduction')
    expect(about).toHaveLength(1)
    expect(about[0]).toContain('ingen har svarat')
  })

  it('tells the engine whose month gives the avdrag, for the växa-stöd notice', async () => {
    await snapshot([
      { rd_deduction: true, rd_month: 'hours_met' },
      { rd_deduction: true, rd_month: 'not_met' },
    ])
    expect(vi.mocked(calculateSalary).mock.calls.map(([input]) => input.rdDeduction)).toEqual([true, undefined])
  })

  it('leaves a run without FoU as it was', async () => {
    const { params, about } = await snapshot([{}, { rd_deduction: false, rd_month: null }])
    expect(params).not.toHaveProperty('salary_rd_deduction')
    expect(about).toEqual([])
  })
})

describe('runSalaryCalculation: regionalt stöd per employee', () => {
  beforeEach(() => {
    vi.mocked(calculateSalary).mockReset()
    vi.mocked(calculateSalary).mockReturnValue(engineResult() as never)
  })

  const roster = (ticks: Array<boolean | undefined>) =>
    ticks.map((regional_support, i) =>
      rosterRow({
        id: `sre-${i + 1}`,
        employee_id: `emp-${i + 1}`,
        employee: { ...EMPLOYEE, id: `emp-${i + 1}`, ...(regional_support === undefined ? {} : { regional_support }) },
      }),
    )
  async function snapshot(enabled: boolean, ticks: Array<boolean | undefined>) {
    const mock = client(roster(ticks))
    mock.setTable('company_settings', { data: { salary_regional_support: enabled } })
    const result = await calculate(mock)
    if (!result.ok) throw new Error('calculation failed')
    return {
      params: runTotalsWrite(mock).calculation_params as Record<string, unknown>,
      warnings: result.warnings,
      english: result.warningsEn ?? [],
    }
  }
  const aboutSupport = (warnings: string[]) => warnings.filter((w) => w.startsWith('Regionalt stöd'))

  it('freezes who works in the stödområde beside the company setting', async () => {
    const { params, warnings } = await snapshot(true, [true, false])
    expect(params).toMatchObject({ salary_regional_support: true, salary_regional_support_employee_ids: ['emp-1'] })
    expect(aboutSupport(warnings)).toEqual([])
  })

  it('warns when the company has it on and nobody in the run is ticked', async () => {
    const { params, warnings, english } = await snapshot(true, [false, false])
    expect(params).toMatchObject({ salary_regional_support: true, salary_regional_support_employee_ids: [] })
    expect(aboutSupport(warnings)).toHaveLength(1)
    expect(english.filter((w) => w.startsWith('Regional support is on'))).toHaveLength(1)
  })

  it('leaves the snapshot and the warnings as they were when the company has it off', async () => {
    const { params, warnings } = await snapshot(false, [true, false])
    expect(params).not.toHaveProperty('salary_regional_support')
    expect(params).not.toHaveProperty('salary_regional_support_employee_ids')
    expect(aboutSupport(warnings)).toEqual([])
  })

  describe('in a correction', () => {
    async function correction(ticks: boolean[], correctedParams: Record<string, unknown>, enabled = true) {
      const mock = client(roster(ticks))
      mock.setTable('company_settings', { data: { salary_regional_support: enabled } })
      const corrected = { calculation_params: correctedParams, rows: ticks.map((_, i) => ({ employee_id: `emp-${i + 1}`, avgifter_basis: 30000, avgifter_category: 'standard' })) }
      const run = { ...RUN, is_correction: true, corrects_run_id: 'run-0' }
      // The run, the chain of corrected runs (late-days.ts), then the rest.
      mock.setTable(
        'salary_runs',
        runTable((calls) =>
          calls.some((c) => c.method === 'eq' && c.args[1] === 'run-0')
            ? { data: { id: 'run-0', corrects_run_id: null, ...corrected } }
            : { data: run },
        ),
      )
      const result = await calculate(mock)
      if (!result.ok) throw new Error(`calculation failed: ${JSON.stringify(result)}`)
      return result.warnings.filter((w) => w.startsWith('Avdraget för regionalt stöd'))
    }
    const on = (ids: string[]) => ({ salary_regional_support: true, salary_regional_support_employee_ids: ids })

    it('names an employee who counted in the corrected run and is no longer ticked', async () => {
      const warnings = await correction([false, true], on(['emp-1', 'emp-2']))
      expect(warnings).toHaveLength(1)
      expect(warnings[0]).toContain('Test Testsson. ')
    })

    it('says nothing when the same employees count', async () => {
      expect(await correction([false, true], on(['emp-2']))).toEqual([])
    })
  })

  it('counts everybody while the employees have no such column yet', async () => {
    const { params } = await snapshot(true, [undefined, undefined])
    expect(params.salary_regional_support_employee_ids).toEqual(['emp-1', 'emp-2'])
  })
})

describe('runSalaryCalculation: a stale salary_type snapshot (agent feedback seq 869949)', () => {
  beforeEach(() => {
    vi.mocked(calculateSalary).mockReset()
    vi.mocked(calculateSalary).mockReturnValue(engineResult() as never)
  })

  it('swaps the base line and the snapshot for an employee now paid monthly, then prices the new line', async () => {
    const mock = client(
      [rosterRow({ salary_type: 'hourly', line_items: [{ id: 'li-old', item_type: 'hourly_salary', amount: 0 }] })],
      [{ id: 'li-old', item_type: 'hourly_salary' }],
    )

    const result = await calculate(mock)

    expect(result.ok).toBe(true)
    const order = mock.calls
      .filter(
        (c) =>
          (c.table === 'salary_line_items' && ['insert', 'delete', 'update'].includes(c.method)) ||
          (c.table === 'salary_run_employees' && c.method === 'update'),
      )
      .map((c) => `${c.table}.${c.method}`)
    // The stale Timlön goes first, then the new Grundlön, then the monthly
    // branch prices the new line; the snapshot comes last, with the
    // calculated row, in the one write that holds to the row as read.
    expect(order.slice(0, 3)).toEqual([
      'salary_line_items.delete',
      'salary_line_items.insert',
      'salary_line_items.update',
    ])
    expect(order.filter((write) => write === 'salary_run_employees.update')).toHaveLength(1)
    expect(order.at(-1)).toBe('salary_run_employees.update')
    expect(mock.findCall('salary_line_items', 'insert')?.[0]).toMatchObject({
      item_type: 'monthly_salary',
      description: 'Grundlön',
    })
    expect(mock.findCalls('salary_line_items', 'in')[1]).toEqual(['item_type', ['hourly_salary']])
    expect(rosterWrite(mock)).toMatchObject({ salary_type: 'monthly', monthly_salary: 30000 })
    expect(mock.findCall('salary_line_items', 'update')?.[0]).toEqual({ amount: 30000 })
    // The engine priced the live pay type, and the row write keeps the
    // snapshot in line with it.
    expect(vi.mocked(calculateSalary).mock.calls[0][0]).toMatchObject({ salaryType: 'monthly', monthlySalary: 30000 })
    expect(rosterWrite(mock).salary_type).toBe('monthly')
  })

  it("prices an employee now paid monthly at the employee's monthly salary, not the hourly row's 0 kr (crm#1337)", async () => {
    // Joined the run as hourly: the row never had a monthly salary of its own.
    const mock = client(
      [rosterRow({ salary_type: 'hourly', monthly_salary: 0, line_items: [{ id: 'li-old', item_type: 'hourly_salary', amount: 0 }] })],
      [{ id: 'li-old', item_type: 'hourly_salary' }],
    )

    const result = await calculate(mock)

    expect(result.ok).toBe(true)
    expect(vi.mocked(calculateSalary).mock.calls[0][0]).toMatchObject({ salaryType: 'monthly', monthlySalary: 30000 })
    expect(rosterWrite(mock)).toMatchObject({ salary_type: 'monthly', monthly_salary: 30000 })
    expect(mock.findCall('salary_line_items', 'update')?.[0]).toEqual({ amount: 30000 })
  })

  it('clears the monthly salary of an employee now paid hourly (crm#1337)', async () => {
    const hourly = { ...EMPLOYEE, salary_type: 'hourly', hourly_rate: 185 }
    const mock = client(
      [rosterRow({ employee: hourly, hours_worked: 10, line_items: [{ id: 'li-old', item_type: 'monthly_salary', amount: 30000 }] })],
      [{ id: 'li-old', item_type: 'monthly_salary' }],
    )

    const result = await calculate(mock)

    expect(result.ok).toBe(true)
    expect(rosterWrite(mock)).toMatchObject({ salary_type: 'hourly', monthly_salary: 0 })
    expect(vi.mocked(calculateSalary).mock.calls[0][0]).toMatchObject({ salaryType: 'hourly', monthlySalary: 0 })
  })

  it('keeps a monthly salary set in the run when the pay type is unchanged', async () => {
    // 25 000 typed in the run; the employee's own salary is 30 000.
    const mock = client([rosterRow({ monthly_salary: 25000 })])

    const result = await calculate(mock)

    expect(result.ok).toBe(true)
    expect(vi.mocked(calculateSalary).mock.calls[0][0]).toMatchObject({ salaryType: 'monthly', monthlySalary: 25000 })
    // The run's own salary is an input: the row write leaves it as stored.
    expect(rosterWrite(mock)).not.toHaveProperty('monthly_salary')
  })

  it('leaves the base line alone when the snapshot matches the employee', async () => {
    const mock = client([rosterRow()])

    const result = await calculate(mock)

    expect(result.ok).toBe(true)
    expect(mock.findCalls('salary_line_items', 'insert')).toHaveLength(0)
    expect(mock.findCalls('salary_run_employees', 'update')).toHaveLength(1) // the row write only
  })
})

describe('runSalaryCalculation: a personnummer that cannot be read', () => {
  const STEPS = [{ label: 'Avgiftskategori', formula: 'Standard 31,42 %', input: { age: 36 }, output: null }]

  beforeEach(() => {
    vi.mocked(calculateSalary).mockReset()
  })

  it('leaves the row without a calculation and warns, so approval and booking refuse the run', async () => {
    vi.mocked(calculateSalary).mockReturnValue(engineResult({ personnummerUnreadable: true, steps: STEPS }) as never)
    const mock = client([rosterRow({ calculation_breakdown: { steps: STEPS } })])

    const result = await calculate(mock)

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.warnings[0]).toContain('Personnumret kunde inte läsas för Test Testsson')
    expect(result.warnings[0]).toContain('Beräkna om lönekörningen')
    // An earlier calculation's proof is cleared too, not left standing.
    const row = rosterWrite(mock)
    expect(row.calculation_breakdown).toBeNull()

    // The rule review, approval, booking and the AGI share reads it as uncalculated.
    const stored = { employee_id: 'emp-1', ...row, employee: EMPLOYEE } as unknown as ApprovalRosterRow
    const run = { status: 'draft', calculation_params: {} }
    expect(runCalculationState(run, [stored])).toBe('stale')
    const verdict = validateRunForApproval([stored], run)
    expect(verdict.uncalculated).toEqual(['Test Testsson'])
    expect(verdict.blocking).toHaveLength(1)
  })

  it('records the calculation and adds no such warning when the personnummer is read', async () => {
    vi.mocked(calculateSalary).mockReturnValue(engineResult({ personnummerUnreadable: false, steps: STEPS }) as never)
    const mock = client([rosterRow()])

    const result = await calculate(mock)

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.warnings.some((warning) => warning.includes('Personnumret'))).toBe(false)
    expect(rosterWrite(mock).calculation_breakdown).toEqual({ steps: STEPS })
  })
})

describe('runSalaryCalculation: the save holds to the roster row as it was read', () => {
  beforeEach(() => {
    vi.mocked(calculateSalary).mockReset()
    vi.mocked(calculateSalary).mockReturnValue(engineResult() as never)
  })

  it('begins the save with the row as read, writes it only while its updated_at is the one read, and ends the save last', async () => {
    const mock = client([rosterRow()])

    const result = await calculate(mock)

    expect(result.ok).toBe(true)
    expect(mock.supabase.rpc).toHaveBeenCalledWith('begin_salary_run_save', {
      p_company_id: COMPANY_ID,
      p_salary_run_id: RUN_ID,
      p_roster: [{ id: 'sre-1', updated_at: READ_AT }],
    })
    expect(mock.findCalls('salary_run_employees', 'eq')).toContainEqual(['updated_at', READ_AT])
    // Every write names the save; the run totals, last, hold to it and end it.
    expect(mock.findCalls('salary_run_employees', 'setHeader')).toContainEqual(['x-accounted-salary-save', SAVE_TOKEN])
    expect(mock.findCalls('salary_runs', 'eq')).toContainEqual(['save_token', SAVE_TOKEN])
    expect(runTotalsWrite(mock)).toMatchObject({ save_token: null })
    const writes = mock.calls.filter((c) => ['update', 'insert', 'delete'].includes(c.method)).map((c) => c.table)
    expect(writes.at(-1)).toBe('salary_runs')
  })

  it('is refused before it writes anything when the roster changed between the read and the save', async () => {
    const mock = client([rosterRow()], [], { changedBeforeTheSave: true })

    const result = await calculate(mock)

    expect(result).toEqual({ ok: false, code: 'SALARY_RUN_CALCULATE_INPUT_CHANGED' })
    expect(runTotalsWrite(mock)).toBeUndefined()
    expect(mock.findCalls('salary_run_employees', 'update')).toEqual([])
    expect(mock.findCalls('salary_line_items', 'insert')).toEqual([])
  })

  it('is refused when the row changed after the read, clears the run and leaves its totals alone', async () => {
    const mock = client([rosterRow()], [], { changed: true })

    const result = await calculate(mock)

    expect(result).toEqual({ ok: false, code: 'SALARY_RUN_CALCULATE_INPUT_CHANGED' })
    expect(runTotalsWrite(mock)).toBeUndefined()
    // The whole run reads stale: no row is left with a breakdown over old totals.
    expect(mock.payloads('salary_run_employees', 'update').at(-1)).toEqual({ calculation_breakdown: null })
  })
})
