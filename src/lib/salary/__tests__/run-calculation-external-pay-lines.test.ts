/**
 * A run whose pay lines are given (lib/salary/external-pay-lines.ts) through
 * the real runSalaryCalculation: the calculation derives no pay row and takes
 * Step 1 from the payslip's own Grundlön or Timlön rows, so a payslip computed
 * elsewhere is paid as sent. The proof is an equivalence: send the rows an
 * ordinary run derives from the same registers, and the given run prices the
 * payslip to the öre the ordinary run did.
 *
 * Same harness as run-calculation-golden.test.ts: the real orchestration,
 * engine and tax-table parsing over payroll-fake-db.ts, Skatteverket served
 * from the bundled 2026 tables.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createLogger } from '@/lib/logger'
import { roundOre } from '@/lib/money'
import { clearTaxTableCache } from '../tax-tables'
import { VACATION_COMPENSATION_SOURCE } from '../calculated-line-items'
import { GIVEN_ABSENCE_HOURLY_RATE_MISSING_MESSAGE, GIVEN_HOURLY_ABSENCE_DEDUCTION_MESSAGE, GIVEN_HOURLY_ABSENCE_DEDUCTION_MESSAGE_EN } from '../external-pay-lines'
import { createPayrollFakeDb, type Row } from './payroll-fake-db'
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

vi.mock('../calculation-engine', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../calculation-engine')>()
  return { ...actual, calculateSalary: vi.fn(actual.calculateSalary) }
})

import { calculateSalary } from '../calculation-engine'
import { runSalaryCalculation } from '../run-calculation'

const C = 'company-given'
const RUN = 'run-given-2026-09'
const UNION = 'rec-union'

/** The roster columns a calculation decides: what the payslip pays and costs. */
const PAY_COLUMNS = [
  'gross_salary',
  'tax_withheld',
  'net_salary',
  'avgifter_amount',
  'avgifter_basis',
  'vacation_accrual',
  'vacation_accrual_avgifter',
] as const

/** Every calendar date from `start`, `count` of them (YYYY-MM-DD). */
function dates(start: string, count: number): string[] {
  const first = Date.parse(`${start}T00:00:00Z`)
  return Array.from({ length: count }, (_, i) => new Date(first + i * 86_400_000).toISOString().slice(0, 10))
}

interface Seed {
  emp: Row
  lines: Row[]
  absences: Row[]
  workedDays: Row[]
  given: boolean
  /** Tables to replace in the seed (premium rules, benefits). */
  extra?: Record<string, Row[]>
}

function seed({ emp, lines, absences, workedDays, given, extra }: Seed): Record<string, Row[]> {
  return {
    salary_payroll_config: [PAYROLL_CONFIG_2026],
    company_settings: [{ company_id: C, salary_net_rounding: false, salary_calculation_policy: {} }],
    salary_runs: [
      draftRun(C, RUN, {
        period_year: 2026,
        period_month: 9,
        payment_date: '2026-09-25',
        ...(given ? { external_pay_lines: true } : {}),
      }),
    ],
    employees: [emp],
    salary_run_employees: [rosterRow(C, RUN, emp)],
    salary_line_items: lines,
    employee_opening_balances: [],
    salary_absence_days: absences,
    salary_worked_days: workedDays,
    shift_premium_rules: [],
    employee_benefits: [],
    employee_recurring_lines: [
      {
        id: UNION,
        company_id: C,
        employee_id: emp.id,
        item_type: 'net_deduction_union',
        description: 'Fackavgift',
        amount: -450,
        account_number: null,
        is_active: true,
        valid_from: '2026-01-01',
        valid_to: null,
        created_at: '2026-01-02T08:00:00Z',
      },
    ],
    ...extra,
  }
}

async function calculate(input: Seed, db = createPayrollFakeDb(seed(input))) {
  vi.mocked(calculateSalary).mockClear()
  const result = await runSalaryCalculation({
    supabase: db.supabase,
    companyId: C,
    salaryRunId: RUN,
    log: createLogger('test/run-calculation-external-pay-lines'),
    requestId: 'req_external_pay_lines',
  })
  const sreId = `sre-${RUN}-${input.emp.id as string}`
  const roster = db.rows('salary_run_employees').find((row) => row.id === sreId) as Row
  const lines = db.rows('salary_line_items').filter((row) => row.salary_run_employee_id === sreId)
  const engineInput = vi.mocked(calculateSalary).mock.calls[0]?.[0]
  return { db, result, roster, lines, engineInput }
}

/** Every insert, update, upsert or delete the calculation sent, also one that left the values as they were. */
const writes = (db: ReturnType<typeof createPayrollFakeDb>) => db.queries.filter((q) => q.op !== 'select')

/**
 * The rows an ordinary run ended with, as another system would send them: the
 * calculation's own öresavrundning left out, provenance cleared (the
 * fackavgift arrives as a sent row, not from the recurring-line register).
 */
function asGiven(lines: Row[]): Row[] {
  return lines
    .filter((row) => row.item_type !== 'oresavrundning')
    .map((row) => ({ ...row, calculation_source: null, source_benefit_id: null, source_recurring_line_id: null }))
}

/** A calculation that must succeed. */
async function calculated(input: Seed, db?: ReturnType<typeof createPayrollFakeDb>) {
  const out = await calculate(input, db)
  expect(out.result).toMatchObject({ ok: true })
  return out
}

function pay(roster: Row): Record<string, unknown> {
  return Object.fromEntries(PAY_COLUMNS.map((key) => [key, roster[key]]))
}

