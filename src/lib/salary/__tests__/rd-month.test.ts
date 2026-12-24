/**
 * The month's FoU-avdrag answers (lib/salary/rd-month.ts), the one service
 * behind the run page and gnubok_set_rd_deduction_month: what is refused, what
 * is written, and what the calculation warns about.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { rdDeductionSnapshot } from '../rd-deduction'
import {
  monthsWithoutRdHours,
  RdMonthAnswersSchema,
  rdMonthWarnings,
  setRdMonthAnswers,
  type RdMonthPayslip,
} from '../rd-month'
import {
  asksRdMonth,
  rdMonthAnswer,
  rdMonthCounts,
  rdMonthUnanswered,
  rdMonthWithoutAvdrag,
  type RdMonthAnswer,
} from '../rd-month-answers'

const COMPANY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const RUN_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const ANNA = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const BO = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'

const RUN = { id: RUN_ID, status: 'draft', period_year: 2026, period_month: 11, payment_date: '2026-12-23' }
const PAYSLIPS = [
  { id: 'sre-anna', employee_id: ANNA, rd_month: null, rd_month_period: null, employee: { first_name: 'Anna', last_name: 'Svensson' } },
  { id: 'sre-bo', employee_id: BO, rd_month: 'not_met', rd_month_period: '2026-12', employee: { first_name: 'Bo', last_name: 'Ek' } },
]

let mock: ReturnType<typeof createQueuedMockSupabase>
let supabase: SupabaseClient

beforeEach(() => {
  vi.clearAllMocks()
  mock = createQueuedMockSupabase()
  supabase = mock.supabase as unknown as SupabaseClient
})

const set = (
  answers: Array<{ employee_id: string; answer: RdMonthAnswer | null }>,
  extra: { dryRun?: boolean; month?: string } = {},
) => setRdMonthAnswers(supabase, { companyId: COMPANY_ID, userId: 'user-1', salaryRunId: RUN_ID, answers, ...extra })

const updates = () => mock.findCalls('salary_run_employees', 'update').map(([payload]) => payload)

describe('setRdMonthAnswers', () => {
  it('saves the changed answers with who and when, and clears their calculation', async () => {
    mock.enqueueMany([{ data: RUN }, { data: PAYSLIPS }, { data: null }])
    const result = await set([
      { employee_id: ANNA, answer: 'hours_met' },
      { employee_id: BO, answer: 'not_met' },
    ])
    expect(result).toEqual({
      ok: true,
      data: {
        salary_run_id: RUN_ID,
        // The payout month, not the month the pay was earned.
        month: '2026-12',
        answers: [
          { employee_id: ANNA, employee_name: 'Anna Svensson', previous: null, answer: 'hours_met' },
          { employee_id: BO, employee_name: 'Bo Ek', previous: 'not_met', answer: 'not_met' },
        ],
        needs_calculation: true,
      },
    })
    expect(updates()).toEqual([
      {
        rd_month: 'hours_met',
        // The month it is about, so it stops counting if the run moves.
        rd_month_period: '2026-12',
        rd_month_set_by: 'user-1',
        rd_month_set_at: expect.any(String),
        calculation_breakdown: null,
      },
    ])
    // Bo's answer was already there: his payslip keeps its calculation.
    expect(mock.findCalls('salary_run_employees', 'in')).toContainEqual(['id', ['sre-anna']])
  })

  it('takes an answer back, with its month and who gave it', async () => {
    mock.enqueueMany([{ data: RUN }, { data: [PAYSLIPS[1]] }, { data: null }])
    await set([{ employee_id: BO, answer: null }])
    expect(updates()).toEqual([
      { rd_month: null, rd_month_period: null, rd_month_set_by: null, rd_month_set_at: null, calculation_breakdown: null },
    ])
  })

  it('writes the same answer again when the one there is about another month', async () => {
    mock.enqueueMany([{ data: RUN }, { data: [{ ...PAYSLIPS[1], rd_month_period: '2026-11' }] }, { data: null }])
    expect(await set([{ employee_id: BO, answer: 'not_met' }])).toMatchObject({
      ok: true,
      data: { answers: [{ previous: null, answer: 'not_met' }], needs_calculation: true },
    })
    expect(updates()).toMatchObject([{ rd_month: 'not_met', rd_month_period: '2026-12' }])
  })

  it('writes nothing on a dry run or when nothing changed', async () => {
    mock.enqueueMany([{ data: RUN }, { data: PAYSLIPS }])
    expect(await set([{ employee_id: ANNA, answer: 'hours_met' }], { dryRun: true })).toMatchObject({
      ok: true,
      data: { needs_calculation: true },
    })
    mock.enqueueMany([{ data: RUN }, { data: PAYSLIPS }])
    expect(await set([{ employee_id: BO, answer: 'not_met' }])).toMatchObject({ ok: true, data: { needs_calculation: false } })
    expect(updates()).toEqual([])
  })

  it.each(['approved', 'paid', 'booked', 'corrected'])('refuses a run that is %s', async (status) => {
    mock.enqueueMany([{ data: { ...RUN, status } }])
    expect(await set([{ employee_id: ANNA, answer: 'hours_met' }])).toEqual({
      ok: false,
      code: 'SALARY_RUN_RD_MONTH_NOT_OPEN',
      details: { current_status: status },
    })
    expect(updates()).toEqual([])
  })

  it('refuses when the run was approved while the answer was saved', async () => {
    mock.enqueueMany([
      { data: RUN },
      { data: PAYSLIPS },
      { error: { code: 'PT409', message: 'SALARY_RUN_NOT_OPEN', hint: 'approved' } },
    ])
    expect(await set([{ employee_id: ANNA, answer: 'hours_met' }])).toMatchObject({
      ok: false,
      code: 'SALARY_RUN_RD_MONTH_NOT_OPEN',
      details: { current_status: 'approved' },
    })
  })

  it('refuses an answer about another month than the run is paid out in', async () => {
    mock.enqueueMany([{ data: RUN }])
    expect(await set([{ employee_id: ANNA, answer: 'hours_met' }], { month: '2026-11' })).toEqual({
      ok: false,
      code: 'SALARY_RUN_RD_MONTH_MOVED',
      details: { answered_month: '2026-11', current_month: '2026-12' },
    })
  })

  it('refuses an unknown run, and an employee not on it before anything is written', async () => {
    mock.enqueueMany([{ data: null }])
    expect(await set([{ employee_id: ANNA, answer: 'hours_met' }])).toEqual({ ok: false, code: 'SALARY_RUN_NOT_FOUND' })
    mock.enqueueMany([{ data: RUN }, { data: [PAYSLIPS[0]] }])
    expect(
      await set([
        { employee_id: ANNA, answer: 'hours_met' },
        { employee_id: BO, answer: 'hours_met' },
      ]),
    ).toEqual({ ok: false, code: 'SALARY_RUN_EMPLOYEE_NOT_FOUND', details: { employee_ids: [BO] } })
    expect(updates()).toEqual([])
  })
})

describe('the schema', () => {
  it('takes one answer per employee, of the three or null', () => {
    const ok = (answers: unknown) => RdMonthAnswersSchema.safeParse({ answers }).success
    expect(ok([{ employee_id: ANNA, answer: 'hours_met' }, { employee_id: BO, answer: null }])).toBe(true)
    expect(ok([])).toBe(false)
    expect(ok([{ employee_id: ANNA, answer: 'yes' }])).toBe(false)
    expect(ok([{ employee_id: ANNA, answer: 'hours_met' }, { employee_id: ANNA, answer: 'not_met' }])).toBe(false)
  })
})

describe('who is asked and who counts', () => {
  const MONTH = '2026-12'

  it('asks the ticked, and anybody already answered for', () => {
    expect(asksRdMonth({ employee: { rd_deduction: true } }, MONTH)).toBe(true)
    expect(asksRdMonth({ rd_month: 'not_met', rd_month_period: MONTH, employee: { rd_deduction: false } }, MONTH)).toBe(true)
    expect(asksRdMonth({ rd_month: null, employee: {} }, MONTH)).toBe(false)
  })

  it('takes an answer for the month it is about and no other', () => {
    const answered = { rd_month: 'hours_met', rd_month_period: MONTH, employee: { rd_deduction: true } }
    expect(rdMonthAnswer(answered, MONTH)).toBe('hours_met')
    expect(rdMonthUnanswered(answered, MONTH)).toBe(false)
    // The run was moved to January, also in the moment the answer was saved.
    expect(rdMonthAnswer(answered, '2027-01')).toBeNull()
    expect(rdMonthUnanswered(answered, '2027-01')).toBe(true)
    // Not ticked any more: nothing is asked about the new month.
    expect(asksRdMonth({ ...answered, employee: { rd_deduction: false } }, '2027-01')).toBe(false)
    // An answer that cannot say its month is no answer.
    expect(rdMonthAnswer({ rd_month: 'hours_met' }, MONTH)).toBeNull()
  })

  it('counts only a confirmed month', () => {
    expect(['hours_met', 'four_months_before', 'not_met', null, undefined].map(rdMonthCounts)).toEqual([true, true, false, false, false])
  })
})

describe('monthsWithoutRdHours', () => {
  it('names the months of the four before that did not meet the hours themselves', async () => {
    mock.enqueueMany([
      {
        data: ['2025-09-25', '2025-10-24', '2025-12-23'].map((payment_date) => ({
          payment_date,
          rows: [{ employee_id: ANNA, rd_month: 'hours_met', rd_month_period: payment_date.slice(0, 7) }],
        })),
      },
    ])
    const result = await monthsWithoutRdHours(supabase, COMPANY_ID, '2026-01-23', [ANNA, BO])
    if (!result.ok) throw new Error('expected months')
    expect(result.months.get(ANNA)).toEqual(['2025-11'])
    expect(result.months.get(BO)).toEqual(['2025-09', '2025-10', '2025-11', '2025-12'])
    expect(mock.findCalls('salary_runs', 'gte')).toEqual([['payment_date', '2025-09-01']])
    expect(mock.findCalls('salary_runs', 'lte')).toEqual([['payment_date', '2025-12-31']])
  })

  it('asks for hours_met only: a month that used the exception is not one of the four (never two in a row)', async () => {
    mock.enqueueMany([{ data: [] }])
    await monthsWithoutRdHours(supabase, COMPANY_ID, '2026-01-23', [ANNA])
    expect(mock.findCalls('salary_runs', 'eq')).toEqual([['company_id', COMPANY_ID], ['rows.rd_month', 'hours_met']])
    expect(mock.findCalls('salary_runs', 'select')[0][0]).toContain('salary_run_employees!inner')
  })

  it('leaves out an answer about another month than its run was paid out in', async () => {
    mock.enqueueMany([
      { data: [{ payment_date: '2025-12-23', rows: [{ employee_id: ANNA, rd_month: 'hours_met', rd_month_period: '2025-11' }] }] },
    ])
    const result = await monthsWithoutRdHours(supabase, COMPANY_ID, '2026-01-23', [ANNA])
    if (!result.ok) throw new Error('expected months')
    expect(result.months.get(ANNA)).toEqual(['2025-09', '2025-10', '2025-11', '2025-12'])
  })

  it('reads nothing when nobody relies on it, and says when the read failed', async () => {
    expect(await monthsWithoutRdHours(supabase, COMPANY_ID, '2026-01-23', [])).toEqual({ ok: true, months: new Map() })
    mock.enqueueMany([{ error: { message: 'down' } }])
    expect(await monthsWithoutRdHours(supabase, COMPANY_ID, '2026-01-23', [ANNA])).toMatchObject({ ok: false })
  })
})

describe('rdMonthWithoutAvdrag', () => {
  const RATES = { avgifterTotal: 0.3142, avgifterAlderspension: 0.1021 }
  type Row = RdMonthPayslip & { avgifter_amount_override?: number | null }
  const answered = (employee_id: string | null, rd_month: string | null, over: Partial<Row> = {}): Row => ({
    employee_id,
    rd_month,
    rd_month_period: '2026-12',
    avgifter_basis: 40000,
    avgifter_rate: 0.3142,
    avgifter_category: 'standard',
    ...over,
  })
  const PENSION_ONLY = { avgifter_rate: 0.1021, avgifter_category: 'reduced_65plus' }
  const without = (rows: Row[], counted = rows.flatMap((row) => row.employee_id ?? [])) =>
    rdMonthWithoutAvdrag(rows, '2026-12', { ...RATES, ...rdDeductionSnapshot('2026-12-23', counted) }).map(
      ({ row, adjusted }) => `${row.employee_id}${adjusted ? ' adjusted' : ''}`,
    )

  it('is the confirmed months without an avdrag, and only those', () => {
    expect(
      without([
        answered('a', 'hours_met'),
        answered('b', 'hours_met', PENSION_ONLY),
        answered('c', 'four_months_before', { avgifter_basis: 0 }),
        answered('d', 'not_met', PENSION_ONLY),
        answered('e', null, PENSION_ONLY),
        // About another month: that is an unanswered month, not a refused one.
        answered('f', 'hours_met', { ...PENSION_ONLY, rd_month_period: '2026-11' }),
        answered(null, 'hours_met', PENSION_ONLY),
      ]),
    ).toEqual(['b', 'c'])
  })

  it('blames the adjusted avgift only when the avdrag is made without it', () => {
    const adjusted = { avgifter_amount_override: 2000 }
    expect(
      without([
        answered('a', 'hours_met', adjusted),
        answered('b', 'hours_met', { ...PENSION_ONLY, ...adjusted }),
        answered('c', 'hours_met', { ...adjusted, avgifter_basis: 0 }),
        answered('d', 'hours_met', { ...adjusted, employee: { f_skatt_status: 'f_skatt' } }),
      ]),
    ).toEqual(['a adjusted', 'b', 'c', 'd'])
  })

  it('says nothing about a payslip calculated after the snapshot was read', () => {
    const rows = [answered('a', 'hours_met'), answered('b', 'hours_met', PENSION_ONLY)]
    expect(without(rows, ['a'])).toEqual([])
    expect(without(rows, [])).toEqual([])
    expect(rdMonthWithoutAvdrag(rows, '2026-12', null)).toEqual([])
  })
})

describe('rdMonthWarnings', () => {
  const PARAMS = { avgifterTotal: 0.3142, avgifterAlderspension: 0.1021, avgifterYouthRate: 0.2081, avgifterYouthSalaryCap: 25000 }
  const payslip = (id: string, rd_month: string | null, over: Partial<RdMonthPayslip> = {}): RdMonthPayslip => ({
    employee_id: id,
    rd_month,
    rd_month_period: rd_month && '2026-12',
    avgifter_basis: 40000,
    avgifter_rate: 0.3142,
    avgifter_category: 'standard',
    employee: { first_name: id, last_name: 'Test', rd_deduction: true, f_skatt_status: 'a_skatt' },
    ...over,
  })
  const warn = (rows: RdMonthPayslip[], missing = new Map<string, string[]>()) =>
    rdMonthWarnings(
      rows,
      '2026-12',
      { ...PARAMS, ...rdDeductionSnapshot('2026-12-23', rows.filter((r) => rdMonthCounts(r.rd_month)).map((r) => r.employee_id!)) },
      missing,
    )

  it('is silent when every month is answered and the avdrag is made', () => {
    expect(warn([payslip('a', 'hours_met'), payslip('b', 'not_met')])).toEqual([])
    expect(warn([payslip('a', null, { employee: { first_name: 'a', rd_deduction: false } })])).toEqual([])
  })

  it('names those nobody answered for', () => {
    const [warning, ...rest] = warn([payslip('a', null), payslip('b', 'hours_met')])
    expect(rest).toEqual([])
    expect(warning.sv).toContain('FoU-avdrag görs inte för a Test: ingen har svarat')
    expect(warning.en).toContain('No R&D deduction is made for a Test')
  })

  it('names those confirmed whom the law leaves out', () => {
    const [warning] = warn([payslip('a', 'hours_met', { avgifter_category: 'reduced_65plus', avgifter_rate: 0.1021 })])
    expect(warning.sv).toContain('FoU-avdrag kan inte göras för a Test')
  })

  it('names the months missing behind the four month rule, and only for that answer', () => {
    const missing = new Map([['a', ['2026-09']], ['b', ['2026-09']]])
    const warnings = warn([payslip('a', 'four_months_before'), payslip('b', 'hours_met')], missing)
    expect(warnings).toHaveLength(1)
    expect(warnings[0].sv).toContain('saknas det för 2026-09')
    expect(warn([payslip('a', 'four_months_before')], new Map([['a', []]]))).toEqual([])
  })

  it('warns when youth pay takes ruta 470 above the full-rate pay (B_001)', () => {
    const [warning] = warn([payslip('a', 'hours_met', { avgifter_category: 'youth', avgifter_rate: 0.2081 })])
    expect(warning.sv).toContain('ruta 470')
    // A colleague at the full rate leaves room for it.
    expect(
      warn([payslip('a', 'hours_met', { avgifter_category: 'youth', avgifter_rate: 0.2081 }), payslip('b', 'not_met')]),
    ).toEqual([])
  })
})