describe('runSalaryCalculation: a run whose pay lines are given', () => {
  beforeEach(() => {
    clearTaxTableCache()
    vi.stubGlobal('fetch', vi.fn(skatteverketFetch))
  })
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  describe('a monthly employee with sick leave', () => {
    const anna = employee(C, 'emp-anna', { first_name: 'Anna', monthly_salary: 36000, tax_table_number: 33, tax_column: 1 })
    const SRE = `sre-${RUN}-emp-anna`
    const sick = absence(C, 'emp-anna', dates('2026-09-14', 3).map((d): [string, string, number] => [d, 'sick', 8]))
    const ordinaryLines = [line(C, SRE, 'li-base', { item_type: 'monthly_salary', description: 'Månadslön', amount: 36000 })]

    it('prices the rows an ordinary run derives to the öre that run did', async () => {
      const ordinary = await calculated({ emp: anna, lines: ordinaryLines, absences: sick, workedDays: [], given: false })
      // The ordinary run derived the absence rows the given run is sent.
      expect(ordinary.lines.some((row) => row.calculation_source !== null)).toBe(true)

      const sent = asGiven(ordinary.lines)
      const given = await calculated({ emp: anna, lines: sent, absences: sick, workedDays: [], given: true })

      expect(pay(given.roster)).toEqual(pay(ordinary.roster))
    }, 30_000)

    it('derives no pay row and adds nothing from the registers', async () => {
      const ordinary = await calculated({ emp: anna, lines: ordinaryLines, absences: sick, workedDays: [], given: false })
      const sent = asGiven(ordinary.lines)
      const given = await calculated({ emp: anna, lines: sent, absences: sick, workedDays: [], given: true })

      expect(given.engineInput?.payLinesAsGiven).toBe(true)
      expect(given.lines.map((row) => row.id).sort()).toEqual(sent.map((row) => row.id).sort())
      // The fackavgift was sent once and is not derived a second time from its recurring line.
      expect(given.lines.filter((row) => row.item_type === 'net_deduction_union')).toHaveLength(1)
      expect(given.lines.some((row) => row.source_recurring_line_id === UNION)).toBe(false)
      expect(given.lines.every((row) => row.calculation_source === null)).toBe(true)
    }, 30_000)

    it('takes the Grundlön as sent, not from the employee register', async () => {
      const sent = [line(C, SRE, 'li-base', { item_type: 'monthly_salary', description: 'Månadslön', amount: 31500.5 })]
      const given = await calculated({ emp: anna, lines: sent, absences: [], workedDays: [], given: true })

      expect(given.roster.gross_salary).toBe(31500.5)
      const steps = (given.roster.calculation_breakdown as { steps: Array<{ label: string; output: number }> }).steps
      expect(steps.find((step) => step.label === 'Grundlön (lönerader)')).toMatchObject({ output: 31500.5 })
    }, 30_000)

    it('names sent absence rows with no registered day of the kind behind them', async () => {
      const warned = (out: { result: unknown }) =>
        ((out.result as { warnings?: string[] }).warnings ?? []).find((w) => w.includes('saknar registrerade dagar'))
      const sent = [
        line(C, SRE, 'li-base', { item_type: 'monthly_salary', description: 'Månadslön', amount: 36000 }),
        line(C, SRE, 'li-sick', { item_type: 'sick_day2_14', description: 'Sjukavdrag', amount: -1250, is_vacation_basis: false }),
        line(C, SRE, 'li-vab', { item_type: 'vab', description: 'VAB', amount: -1500, is_vacation_basis: false }),
      ]
      // The sick days are registered, the VAB day is not.
      const given = await calculated({ emp: anna, lines: sent, absences: sick, workedDays: [], given: true })
      expect(warned(given)).toContain('Anna Testsson (VAB)')

      const vabDay = absence(C, 'emp-anna', [['2026-09-21', 'vab', 8]])
      const registered = await calculated({ emp: anna, lines: sent, absences: [...sick, ...vabDay], workedDays: [], given: true })
      expect(warned(registered)).toBeUndefined()
    }, 30_000)

    it('says nothing of late days it prices nothing for', async () => {
      // A sick day of August registered afterwards and carried to this run.
      const late = absence(C, 'emp-anna', [['2026-08-28', 'sick', 8]]).map((row) => ({ ...row, carried_to_run_id: RUN }))
      const warnsLate = (out: { result: unknown }) =>
        ((out.result as { warnings?: string[] }).warnings ?? []).some((w) => w.includes('tidigare period'))

      const ordinary = await calculated({ emp: anna, lines: ordinaryLines, absences: late, workedDays: [], given: false })
      expect(warnsLate(ordinary)).toBe(true)

      const sent = [line(C, SRE, 'li-base', { item_type: 'monthly_salary', description: 'Månadslön', amount: 36000 })]
      const given = await calculated({ emp: anna, lines: sent, absences: late, workedDays: [], given: true })
      expect(warnsLate(given)).toBe(false)
      expect(given.roster.gross_salary).toBe(36000)
    }, 30_000)

    it('leaves the absence register to AGI: the sick days deduct nothing that was not sent', async () => {
      const sent = [line(C, SRE, 'li-base', { item_type: 'monthly_salary', description: 'Månadslön', amount: 36000 })]
      const given = await calculated({ emp: anna, lines: sent, absences: sick, workedDays: [], given: true })

      expect(given.roster.gross_salary).toBe(36000)
      expect(given.lines).toHaveLength(1)
    }, 30_000)
  })

  describe('an hourly employee on procentregeln', () => {
    const olle = employee(C, 'emp-olle', {
      first_name: 'Olle',
      salary_type: 'hourly',
      monthly_salary: null,
      hourly_rate: 200,
      vacation_rule: 'procentregeln',
    })
    const SRE = `sre-${RUN}-emp-olle`
    const sick = absence(C, 'emp-olle', dates('2026-09-14', 3).map((d): [string, string, number] => [d, 'sick', 8]))
    const week = worked(
      C,
      'emp-olle',
      dates('2026-09-07', 5).map((d): [string, number, null, null] => [d, 8, null, null]),
    )

    it('prices the rows an ordinary run derives to the öre that run did, accrual included', async () => {
      const ordinary = await calculated({
        emp: olle,
        lines: [line(C, SRE, 'li-olle-base', { item_type: 'hourly_salary', description: 'Timlön', amount: 0 })],
        absences: sick,
        workedDays: week,
        given: false,
      })
      const sent = asGiven(ordinary.lines)
      // Worked hours come with the Timlön row, not from the worked-day register.
      const given = await calculated({ emp: olle, lines: sent, absences: sick, workedDays: [], given: true })

      expect(pay(given.roster)).toEqual(pay(ordinary.roster))
      // The sick hours still count as semesterlönegrundande in the base (Semesterlagen 16 b §).
      expect(given.roster.vacation_accrual).toBe(roundOre(12800 * 0.12))
      expect(given.roster.hours_worked).toBe(40)
    }, 30_000)

    it('keeps the sent Timlön through a second calculation, though the card has another rate', async () => {
      const sent = [
        line(C, SRE, 'li-olle-base', { item_type: 'hourly_salary', description: 'Timlön', quantity: 40, unit_price: 185, amount: 7400 }),
      ]
      const first = await calculated({ emp: olle, lines: sent, absences: [], workedDays: [], given: true })
      expect(first.roster.hours_worked).toBe(40)
      const again = await calculated({ emp: olle, lines: sent, absences: [], workedDays: [], given: true }, first.db)

      expect(again.lines).toEqual([expect.objectContaining({ id: 'li-olle-base', amount: 7400, unit_price: 185 })])
      expect(again.roster.gross_salary).toBe(7400)
    }, 30_000)

    it('takes the hours from every sent Timlön row, and keeps them when no row says', async () => {
      const split = [
        line(C, SRE, 'li-olle-a', { item_type: 'hourly_salary', description: 'Timlön', quantity: 30, unit_price: 200, amount: 6000 }),
        line(C, SRE, 'li-olle-b', { item_type: 'hourly_salary', description: 'Timlön kväll', quantity: 10, unit_price: 200, amount: 2000 }),
      ]
      const summed = await calculated({ emp: olle, lines: split, absences: [], workedDays: [], given: true })
      expect(summed.roster.hours_worked).toBe(40)

      const noQuantity = [line(C, SRE, 'li-olle-base', { item_type: 'hourly_salary', description: 'Timlön', amount: 2400 })]
      const input = { emp: olle, lines: noQuantity, absences: [], workedDays: [], given: true }
      const db = createPayrollFakeDb({ ...seed(input), salary_run_employees: [rosterRow(C, RUN, olle, { hours_worked: 12 })] })
      const kept = await calculated(input, db)
      expect(kept.roster.hours_worked).toBe(12)
      expect(kept.roster.gross_salary).toBe(2400)
    }, 30_000)

    it('names no karensavdrag it did not derive', async () => {
      const sent = [
        line(C, SRE, 'li-olle-base', { item_type: 'hourly_salary', description: 'Timlön', quantity: 16, unit_price: 200, amount: 3200 }),
      ]
      const ordinary = await calculated({
        emp: olle,
        lines: [line(C, SRE, 'li-olle-base', { item_type: 'hourly_salary', description: 'Timlön', amount: 0 })],
        absences: sick,
        workedDays: week,
        given: false,
      })
      const given = await calculated({ emp: olle, lines: sent, absences: sick, workedDays: [], given: true })
      const tim = (out: typeof given) => JSON.stringify((out.result as { warnings?: unknown }).warnings ?? []).includes('tim/vecka')
      expect(tim(ordinary)).toBe(true)
      expect(tim(given)).toBe(false)
    }, 30_000)

    it('needs no hourly rate on the employee: the Timlön row carries the money', async () => {
      const noRate = { ...olle, hourly_rate: null }
      const sent = [
        line(C, SRE, 'li-olle-base', {
          item_type: 'hourly_salary',
          description: 'Timlön',
          quantity: 10,
          unit_price: 185,
          amount: 1850,
        }),
      ]
      const given = await calculated({ emp: noRate, lines: sent, absences: [], workedDays: [], given: true })

      expect(given.result.ok).toBe(true)
      expect(given.roster.gross_salary).toBe(1850)
    }, 30_000)

    it('refuses by name when the register holds semesterlönegrundande absence and no timlön values it', async () => {
      const noRate = { ...olle, hourly_rate: null }
      const sent = [
        line(C, SRE, 'li-olle-base', { item_type: 'hourly_salary', description: 'Timlön', quantity: 16, unit_price: 185, amount: 2960 }),
      ]
      const given = await calculate({ emp: noRate, lines: sent, absences: sick, workedDays: [], given: true })

      expect(given.result).toMatchObject({
        ok: false,
        code: 'VALIDATION_ERROR',
        details: { reason: 'absence_input_incomplete', issues: [`Olle Testsson: ${GIVEN_ABSENCE_HOURLY_RATE_MISSING_MESSAGE}`] },
      })
      // Nothing was written: the sent row stands as it was.
      expect(writes(given.db)).toEqual([])
      expect(given.lines).toEqual([expect.objectContaining({ id: 'li-olle-base', amount: 2960 })])
    }, 30_000)

    it('needs no timlön for the absence where nothing values it (sammalöneregeln)', async () => {
      const noRate = { ...olle, hourly_rate: null, vacation_rule: 'sammaloneregeln' }
      const sent = [
        line(C, SRE, 'li-olle-base', { item_type: 'hourly_salary', description: 'Timlön', quantity: 16, unit_price: 185, amount: 2960 }),
      ]
      const given = await calculated({ emp: noRate, lines: sent, absences: sick, workedDays: [], given: true })

      expect(given.roster.gross_salary).toBe(2960)
      expect(given.roster.sick_days).toBe(3)
    }, 30_000)

    it.each([
      ['sick_day2_14', 'Sjuklön dag 1-14'],
      ['sick_day15_plus', 'Sjuklön dag 15-'],
      ['vab', 'VAB'],
      ['parental_leave', 'Föräldraledighet'],
    ])('refuses by name a %s deduction on hourly pay under procentregeln, writing nothing: the absent hours were paid as Timlön', async (itemType, description) => {
      const vabDays = absence(C, 'emp-olle', [['2026-09-21', 'vab', 8], ['2026-09-22', 'vab', 8]])
      const sent = [
        line(C, SRE, 'li-olle-base', { item_type: 'hourly_salary', description: 'Timlön', quantity: 168, unit_price: 200, amount: 33600 }),
        line(C, SRE, 'li-olle-absence', { item_type: itemType, description, quantity: 16, amount: -3200 }),
      ]
      const input = { emp: olle, lines: sent, absences: vabDays, workedDays: [], given: true }
      const before = seed(input)
      const given = await calculate(input)

      expect(given.result).toMatchObject({
        ok: false,
        code: 'VALIDATION_ERROR',
        details: { reason: 'hourly_absence_deduction', issues: [`Olle Testsson: ${description}: ${GIVEN_HOURLY_ABSENCE_DEDUCTION_MESSAGE}`] },
        messageSv: `Olle Testsson: ${description}. ${GIVEN_HOURLY_ABSENCE_DEDUCTION_MESSAGE}`,
        messageEn: `Olle Testsson: ${description}. ${GIVEN_HOURLY_ABSENCE_DEDUCTION_MESSAGE_EN}`,
      })
      // Refused before anything is written: the lines, the roster row and the run stand as seeded.
      expect(writes(given.db)).toEqual([])
      expect(given.lines.map((row) => [row.id, row.amount])).toEqual([
        ['li-olle-base', 33600],
        ['li-olle-absence', -3200],
      ])
      expect(given.roster.gross_salary).toBe(before.salary_run_employees[0].gross_salary)
      expect(given.db.rows('salary_runs')[0].total_gross).toBe(before.salary_runs[0].total_gross)
      expect(given.db.rows('salary_runs')[0].calculation_params ?? null).toBe(before.salary_runs[0].calculation_params ?? null)
    }, 30_000)

    it.each([['semesterersattning'], ['sammaloneregeln']])('takes a VAB deduction on hourly pay where no procentregeln underlag counts the hours (%s)', async (vacationRule) => {
      const vabDays = absence(C, 'emp-olle', [['2026-09-21', 'vab', 8], ['2026-09-22', 'vab', 8]])
      const sent = [
        line(C, SRE, 'li-olle-base', { item_type: 'hourly_salary', description: 'Timlön', quantity: 168, unit_price: 200, amount: 33600 }),
        line(C, SRE, 'li-olle-vab', { item_type: 'vab', description: 'VAB', quantity: 16, amount: -3200 }),
      ]
      const given = await calculated({
        emp: { ...olle, vacation_rule: vacationRule },
        lines: sent,
        absences: vabDays,
        workedDays: [],
        given: true,
      })

      expect(given.roster.gross_salary).toBe(30400)
    }, 30_000)

    it('refuses a negative sjuklön row correcting an earlier month on hourly pay: a paid month is offset as gross_deduction_other', async () => {
      const sent = [
        line(C, SRE, 'li-olle-base', { item_type: 'hourly_salary', description: 'Timlön', quantity: 16, unit_price: 200, amount: 3200 }),
        line(C, SRE, 'li-olle-sick', { item_type: 'sick_day2_14', description: 'Sjuklön', quantity: 16, amount: 2560 }),
        line(C, SRE, 'li-olle-sick-fix', { item_type: 'sick_day2_14', description: 'Sjuklön, rättelse augusti', amount: -320 }),
      ]
      const given = await calculate({ emp: olle, lines: sent, absences: sick, workedDays: [], given: true })

      // Only the negative row is named, not the sjuklön beside it.
      expect(given.result).toMatchObject({
        ok: false,
        details: {
          reason: 'hourly_absence_deduction',
          issues: [`Olle Testsson: Sjuklön, rättelse augusti: ${GIVEN_HOURLY_ABSENCE_DEDUCTION_MESSAGE}`],
        },
      })
    }, 30_000)

    it('refuses a deduction for leave past the 120-day cap on hourly pay: the hours paid as Timlön stay in the underlag', async () => {
      const pastCap = absence(C, 'emp-olle', [
        ...dates('2026-04-01', 120).map((d): [string, string, number] => [d, 'vab', 8]),
        ['2026-09-21', 'vab', 8],
        ['2026-09-22', 'vab', 8],
      ])
      const sent = [
        line(C, SRE, 'li-olle-base', { item_type: 'hourly_salary', description: 'Timlön', quantity: 168, unit_price: 200, amount: 33600 }),
        line(C, SRE, 'li-olle-vab', { item_type: 'vab', description: 'VAB', quantity: 16, amount: -3200 }),
      ]
      const given = await calculate({ emp: olle, lines: sent, absences: pastCap, workedDays: [], given: true })

      expect(given.result).toMatchObject({ ok: false, details: { reason: 'hourly_absence_deduction' } })
    }, 30_000)

    it('refuses a karensavdrag larger than the sjuklön on hourly pay: the sick hours were paid as Timlön', async () => {
      const oneDay = absence(C, 'emp-olle', [['2026-09-14', 'sick', 8]])
      const sent = [
        line(C, SRE, 'li-olle-base', { item_type: 'hourly_salary', description: 'Timlön', quantity: 168, unit_price: 200, amount: 33600 }),
        line(C, SRE, 'li-olle-karens', { item_type: 'sick_karens', description: 'Karensavdrag', amount: -1600 }),
      ]
      const given = await calculate({ emp: olle, lines: sent, absences: oneDay, workedDays: [], given: true })

      expect(given.result).toMatchObject({
        ok: false,
        details: { reason: 'hourly_absence_deduction', issues: [`Olle Testsson: Karensavdrag: ${GIVEN_HOURLY_ABSENCE_DEDUCTION_MESSAGE}`] },
      })
    }, 30_000)

    it('refuses a karensavdrag one krona larger than the sjuklön beside it', async () => {
      const sent = [
        line(C, SRE, 'li-olle-base', { item_type: 'hourly_salary', description: 'Timlön', quantity: 160, unit_price: 200, amount: 32000 }),
        line(C, SRE, 'li-olle-sick', { item_type: 'sick_day2_14', description: 'Sjuklön', amount: 1279 }),
        line(C, SRE, 'li-olle-karens', { item_type: 'sick_karens', description: 'Karensavdrag', amount: -1280 }),
      ]
      const given = await calculate({ emp: olle, lines: sent, absences: sick, workedDays: [], given: true })

      expect(given.result).toMatchObject({
        ok: false,
        details: { reason: 'hourly_absence_deduction', issues: [`Olle Testsson: Karensavdrag: ${GIVEN_HOURLY_ABSENCE_DEDUCTION_MESSAGE}`] },
      })
    }, 30_000)

    it('refuses a karensavdrag one öre larger than the sjuklön beside it', async () => {
      const sent = [
        line(C, SRE, 'li-olle-base', { item_type: 'hourly_salary', description: 'Timlön', quantity: 160, unit_price: 200, amount: 32000 }),
        line(C, SRE, 'li-olle-sick', { item_type: 'sick_day2_14', description: 'Sjuklön', amount: 1280 }),
        line(C, SRE, 'li-olle-karens', { item_type: 'sick_karens', description: 'Karensavdrag', amount: -1280.01 }),
      ]
      const given = await calculate({ emp: olle, lines: sent, absences: sick, workedDays: [], given: true })

      expect(given.result).toMatchObject({
        ok: false,
        details: { reason: 'hourly_absence_deduction', issues: [`Olle Testsson: Karensavdrag: ${GIVEN_HOURLY_ABSENCE_DEDUCTION_MESSAGE}`] },
      })
    }, 30_000)

    it('refuses a one-öre deduction with no description, naming it by type', async () => {
      const sent = [
        line(C, SRE, 'li-olle-base', { item_type: 'hourly_salary', description: 'Timlön', quantity: 160, unit_price: 200, amount: 32000 }),
        line(C, SRE, 'li-olle-vab', { item_type: 'vab', description: '', amount: -0.01 }),
      ]
      const given = await calculate({ emp: olle, lines: sent, absences: [], workedDays: [], given: true })

      expect(given.result).toMatchObject({
        ok: false,
        details: { reason: 'hourly_absence_deduction', issues: [`Olle Testsson: vab: ${GIVEN_HOURLY_ABSENCE_DEDUCTION_MESSAGE}`] },
      })
    }, 30_000)

    it('judges by the employee\'s pay type, not a stale monthly snapshot on the run', async () => {
      const sent = [
        line(C, SRE, 'li-olle-base', { item_type: 'hourly_salary', description: 'Timlön', quantity: 160, unit_price: 200, amount: 32000 }),
        line(C, SRE, 'li-olle-vab', { item_type: 'vab', description: 'VAB', quantity: 16, amount: -3200 }),
      ]
      const given = await calculate({
        emp: olle,
        lines: sent,
        absences: [],
        workedDays: [],
        given: true,
        extra: { salary_run_employees: [rosterRow(C, RUN, olle, { salary_type: 'monthly' })] },
      })

      expect(given.result).toMatchObject({ ok: false, details: { reason: 'hourly_absence_deduction' } })
    }, 30_000)

    it('does not let a repaid earlier karensavdrag cover this month\'s', async () => {
      const sent = [
        line(C, SRE, 'li-olle-base', { item_type: 'hourly_salary', description: 'Timlön', quantity: 160, unit_price: 200, amount: 32000 }),
        line(C, SRE, 'li-olle-sick', { item_type: 'sick_day2_14', description: 'Sjuklön', amount: 500 }),
        line(C, SRE, 'li-olle-karens', { item_type: 'sick_karens', description: 'Karensavdrag', amount: -1000 }),
        line(C, SRE, 'li-olle-karens-back', { item_type: 'sick_karens', description: 'Karensavdrag, återbetalning augusti', amount: 640 }),
      ]
      const given = await calculate({ emp: olle, lines: sent, absences: sick, workedDays: [], given: true })

      expect(given.result).toMatchObject({
        ok: false,
        details: { reason: 'hourly_absence_deduction', issues: [`Olle Testsson: Karensavdrag: ${GIVEN_HOURLY_ABSENCE_DEDUCTION_MESSAGE}`] },
      })
    }, 30_000)

    it('leaves a monthly employee alone though the run snapshot still says hourly', async () => {
      const mia = employee(C, 'emp-mia', { first_name: 'Mia', salary_type: 'monthly', monthly_salary: 36000, hourly_rate: null, vacation_rule: 'procentregeln' })
      const miaSre = `sre-${RUN}-emp-mia`
      const sent = [
        line(C, miaSre, 'li-mia-base', { item_type: 'monthly_salary', description: 'Månadslön', amount: 36000 }),
        line(C, miaSre, 'li-mia-sick', { item_type: 'sick_day2_14', description: 'Sjukavdrag', amount: -1250 }),
      ]
      const given = await calculate({
        emp: mia,
        lines: sent,
        absences: [],
        workedDays: [],
        given: true,
        extra: { employees: [mia], salary_run_employees: [rosterRow(C, RUN, mia, { salary_type: 'hourly' })] },
      })

      expect(given.result).toMatchObject({ ok: true })
      expect(given.db.rows('salary_run_employees')[0].gross_salary).toBe(34750)
    }, 30_000)

    it('names an uncovered karensavdrag beside a refused deduction, so one recalculation finds both', async () => {
      const sent = [
        line(C, SRE, 'li-olle-base', { item_type: 'hourly_salary', description: 'Timlön', quantity: 168, unit_price: 200, amount: 33600 }),
        line(C, SRE, 'li-olle-vab', { item_type: 'vab', description: 'VAB', quantity: 16, amount: -3200 }),
        line(C, SRE, 'li-olle-karens', { item_type: 'sick_karens', description: 'Karensavdrag', amount: -640 }),
      ]
      const given = await calculate({ emp: olle, lines: sent, absences: sick, workedDays: [], given: true })

      expect(given.result).toMatchObject({
        ok: false,
        details: { reason: 'hourly_absence_deduction', issues: [`Olle Testsson: VAB, Karensavdrag: ${GIVEN_HOURLY_ABSENCE_DEDUCTION_MESSAGE}`] },
      })
    }, 30_000)

    it('refuses two karensavdrag that together exceed the sjuklön, naming both', async () => {
      const sent = [
        line(C, SRE, 'li-olle-base', { item_type: 'hourly_salary', description: 'Timlön', quantity: 160, unit_price: 200, amount: 32000 }),
        line(C, SRE, 'li-olle-sick', { item_type: 'sick_day2_14', description: 'Sjuklön', amount: 1000 }),
        line(C, SRE, 'li-olle-karens-1', { item_type: 'sick_karens', description: 'Karensavdrag 1', amount: -600 }),
        line(C, SRE, 'li-olle-karens-2', { item_type: 'sick_karens', description: 'Karensavdrag 2', amount: -600 }),
      ]
      const given = await calculate({ emp: olle, lines: sent, absences: sick, workedDays: [], given: true })

      expect(given.result).toMatchObject({
        ok: false,
        details: {
          reason: 'hourly_absence_deduction',
          issues: [`Olle Testsson: Karensavdrag 1, Karensavdrag 2: ${GIVEN_HOURLY_ABSENCE_DEDUCTION_MESSAGE}`],
        },
        messageSv: `Olle Testsson: Karensavdrag 1, Karensavdrag 2. ${GIVEN_HOURLY_ABSENCE_DEDUCTION_MESSAGE}`,
      })
    }, 30_000)

    it('refuses a karensavdrag the sjuklön dag 15- would cover: it comes off the day 1-14 sjuklön only', async () => {
      const sent = [
        line(C, SRE, 'li-olle-base', { item_type: 'hourly_salary', description: 'Timlön', quantity: 168, unit_price: 200, amount: 33600 }),
        line(C, SRE, 'li-olle-sick15', { item_type: 'sick_day15_plus', description: 'Sjuklön dag 15-', amount: 2560 }),
        line(C, SRE, 'li-olle-karens', { item_type: 'sick_karens', description: 'Karensavdrag', amount: -640 }),
      ]
      const given = await calculate({ emp: olle, lines: sent, absences: sick, workedDays: [], given: true })

      expect(given.result).toMatchObject({
        ok: false,
        details: { reason: 'hourly_absence_deduction', issues: [`Olle Testsson: Karensavdrag: ${GIVEN_HOURLY_ABSENCE_DEDUCTION_MESSAGE}`] },
      })
    }, 30_000)

    it('takes an earlier month\'s overpaid sjuklön offset as gross_deduction_other, outside the underlag', async () => {
      const base = [
        line(C, SRE, 'li-olle-base', { item_type: 'hourly_salary', description: 'Timlön', quantity: 16, unit_price: 200, amount: 3200 }),
        line(C, SRE, 'li-olle-sick', { item_type: 'sick_day2_14', description: 'Sjuklön', quantity: 16, amount: 2560 }),
      ]
      const offset = line(C, SRE, 'li-olle-offset', { item_type: 'gross_deduction_other', description: 'Kvittning sjuklön augusti', amount: -320 })
      const without = await calculated({ emp: olle, lines: base, absences: sick, workedDays: [], given: true })
      const given = await calculated({ emp: olle, lines: [...base, offset], absences: sick, workedDays: [], given: true })

      expect(given.roster.gross_salary).toBe(roundOre(3200 + 2560 - 320))
      expect(given.roster.vacation_accrual).toBe(without.roster.vacation_accrual)
      expect(given.roster.vacation_accrual).toBe(roundOre((3200 + 24 * 200) * 0.12))
    }, 30_000)

    it('names only the correction row when a karensavdrag the sjuklön covers sits beside it', async () => {
      const sent = [
        line(C, SRE, 'li-olle-base', { item_type: 'hourly_salary', description: 'Timlön', quantity: 16, unit_price: 200, amount: 3200 }),
        line(C, SRE, 'li-olle-sick', { item_type: 'sick_day2_14', description: 'Sjuklön', quantity: 16, amount: 2560 }),
        line(C, SRE, 'li-olle-karens', { item_type: 'sick_karens', description: 'Karensavdrag', amount: -640 }),
        // Netted with the sjuklön it would leave 560, short of the 640 karensavdrag; it is refused on its own instead.
        line(C, SRE, 'li-olle-sick-fix', { item_type: 'sick_day2_14', description: 'Sjuklön, rättelse augusti', amount: -2000 }),
      ]
      const given = await calculate({ emp: olle, lines: sent, absences: sick, workedDays: [], given: true })

      expect(given.result).toMatchObject({
        ok: false,
        details: {
          reason: 'hourly_absence_deduction',
          issues: [`Olle Testsson: Sjuklön, rättelse augusti: ${GIVEN_HOURLY_ABSENCE_DEDUCTION_MESSAGE}`],
        },
      })
    }, 30_000)

    it('takes a karensavdrag exactly as large as the sjuklön of split rows, to the öre', async () => {
      const sent = [
        line(C, SRE, 'li-olle-base', { item_type: 'hourly_salary', description: 'Timlön', quantity: 16, unit_price: 200, amount: 3200 }),
        line(C, SRE, 'li-olle-sick-a', { item_type: 'sick_day2_14', description: 'Sjuklön', amount: 100 }),
        line(C, SRE, 'li-olle-sick-b', { item_type: 'sick_day2_14', description: 'Sjuklön', amount: 110.13 }),
        line(C, SRE, 'li-olle-sick-c', { item_type: 'sick_day2_14', description: 'Sjuklön', amount: 1234.57 }),
        line(C, SRE, 'li-olle-karens', { item_type: 'sick_karens', description: 'Karensavdrag', amount: -1444.7 }),
      ]
      const given = await calculated({ emp: olle, lines: sent, absences: sick, workedDays: [], given: true })

      expect(given.roster.gross_salary).toBe(3200)
    }, 30_000)

    it('accepts the sjuklön and an equal karensavdrag an ordinary run derives for a single sick day, paying as that run did', async () => {
      const oneDay = absence(C, 'emp-olle', [['2026-09-14', 'sick', 8]])
      const ordinary = await calculated({
        emp: olle,
        lines: [line(C, SRE, 'li-olle-base', { item_type: 'hourly_salary', description: 'Timlön', amount: 0 })],
        absences: oneDay,
        workedDays: week,
        given: false,
      })
      const given = await calculated({ emp: olle, lines: asGiven(ordinary.lines), absences: oneDay, workedDays: [], given: true })

      expect(pay(given.roster)).toEqual(pay(ordinary.roster))
    }, 30_000)

    it('names every hourly employee with a deduction in one refusal', async () => {
      const bo = employee(C, 'emp-bo', { first_name: 'Bo', salary_type: 'hourly', monthly_salary: null, hourly_rate: 180, vacation_rule: 'procentregeln' })
      const boSre = `sre-${RUN}-emp-bo`
      const sent = [
        line(C, SRE, 'li-olle-base', { item_type: 'hourly_salary', description: 'Timlön', quantity: 168, unit_price: 200, amount: 33600 }),
        line(C, SRE, 'li-olle-vab', { item_type: 'vab', description: 'VAB', quantity: 16, amount: -3200 }),
        line(C, boSre, 'li-bo-base', { item_type: 'hourly_salary', description: 'Timlön', quantity: 160, unit_price: 180, amount: 28800 }),
        line(C, boSre, 'li-bo-sick', { item_type: 'sick_day2_14', description: 'Sjukavdrag', quantity: 8, amount: -1440 }),
      ]
      const given = await calculate({
        emp: olle,
        lines: sent,
        absences: [],
        workedDays: [],
        given: true,
        extra: { employees: [olle, bo], salary_run_employees: [rosterRow(C, RUN, olle), rosterRow(C, RUN, bo)] },
      })

      expect(given.result).toMatchObject({
        ok: false,
        details: {
          reason: 'hourly_absence_deduction',
          issues: [
            `Olle Testsson: VAB: ${GIVEN_HOURLY_ABSENCE_DEDUCTION_MESSAGE}`,
            `Bo Testsson: Sjukavdrag: ${GIVEN_HOURLY_ABSENCE_DEDUCTION_MESSAGE}`,
          ],
        },
        messageSv: `Olle Testsson: VAB; Bo Testsson: Sjukavdrag. ${GIVEN_HOURLY_ABSENCE_DEDUCTION_MESSAGE}`,
        messageEn: `Olle Testsson: VAB; Bo Testsson: Sjukavdrag. ${GIVEN_HOURLY_ABSENCE_DEDUCTION_MESSAGE_EN}`,
      })
      // Both were collected before the first write: neither employee's payslip was touched.
      expect(writes(given.db)).toEqual([])
    }, 30_000)

    it('leaves an ordinary run alone: there the calculation derives the absence rows itself', async () => {
      const stale = [
        line(C, SRE, 'li-olle-base', { item_type: 'hourly_salary', description: 'Timlön', amount: 0 }),
        line(C, SRE, 'li-olle-stale', { item_type: 'sick_day2_14', description: 'Sjukavdrag', amount: -1280 }),
      ]
      const ordinary = await calculate({ emp: olle, lines: stale, absences: sick, workedDays: week, given: false })

      expect(ordinary.result).toMatchObject({ ok: true })
    }, 30_000)

    it('takes a karensavdrag, a zero VAB row and a tjänstledighet deduction on hourly pay: none pays absent hours as Timlön', async () => {
      const sent = [
        line(C, SRE, 'li-olle-base', { item_type: 'hourly_salary', description: 'Timlön', quantity: 16, unit_price: 200, amount: 3200 }),
        line(C, SRE, 'li-olle-sick', { item_type: 'sick_day2_14', description: 'Sjuklön', quantity: 16, amount: 2560 }),
        line(C, SRE, 'li-olle-karens', { item_type: 'sick_karens', description: 'Karensavdrag', amount: -640 }),
        line(C, SRE, 'li-olle-vab', { item_type: 'vab', description: 'VAB', amount: 0 }),
        line(C, SRE, 'li-olle-unpaid', { item_type: 'unpaid_leave', description: 'Tjänstledig utan lön', amount: -400 }),
      ]
      const given = await calculated({ emp: olle, lines: sent, absences: sick, workedDays: [], given: true })

      expect(given.roster.gross_salary).toBe(roundOre(3200 + 2560 - 640 - 400))
    }, 30_000)
  })

  describe('the registers that price pay on an ordinary run', () => {
    const anna = employee(C, 'emp-anna', { first_name: 'Anna', monthly_salary: 36000, tax_table_number: 33, tax_column: 1 })
    const SRE = `sre-${RUN}-emp-anna`
    const base = () => [line(C, SRE, 'li-base', { item_type: 'monthly_salary', description: 'Månadslön', amount: 36000 })]
    const registers = {
      shift_premium_rules: [
        {
          id: 'rule-kvall',
          company_id: C,
          name: 'OB kväll',
          applies_to_all_employees: true,
          applies_to_employee_ids: [],
          day_of_week: [1, 2, 3, 4, 5],
          start_time: '18:00:00',
          end_time: '06:00:00',
          amount_form: 'sek_per_hour',
          premium_percent: null,
          monthly_divisor: null,
          sek_per_hour: '50.00',
          hourly_divisor: null,
          valid_from: '2025-04-01',
          valid_to: null,
          item_type: 'ob_weekday_evening',
          priority: 0,
          is_active: true,
        },
      ],
      employee_benefits: [
        {
          id: 'ben-anna-car',
          company_id: C,
          employee_id: 'emp-anna',
          benefit_type: 'car',
          description: 'Bilförmån',
          monthly_value: 4210,
          is_active: true,
          valid_from: '2026-01-01',
          valid_to: null,
          created_at: '2026-01-02T08:00:00Z',
        },
      ],
    }
    const evenings = worked(C, 'emp-anna', [
      ['2026-09-08', 8, '14:00:00', '22:00:00'],
      ['2026-09-09', 8, '14:00:00', '22:00:00'],
    ])

    it('derives no OB from worked days, no förmån and no recurring line on a given run', async () => {
      const ordinary = await calculated({ emp: anna, lines: base(), absences: [], workedDays: evenings, given: false, extra: registers })
      // The registers do price pay on an ordinary run.
      expect(ordinary.lines.map((row) => row.item_type)).toEqual(
        expect.arrayContaining(['ob_weekday_evening', 'net_deduction_union']),
      )
      expect(ordinary.roster.benefit_values).toBeGreaterThan(0)

      const given = await calculated({ emp: anna, lines: base(), absences: [], workedDays: evenings, given: true, extra: registers })
      expect(given.lines.map((row) => row.id)).toEqual(['li-base'])
      expect(given.roster.gross_salary).toBe(36000)
      expect(given.roster.benefit_values).toBe(0)
    }, 30_000)

    it('names a registered förmån or standing line the sent lines hold no row of the same type for', async () => {
      const warned = (out: { result: unknown }) =>
        ((out.result as { warnings?: string[] }).warnings ?? []).find((w) => w.includes('Förmåner och stående lönerader'))
      const bare = await calculated({ emp: anna, lines: base(), absences: [], workedDays: [], given: true, extra: registers })
      expect(warned(bare)).toContain('Anna Testsson ("Bilförmån", "Fackavgift")')

      const withRows = [
        ...base(),
        line(C, SRE, 'li-car', { item_type: 'benefit_car', description: 'Bilförmån', amount: 4210 }),
        line(C, SRE, 'li-union', { item_type: 'net_deduction_union', description: 'Fackavgift', amount: -450 }),
      ]
      const sent = await calculated({ emp: anna, lines: withRows, absences: [], workedDays: [], given: true, extra: registers })
      expect(warned(sent)).toBeUndefined()
      expect(sent.lines.map((row) => row.id).sort()).toEqual(['li-base', 'li-car', 'li-union'])

      const ordinary = await calculated({ emp: anna, lines: base(), absences: [], workedDays: [], given: false, extra: registers })
      expect(warned(ordinary)).toBeUndefined()
    }, 30_000)

    it('names no registered text row: it carries words only', async () => {
      const textRow = {
        id: 'rec-text',
        company_id: C,
        employee_id: 'emp-anna',
        item_type: 'text',
        description: 'Lönen består av grundlön och tillägg',
        amount: 0,
        account_number: null,
        is_active: true,
        valid_from: '2026-01-01',
        valid_to: null,
        created_at: '2026-01-03T08:00:00Z',
      }
      const given = await calculated({
        emp: anna,
        lines: base(),
        absences: [],
        workedDays: [],
        given: true,
        extra: { employee_recurring_lines: [textRow] },
      })
      const warnings = (given.result as { warnings?: string[] }).warnings ?? []
      expect(warnings.some((w) => w.includes('Förmåner och stående lönerader'))).toBe(false)
    }, 30_000)

    it('keeps the sent Grundlön through a second calculation', async () => {
      const sent = [line(C, SRE, 'li-base', { item_type: 'monthly_salary', description: 'Månadslön', amount: 31500.5 })]
      const first = await calculated({ emp: anna, lines: sent, absences: [], workedDays: [], given: true })
      const again = await calculated({ emp: anna, lines: sent, absences: [], workedDays: [], given: true }, first.db)

      expect(again.lines).toEqual([expect.objectContaining({ id: 'li-base', amount: 31500.5 })])
      expect(pay(again.roster)).toEqual(pay(first.roster))
    }, 30_000)

    it('keeps a sent own base row when the run snapshot says another pay type', async () => {
      // The run was taken while Anna was hourly; the other system sends her Grundlön.
      // Extra hours sent on the snapshot's pay type: pay on top, not a stale base row.
      const sent = [
        ...base(),
        line(C, SRE, 'li-extra', { item_type: 'hourly_salary', description: 'Timlön', quantity: 5, unit_price: 200, amount: 1000 }),
      ]
      const input = { emp: anna, lines: sent, absences: [], workedDays: [], given: true }
      const db = createPayrollFakeDb({
        ...seed(input),
        salary_run_employees: [rosterRow(C, RUN, anna, { salary_type: 'hourly' })],
      })
      const given = await calculated(input, db)

      expect(given.lines.map((row) => [row.id, row.item_type, row.amount]).sort()).toEqual([
        ['li-base', 'monthly_salary', 36000],
        ['li-extra', 'hourly_salary', 1000],
      ])
      expect(given.roster.gross_salary).toBe(37000)
    }, 30_000)
  })

  describe('vacation on a given run', () => {
    it('prices no vacation line under procentregeln: the days are recorded, the money is what was sent', async () => {
      const anna = employee(C, 'emp-anna', { first_name: 'Anna', monthly_salary: 36000 })
      const SRE = `sre-${RUN}-emp-anna`
      const sent = [
        line(C, SRE, 'li-base', { item_type: 'monthly_salary', description: 'Månadslön', amount: 36000 }),
        line(C, SRE, 'li-vac', {
          item_type: 'vacation',
          description: 'Semester',
          quantity: 3,
          amount: 0,
          is_vacation_basis: false,
        }),
      ]
      const given = await calculated({ emp: anna, lines: sent, absences: [], workedDays: [], given: true })

      expect(given.lines.map((row) => row.id).sort()).toEqual(['li-base', 'li-vac'])
      expect(given.roster.gross_salary).toBe(36000)
      expect(given.roster.vacation_days_taken).toBe(3)
    }, 30_000)

    it('takes obetald semester as documented: a negative unpaid_leave row lowers the underlag, the unpaid days are recorded only', async () => {
      const anna = employee(C, 'emp-anna', { first_name: 'Anna', monthly_salary: 36000, vacation_rule: 'procentregeln' })
      const SRE = `sre-${RUN}-emp-anna`
      const deduction = roundOre(-36000 * 0.046 * 2)
      const sent = [
        line(C, SRE, 'li-base', { item_type: 'monthly_salary', description: 'Månadslön', amount: 36000 }),
        line(C, SRE, 'li-unpaid', {
          item_type: 'unpaid_leave',
          description: 'Obetald semester',
          amount: deduction,
          is_vacation_basis: true,
        }),
        line(C, SRE, 'li-vac', {
          item_type: 'vacation',
          description: 'Obetald semester',
          quantity: 2,
          amount: 0,
          vacation_category: 'unpaid',
          is_vacation_basis: false,
        }),
      ]
      const given = await calculated({ emp: anna, lines: sent, absences: [], workedDays: [], given: true })

      // Nothing priced on top of what was sent: no derived deduction for the unpaid days.
      expect(given.lines.map((row) => row.id).sort()).toEqual(['li-base', 'li-unpaid', 'li-vac'])
      expect(given.roster.gross_salary).toBe(roundOre(36000 + deduction))
      expect(given.roster.vacation_accrual).toBe(roundOre((36000 + deduction) * 0.12))
      expect(given.roster.vacation_days_taken).toBe(2)
      // Obetald semester registers no absence day, so the sent unpaid_leave row must not warn.
      expect(((given.result as { warnings?: string[] }).warnings ?? []).some((w) => w.includes('saknar registrerade dagar'))).toBe(false)
    }, 30_000)

    it('pays the semesterlön of the rörliga lönedelar it accrues, as an ordinary run does (sammalöneregeln, final pay)', async () => {
      // Employment ends in the period: an ordinary run pays this payslip's variable vacation pay now.
      const bo = employee(C, 'emp-bo', {
        first_name: 'Bo',
        monthly_salary: 30000,
        vacation_rule: 'sammaloneregeln',
        employment_end: '2026-09-30',
      })
      const SRE = `sre-${RUN}-emp-bo`
      const sent = [
        line(C, SRE, 'li-bo-base', { item_type: 'monthly_salary', description: 'Månadslön', amount: 30000 }),
        // overtime, not overtime_50: an ordinary run keeps it as sent too.
        line(C, SRE, 'li-bo-ot', { item_type: 'overtime', description: 'Övertid', quantity: 4, amount: 1200 }),
      ]
      const given = await calculated({ emp: bo, lines: sent, absences: [], workedDays: [], given: true })
      const ordinary = await calculated({ emp: bo, lines: sent, absences: [], workedDays: [], given: false })

      // Accounted accrued it from the sent övertid, so Accounted pays it: the other system does not send it.
      const payout = (out: typeof given) =>
        out.lines.filter((row) => row.calculation_source === VACATION_COMPENSATION_SOURCE).map((row) => row.amount)
      expect(payout(ordinary)).toHaveLength(1)
      expect(payout(given)).toEqual(payout(ordinary))
      expect(given.roster.gross_salary).toBe(ordinary.roster.gross_salary)
      expect(given.roster.gross_salary).toBe(roundOre(31200 + (payout(given)[0] as number)))

      // A second calculation replaces the row rather than adding another.
      const again = await calculated({ emp: bo, lines: sent, absences: [], workedDays: [], given: true }, given.db)
      expect(payout(again)).toEqual(payout(given))
    }, 30_000)
  })

  describe('semesterlön for rörliga lönedelar paid with the salary', () => {
    it('judges it against the variable pay alone, not the sent Grundlön', async () => {
      const bo = employee(C, 'emp-bo', { first_name: 'Bo', monthly_salary: 30000, vacation_rule: 'sammaloneregeln' })
      const SRE = `sre-${RUN}-emp-bo`
      const sent = [
        line(C, SRE, 'li-bo-base', { item_type: 'monthly_salary', description: 'Månadslön', amount: 30000 }),
        line(C, SRE, 'li-bo-ot', { item_type: 'overtime_50', description: 'Övertid 50 %', quantity: 4, amount: 2000 }),
        line(C, SRE, 'li-bo-sem', {
          item_type: 'semesterersattning',
          description: 'Semesterlön rörliga lönedelar',
          amount: 3000,
          is_vacation_basis: false,
          settles_variable_vacation_pay: true,
        }),
      ]
      const given = await calculate({ emp: bo, lines: sent, absences: [], workedDays: [], given: true })

      // 2 000 kr övertid earns far less than 3 000 kr semesterlön: refused as on an ordinary run.
      expect(given.result).toMatchObject({ ok: false, code: 'SALARY_RUN_VARIABLE_VACATION_PAY_WITH_SALARY_INVALID' })
      expect(writes(given.db)).toEqual([])
    }, 30_000)
  })

  describe('VAB past the 120 semesterlönegrundande days', () => {
    const anna = employee(C, 'emp-anna', { first_name: 'Anna', monthly_salary: 36000 })
    const SRE = `sre-${RUN}-emp-anna`
    // 118 VAB dates earlier in the year, then five in September: two within the cap, three past it.
    const earlier = absence(C, 'emp-anna', dates('2026-04-01', 118).map((d): [string, string, number] => [d, 'vab', 8]))
    const september = absence(C, 'emp-anna', dates('2026-09-14', 5).map((d): [string, string, number] => [d, 'vab', 8]))
    const vab = [...earlier, ...september]

    it('splits a sent VAB deduction at the cap as the register does, to the öre of the ordinary run', async () => {
      const ordinary = await calculated({
        emp: anna,
        lines: [line(C, SRE, 'li-base', { item_type: 'monthly_salary', description: 'Månadslön', amount: 36000 })],
        absences: vab,
        workedDays: [],
        given: false,
      })
      const derivedVab = ordinary.lines.filter((row) => row.item_type === 'vab')
      // The ordinary run split the deduction: part of it lowers the semesterunderlag.
      expect(derivedVab.some((row) => row.is_vacation_basis === true)).toBe(true)
      expect(derivedVab.some((row) => row.is_vacation_basis === false)).toBe(true)

      // The other system sends the deduction as one row, flagged by its type.
      const total = roundOre(derivedVab.reduce((sum, row) => sum + (row.amount as number), 0))
      const sent = [
        ...asGiven(ordinary.lines).filter((row) => row.item_type !== 'vab'),
        line(C, SRE, 'li-vab', { item_type: 'vab', description: 'VAB', amount: total, is_vacation_basis: false }),
      ]
      const given = await calculated({ emp: anna, lines: sent, absences: vab, workedDays: [], given: true })

      expect(pay(given.roster)).toEqual(pay(ordinary.roster))
      // The stored row is as sent: the split is the calculation's alone.
      expect(given.lines.filter((row) => row.item_type === 'vab')).toEqual([
        expect.objectContaining({ id: 'li-vab', amount: total, is_vacation_basis: false }),
      ])
    }, 30_000)
  })

  describe('a four-day week under the calendar-day leave convention', () => {
    const olle = employee(C, 'emp-olle', { first_name: 'Olle', monthly_salary: 32000, hours_per_week: 32, workdays_per_week: 4 })
    const SRE = `sre-${RUN}-emp-olle`
    const parental = absence(
      C,
      'emp-olle',
      [...dates('2026-09-14', 4), ...dates('2026-09-21', 4)].map((d): [string, string, number] => [d, 'parental', 8]),
    )
    const calendarPolicy = {
      company_settings: [
        { company_id: C, salary_net_rounding: false, salary_calculation_policy: { long_leave: 'calendar_after_five_workdays' } },
      ],
    }
    const sent = [
      line(C, SRE, 'li-base', { item_type: 'monthly_salary', description: 'Månadslön', amount: 32000 }),
      line(C, SRE, 'li-parental', { item_type: 'parental_leave', description: 'Föräldraledighet', amount: -5000, is_vacation_basis: false }),
    ]

    it('is refused on an ordinary run, which would price the leave per calendar day', async () => {
      const ordinary = await calculate({ emp: olle, lines: [sent[0]], absences: parental, workedDays: [], given: false, extra: calendarPolicy })
      expect(ordinary.result).toMatchObject({ ok: false })
      expect(JSON.stringify(ordinary.result)).toContain('Kalenderdagsavdrag kräver femdagarsvecka')
    }, 30_000)

    it('calculates on a given run, which prices no leave: the sent deduction is the pay', async () => {
      const given = await calculated({ emp: olle, lines: sent, absences: parental, workedDays: [], given: true, extra: calendarPolicy })
      expect(given.lines.map((row) => row.id).sort()).toEqual(['li-base', 'li-parental'])
      expect(given.roster.gross_salary).toBe(27000)
    }, 30_000)
  })
})
