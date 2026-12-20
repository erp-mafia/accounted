/**
 * Unit tests for lib/salary/register-locks.ts: which salary run reads a
 * register day, whether a write may touch it, and where a late day goes.
 *
 * The rule: a row is read by the run it is carried to (carried_to_run_id)
 * or else by the run whose deviation window holds its date. A run in review,
 * approved, paid or booked locks what it reads; draft runs and corrected
 * originals never lock. A new day on a date a paid, booked or declared run
 * read is a late day: written only with carried_to_run_id naming the next
 * run that is neither paid nor declared, a draft with the employee on it.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createQueuedMockSupabase } from '@/tests/helpers'
import {
  REGISTER_LOCKING_RUN_STATUSES,
  checkRegisterRangeDelete,
  planRegisterUpsert,
  registerRefusalMessageSv,
} from '@/lib/salary/register-locks'

/** The rollout as the environment had it, restored after each test that sets it. */
const rolloutBefore = process.env.SALARY_EXTRA_RUNS_COMPANY_IDS

const COMPANY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const EMPLOYEE_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'

type Run = {
  id: string
  status: string
  period_year: number
  period_month: number
  deviation_period_start: string | null
  deviation_period_end: string | null
  agi_submitted_at: string | null
  corrects_run_id: string | null
}

function run(overrides: Partial<Run> & Pick<Run, 'id' | 'status' | 'period_year' | 'period_month'>): Run {
  return {
    deviation_period_start: null,
    deviation_period_end: null,
    agi_submitted_at: null,
    corrects_run_id: null,
    ...overrides,
  }
}

/** September pay month, calculated, created before the window columns existed. */
const REVIEW_LEGACY_SEPTEMBER = run({ id: 'run-sep', status: 'review', period_year: 2026, period_month: 9 })

/** October pay month, booked, reading September ("previous_month"). */
const BOOKED_OCTOBER_READS_SEPTEMBER = run({
  id: 'run-oct',
  status: 'booked',
  period_year: 2026,
  period_month: 10,
  deviation_period_start: '2026-09-01',
  deviation_period_end: '2026-09-30',
})

/** October, booked, reading October. */
const BOOKED_OCTOBER = run({
  id: 'run-oct',
  status: 'booked',
  period_year: 2026,
  period_month: 10,
  deviation_period_start: '2026-10-01',
  deviation_period_end: '2026-10-31',
})

/** November, a draft, reading November: the next run after October. */
const DRAFT_NOVEMBER = run({
  id: 'run-nov',
  status: 'draft',
  period_year: 2026,
  period_month: 11,
  deviation_period_start: '2026-11-01',
  deviation_period_end: '2026-11-30',
})

/** December, a draft. */
const DRAFT_DECEMBER = run({
  id: 'run-dec',
  status: 'draft',
  period_year: 2026,
  period_month: 12,
  deviation_period_start: '2026-12-01',
  deviation_period_end: '2026-12-31',
})

/** September, a draft: earlier than the October days. */
const DRAFT_SEPTEMBER = run({
  id: 'run-sep-draft',
  status: 'draft',
  period_year: 2026,
  period_month: 9,
  deviation_period_start: '2026-09-01',
  deviation_period_end: '2026-09-30',
})

/**
 * The employee's payslips the lock reads in one query, on the runs that could
 * take late days and on the runs that read them: [run id, pay type].
 */
function payslips(...rows: Array<[string, string?]>) {
  return {
    data: rows.map(([salary_run_id, salary_type = 'monthly']) => ({ salary_run_id, salary_type, employee: { salary_type } })),
  }
}

/** A paid run's payslip carrying a deduction typed by hand: what a correction may replace. */
const HAND_DEDUCTION = {
  data: {
    id: 'sre-paid',
    line_items: [{ item_type: 'gross_deduction_other', amount: -6000, source_benefit_id: null, source_recurring_line_id: null }],
  },
}

let mock: ReturnType<typeof createQueuedMockSupabase>
let supabase: SupabaseClient

const fromCalls = () =>
  (mock.supabase.from as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0])

beforeEach(() => {
  vi.clearAllMocks()
  mock = createQueuedMockSupabase()
  supabase = mock.supabase as unknown as SupabaseClient
})

function upsert(
  dates: string[],
  opts: { carriedToRunId?: string; kind?: 'absence' | 'worked'; absenceType?: string } = {},
) {
  return planRegisterUpsert(supabase, COMPANY_ID, {
    kind: opts.kind ?? 'absence',
    employeeId: EMPLOYEE_ID,
    dates,
    absenceType: opts.kind === 'worked' ? undefined : (opts.absenceType ?? 'parental'),
    carriedToRunId: opts.carriedToRunId,
  })
}

function carriedTo(result: Awaited<ReturnType<typeof upsert>>): Record<string, string | null> | false {
  return result.ok && Object.fromEntries(result.plan.carriedTo)
}

describe('draftReaderRunIds: the drafts whose approval would lock the days', () => {
  const draftReaders = async (dates: string[], carriedToRunId?: string) => {
    const result = await upsert(dates, { carriedToRunId })
    return result.ok && result.plan.draftReaderRunIds
  }

  it('names the draft whose window holds a new day, and no other draft', async () => {
    mock.enqueue({ data: [DRAFT_NOVEMBER, DRAFT_DECEMBER] })
    mock.enqueue({ data: [] })
    expect(await draftReaders(['2026-11-10'])).toEqual(['run-nov'])
  })

  it('names every draft a range reaches', async () => {
    mock.enqueue({ data: [DRAFT_NOVEMBER, DRAFT_DECEMBER] })
    mock.enqueue({ data: [] })
    expect(await draftReaders(['2026-11-30', '2026-12-01'])).toEqual(['run-nov', 'run-dec'])
  })

  it('names none for a day no run reads yet', async () => {
    mock.enqueue({ data: [DRAFT_NOVEMBER] })
    mock.enqueue({ data: [] })
    expect(await draftReaders(['2026-12-10'])).toEqual([])
  })

  it('names the draft a late day is carried to, whose window does not hold it', async () => {
    mock.enqueue({ data: [BOOKED_OCTOBER, DRAFT_NOVEMBER, DRAFT_DECEMBER] })
    mock.enqueue({ data: [] })
    mock.enqueue(payslips(['run-nov'], ['run-oct']))
    expect(await draftReaders(['2026-10-19'], 'run-nov')).toEqual(['run-nov'])
  })

  it('names the draft a registered day is already carried to', async () => {
    mock.enqueue({ data: [BOOKED_OCTOBER, DRAFT_NOVEMBER, DRAFT_DECEMBER] })
    mock.enqueue({ data: [{ absence_date: '2026-10-19', carried_to_run_id: 'run-dec' }] })
    expect(await draftReaders(['2026-10-19'])).toEqual(['run-dec'])
  })
})

describe('planRegisterUpsert: the window locks', () => {
  it('never queries for an empty date list', async () => {
    const result = await upsert([])
    expect(result).toEqual({ ok: true, plan: { carriedTo: new Map(), carriedReaderRunIds: [], draftReaderRunIds: [] } })
    expect(fromCalls()).toEqual([])
  })

  it('reads every run of the company and the days already registered on the key, literal selects', async () => {
    mock.enqueue({ data: [] })
    mock.enqueue({ data: [] })
    await upsert(['2026-09-15'])

    expect(fromCalls()).toEqual(['salary_runs', 'salary_absence_days'])
    expect(REGISTER_LOCKING_RUN_STATUSES).toEqual(['review', 'approved', 'paid', 'booked'])
    expect(mock.findCalls('salary_runs', 'eq')).toEqual([['company_id', COMPANY_ID]])
    const selected = mock.findCall('salary_runs', 'select')?.[0] as string
    for (const column of [
      'id',
      'status',
      'period_year',
      'period_month',
      'deviation_period_start',
      'deviation_period_end',
      'agi_submitted_at',
      'corrects_run_id',
    ]) {
      expect(selected).toContain(column)
    }
    expect(mock.findCall('salary_absence_days', 'select')).toEqual(['absence_date, carried_to_run_id'])
    expect(mock.findCalls('salary_absence_days', 'eq')).toEqual([
      ['company_id', COMPANY_ID],
      ['employee_id', EMPLOYEE_ID],
      ['absence_type', 'parental'],
    ])
    expect(mock.findCall('salary_absence_days', 'in')).toEqual(['absence_date', ['2026-09-15']])
  })

  it('writes a day no locking run reads plainly, draft runs included', async () => {
    mock.enqueue({ data: [{ ...REVIEW_LEGACY_SEPTEMBER, status: 'draft' }] })
    mock.enqueue({ data: [] })
    const result = await upsert(['2026-09-15', '2026-09-16'])
    expect(carriedTo(result)).toEqual({ '2026-09-15': null, '2026-09-16': null })
  })

  it('a review run with a legacy NULL window locks its pay month: revert it', async () => {
    mock.enqueue({ data: [REVIEW_LEGACY_SEPTEMBER] })
    mock.enqueue({ data: [] })
    const result = await upsert(['2026-08-31', '2026-09-01', '2026-09-30', '2026-10-01'])
    expect(result).toEqual({
      ok: false,
      code: 'SALARY_REGISTER_DATES_LOCKED_BY_RUN',
      details: {
        salary_run_id: 'run-sep',
        status: 'review',
        period_year: 2026,
        period_month: 9,
        deviation_period_start: '2026-09-01',
        deviation_period_end: '2026-09-30',
        locked_dates: ['2026-09-01', '2026-09-30'],
        settled: false,
        reason: 'run_not_settled',
      },
    })
  })

  it('a booked run with a stored previous-month window holds those dates and not its pay month', async () => {
    mock.enqueue({ data: [BOOKED_OCTOBER_READS_SEPTEMBER] })
    mock.enqueue({ data: [] })
    const september = await upsert(['2026-09-10', '2026-10-10'])
    expect(september).toMatchObject({
      ok: false,
      details: { salary_run_id: 'run-oct', locked_dates: ['2026-09-10'], reason: 'late_day_needs_later_run' },
    })
  })

  it('a later run named does not let a day past a run in review: that run is reverted', async () => {
    mock.enqueue({ data: [REVIEW_LEGACY_SEPTEMBER, DRAFT_NOVEMBER] })
    mock.enqueue({ data: [] })
    const result = await upsert(['2026-09-15'], { carriedToRunId: 'run-nov' })
    expect(result).toMatchObject({ ok: false, details: { reason: 'run_not_settled', salary_run_id: 'run-sep' } })
  })

  it('a corrected original makes a new day in its window late; the days already there are its correction\'s', async () => {
    const runs = [
      { ...REVIEW_LEGACY_SEPTEMBER, id: 'run-sep-original', status: 'corrected' },
      { ...REVIEW_LEGACY_SEPTEMBER, id: 'run-sep-correction', status: 'review', corrects_run_id: 'run-sep-original' },
    ]
    mock.enqueue({ data: runs })
    mock.enqueue({ data: [] })
    mock.enqueue({ data: [{ salary_run_id: 'run-sep-original' }] }) // the original paid the employee
    const result = await upsert(['2026-09-15'])
    expect(result).toMatchObject({
      ok: false,
      details: { salary_run_id: 'run-sep-original', status: 'corrected', settled: true, reason: 'late_day_needs_later_run' },
    })
    expect(mock.findCalls('salary_run_employees', 'in')[0]).toEqual(['salary_run_id', ['run-sep-original']])

    mock.enqueue({ data: runs })
    mock.enqueue({ data: [{ absence_date: '2026-09-15', carried_to_run_id: null }] })
    const existing = await upsert(['2026-09-15'])
    expect(existing).toMatchObject({ ok: false, details: { salary_run_id: 'run-sep-correction', reason: 'run_not_settled' } })

    mock.enqueue({ data: [runs[0]] })
    mock.enqueue({ data: [] })
    mock.enqueue({ data: [{ salary_run_id: 'run-sep-original' }] })
    const onlyOriginal = await upsert(['2026-09-15'])
    expect(onlyOriginal).toMatchObject({ ok: false, details: { reason: 'late_day_needs_later_run' } })
  })

  it('an employee the corrected original never paid has a new day in its window read by the correction, as before', async () => {
    const original = { ...DRAFT_NOVEMBER, status: 'corrected' }
    const correction = { ...DRAFT_NOVEMBER, id: 'run-nov-correction', corrects_run_id: 'run-nov' }
    mock.enqueue({ data: [original, correction, DRAFT_DECEMBER] })
    mock.enqueue({ data: [] })
    mock.enqueue({ data: [] }) // no payslip on the corrected November: added to the correction
    const draft = await upsert(['2026-11-10'], { absenceType: 'vab' })
    expect(carriedTo(draft)).toEqual({ '2026-11-10': null })

    mock.enqueue({ data: [original, { ...correction, status: 'review' }, DRAFT_DECEMBER] })
    mock.enqueue({ data: [] })
    mock.enqueue({ data: [] })
    const review = await upsert(['2026-11-10'], { absenceType: 'vab' })
    expect(review).toMatchObject({ ok: false, details: { salary_run_id: 'run-nov-correction', reason: 'run_not_settled' } })
  })

  it('reads the payslips of every version in a chain of corrections and decides by the last that paid', async () => {
    mock.enqueue({
      data: [
        { ...DRAFT_NOVEMBER, status: 'corrected' },
        { ...DRAFT_NOVEMBER, id: 'run-nov-c1', status: 'corrected', corrects_run_id: 'run-nov' },
        { ...DRAFT_NOVEMBER, id: 'run-nov-c2', corrects_run_id: 'run-nov-c1' },
        DRAFT_DECEMBER,
      ],
    })
    mock.enqueue({ data: [] })
    mock.enqueue({ data: [{ salary_run_id: 'run-nov' }, { salary_run_id: 'run-nov-c1' }] })
    const result = await upsert(['2026-11-10'])
    expect(result).toMatchObject({ ok: false, details: { salary_run_id: 'run-nov-c1', reason: 'late_day_needs_later_run' } })
    expect(mock.findCalls('salary_run_employees', 'in')[0]).toEqual(['salary_run_id', ['run-nov', 'run-nov-c1']])
  })

  it('counts an employee paid by any version of the period: paid by the original, left off the first correction', async () => {
    mock.enqueue({
      data: [
        { ...DRAFT_NOVEMBER, status: 'corrected' },
        { ...DRAFT_NOVEMBER, id: 'run-nov-c1', status: 'corrected', corrects_run_id: 'run-nov' },
        { ...DRAFT_NOVEMBER, id: 'run-nov-c2', corrects_run_id: 'run-nov-c1' },
        DRAFT_DECEMBER,
      ],
    })
    mock.enqueue({ data: [] })
    mock.enqueue({ data: [{ salary_run_id: 'run-nov' }] })
    const result = await upsert(['2026-11-10'])
    expect(result).toMatchObject({ ok: false, details: { salary_run_id: 'run-nov', reason: 'late_day_needs_later_run' } })
  })

  it('surfaces a failed read of the corrected run\'s payslips as INTERNAL_ERROR', async () => {
    mock.enqueue({ data: [{ ...DRAFT_NOVEMBER, status: 'corrected' }] })
    mock.enqueue({ data: [] })
    mock.enqueue({ data: null, error: { message: 'boom' } })
    const result = await upsert(['2026-11-10'])
    expect(result).toEqual({ ok: false, code: 'INTERNAL_ERROR', details: { message: 'boom' } })
  })

  it('names the earliest run when several read the dates', async () => {
    mock.enqueue({ data: [BOOKED_OCTOBER_READS_SEPTEMBER, REVIEW_LEGACY_SEPTEMBER] })
    mock.enqueue({ data: [] })
    const result = await upsert(['2026-09-15'])
    expect(result).toMatchObject({ ok: false, details: { salary_run_id: 'run-sep' } })
  })

  it('surfaces a run lookup failure as INTERNAL_ERROR instead of allowing the write', async () => {
    mock.enqueue({ data: null, error: { message: 'boom' } })
    const result = await upsert(['2026-09-15'])
    expect(result).toEqual({ ok: false, code: 'INTERNAL_ERROR', details: { message: 'boom' } })
  })

  it('surfaces a register lookup failure as INTERNAL_ERROR', async () => {
    mock.enqueue({ data: [] })
    mock.enqueue({ data: null, error: { message: 'boom' } })
    const result = await upsert(['2026-09-15'])
    expect(result).toEqual({ ok: false, code: 'INTERNAL_ERROR', details: { message: 'boom' } })
  })
})

describe('planRegisterUpsert: late days', () => {
  it('refuses a new day on a date a booked run read and names the run it goes to', async () => {
    mock.enqueue({ data: [BOOKED_OCTOBER, DRAFT_NOVEMBER, DRAFT_DECEMBER] })
    mock.enqueue({ data: [] })
    const result = await upsert(['2026-10-19', '2026-10-20'])
    expect(result).toEqual({
      ok: false,
      code: 'SALARY_REGISTER_DATES_LOCKED_BY_RUN',
      details: {
        salary_run_id: 'run-oct',
        status: 'booked',
        period_year: 2026,
        period_month: 10,
        deviation_period_start: '2026-10-01',
        deviation_period_end: '2026-10-31',
        locked_dates: ['2026-10-19', '2026-10-20'],
        settled: true,
        reason: 'late_day_needs_later_run',
        later_salary_run: { salary_run_id: 'run-nov', status: 'draft', period_year: 2026, period_month: 11 },
      },
    })
  })

  it('a run with its AGI filed is settled even before it is paid', async () => {
    mock.enqueue({
      data: [{ ...BOOKED_OCTOBER, status: 'approved', agi_submitted_at: '2026-11-09T16:33:59Z' }, DRAFT_NOVEMBER],
    })
    mock.enqueue({ data: [] })
    const result = await upsert(['2026-10-19'])
    expect(result).toMatchObject({ ok: false, details: { settled: true, reason: 'late_day_needs_later_run' } })
  })

  it('names no later run when the company has none yet', async () => {
    mock.enqueue({ data: [BOOKED_OCTOBER] })
    mock.enqueue({ data: [] })
    const result = await upsert(['2026-10-19'])
    expect(result).toMatchObject({ ok: false, details: { later_salary_run: null } })
  })

  it('carries the late days to the next draft run with the employee on it', async () => {
    mock.enqueue({ data: [BOOKED_OCTOBER, DRAFT_NOVEMBER] })
    mock.enqueue({ data: [] })
    mock.enqueue(payslips(['run-nov'], ['run-oct']))
    mock.enqueue({ data: { salary_calculation_policy: {} } })
    const result = await upsert(['2026-10-19', '2026-10-20', '2026-11-02'], { carriedToRunId: 'run-nov' })
    expect(carriedTo(result)).toEqual({
      '2026-10-19': 'run-nov',
      '2026-10-20': 'run-nov',
      // November's own day is read by November's window: no carry.
      '2026-11-02': null,
    })
    expect(result.ok && result.plan.carriedReaderRunIds).toEqual(['run-nov'])
    // One read: the payslips on the runs that could take the days and on the run that read them.
    expect(mock.findCalls('salary_run_employees', 'eq')).toEqual([
      ['company_id', COMPANY_ID],
      ['employee_id', EMPLOYEE_ID],
    ])
    expect(mock.findCalls('salary_run_employees', 'in')).toEqual([['salary_run_id', ['run-nov', 'run-oct']]])
    expect(mock.findCall('salary_run_employees', 'select')).toEqual(['salary_run_id, salary_type, employee:employees(salary_type)'])
  })

  it('ignores the later run for days that are not late', async () => {
    mock.enqueue({ data: [DRAFT_NOVEMBER] })
    mock.enqueue({ data: [] })
    const result = await upsert(['2026-11-02'], { carriedToRunId: 'run-dec' })
    expect(carriedTo(result)).toEqual({ '2026-11-02': null })
    expect(fromCalls()).toEqual(['salary_runs', 'salary_absence_days'])
  })

  it("carries to a correction draft named for it while the period's AGI is not at Skatteverket", async () => {
    const runs = [
      BOOKED_OCTOBER,
      { ...DRAFT_NOVEMBER, status: 'corrected' },
      { ...DRAFT_NOVEMBER, id: 'run-nov-correction', corrects_run_id: 'run-nov' },
      DRAFT_DECEMBER,
    ]
    mock.enqueue({ data: runs })
    mock.enqueue({ data: [] })
    mock.enqueue(payslips(['run-nov-correction'], ['run-dec'], ['run-oct']))
    mock.enqueue({ data: { status: 'generated' } }) // the period's declaration
    mock.enqueue({ data: [{ is_completed: false }] }) // its AGI deadline
    mock.enqueue(HAND_DEDUCTION) // the paid November's payslip
    mock.enqueue({ data: { salary_calculation_policy: {} } })
    const result = await upsert(['2026-10-19'], { carriedToRunId: 'run-nov-correction' })
    expect(carriedTo(result)).toEqual({ '2026-10-19': 'run-nov-correction' })
    expect(mock.findCalls('salary_run_employees', 'eq').slice(2)).toEqual([
      ['company_id', COMPANY_ID],
      ['salary_run_id', 'run-nov'],
      ['employee_id', EMPLOYEE_ID],
    ])
    expect(mock.findCalls('agi_declarations', 'eq')).toEqual([
      ['company_id', COMPANY_ID],
      ['period_year', 2026],
      ['period_month', 11],
    ])
    expect(mock.findCalls('deadlines', 'eq')).toEqual([
      ['company_id', COMPANY_ID],
      ['tax_deadline_type', 'arbetsgivardeklaration'],
      ['tax_period', '2026-11'],
    ])

    // Never the default: unnamed, the days go to the next ordinary run.
    mock.enqueue({ data: runs })
    mock.enqueue({ data: [] })
    mock.enqueue(payslips(['run-nov-correction'], ['run-dec']))
    const unnamed = await upsert(['2026-10-19'])
    expect(unnamed).toMatchObject({ ok: false, details: { later_salary_run: { salary_run_id: 'run-dec' } } })
  })

  it.each([
    ['no hand-typed line at all', { data: { id: 'sre-paid', line_items: [] } }],
    [
      'only a recurring deduction',
      {
        data: {
          id: 'sre-paid',
          line_items: [{ item_type: 'gross_deduction_other', amount: -500, source_benefit_id: null, source_recurring_line_id: 'rec-1' }],
        },
      },
    ],
    ['a positive correction', { data: { id: 'sre-paid', line_items: [{ item_type: 'correction', amount: 500 }] } }],
    ['no payslip on the paid run', { data: null }],
  ])("refuses a correction draft when the paid run it replaces has %s for the employee", async (_label, paidSlip) => {
    mock.enqueue({
      data: [
        BOOKED_OCTOBER,
        { ...DRAFT_NOVEMBER, status: 'corrected' },
        { ...DRAFT_NOVEMBER, id: 'run-nov-correction', corrects_run_id: 'run-nov' },
        DRAFT_DECEMBER,
      ],
    })
    mock.enqueue({ data: [] })
    mock.enqueue(payslips(['run-nov-correction'], ['run-dec'], ['run-oct']))
    mock.enqueue({ data: null })
    mock.enqueue({ data: [] })
    mock.enqueue(paidSlip)
    const result = await upsert(['2026-10-19'], { carriedToRunId: 'run-nov-correction' })
    expect(result).toMatchObject({
      ok: false,
      code: 'SALARY_REGISTER_LATE_DAY_REFUSED',
      details: { reason: 'correction_without_hand_deduction', later_salary_run: { salary_run_id: 'run-dec' } },
    })
  })

  it('takes a negative Korrigering as the hand-typed line, and never late hours into a correction', async () => {
    const runs = [
      BOOKED_OCTOBER,
      { ...DRAFT_NOVEMBER, status: 'corrected' },
      { ...DRAFT_NOVEMBER, id: 'run-nov-correction', corrects_run_id: 'run-nov' },
      DRAFT_DECEMBER,
    ]
    mock.enqueue({ data: runs })
    mock.enqueue({ data: [] })
    mock.enqueue(payslips(['run-nov-correction'], ['run-oct']))
    mock.enqueue({ data: null })
    mock.enqueue({ data: [] })
    mock.enqueue({ data: { id: 'sre-paid', line_items: [{ item_type: 'correction', amount: '-1200.00' }] } })
    const vab = await upsert(['2026-10-19'], { carriedToRunId: 'run-nov-correction', absenceType: 'vab' })
    expect(carriedTo(vab)).toEqual({ '2026-10-19': 'run-nov-correction' })

    mock.enqueue({ data: runs })
    mock.enqueue({ data: [] })
    mock.enqueue(payslips(['run-nov-correction'], ['run-dec'], ['run-oct']))
    const hours = await upsert(['2026-10-19'], { carriedToRunId: 'run-nov-correction', kind: 'worked' })
    expect(hours).toMatchObject({ ok: false, details: { reason: 'correction_without_hand_deduction' } })
    // Refused before the period is read: only the absence call read it.
    expect(fromCalls().filter((table) => table === 'agi_declarations')).toHaveLength(1)
  })

  it.each([
    ['awaits signature', { data: { status: 'pending_signature' } }, { data: [] }],
    ['is filed', { data: { status: 'submitted' } }, { data: [] }],
    ['was filed outside the app (deadline done)', { data: null }, { data: [{ is_completed: true }] }],
  ])("refuses a correction draft whose period's AGI %s", async (_label, declaration, deadline) => {
    mock.enqueue({
      data: [
        BOOKED_OCTOBER,
        { ...DRAFT_NOVEMBER, status: 'corrected' },
        { ...DRAFT_NOVEMBER, id: 'run-nov-correction', corrects_run_id: 'run-nov' },
        DRAFT_DECEMBER,
      ],
    })
    mock.enqueue({ data: [] })
    mock.enqueue(payslips(['run-nov-correction'], ['run-dec'], ['run-oct']))
    mock.enqueue(declaration)
    mock.enqueue(deadline)
    const result = await upsert(['2026-10-19'], { carriedToRunId: 'run-nov-correction' })
    expect(result).toMatchObject({
      ok: false,
      code: 'SALARY_REGISTER_LATE_DAY_REFUSED',
      details: { reason: 'correction_period_filed', later_salary_run: { salary_run_id: 'run-dec' } },
    })
  })

  it.each([
    ['not_found', [BOOKED_OCTOBER, DRAFT_NOVEMBER], 'run-missing'],
    ['not_draft', [BOOKED_OCTOBER, { ...DRAFT_NOVEMBER, status: 'review' }], 'run-nov'],
    ['not_later', [BOOKED_OCTOBER, DRAFT_SEPTEMBER], 'run-sep-draft'],
    ['not_next', [BOOKED_OCTOBER, DRAFT_NOVEMBER, DRAFT_DECEMBER], 'run-dec'],
  ] as const)('refuses a later run that cannot take the days: %s', async (reason, runs, target) => {
    mock.enqueue({ data: runs })
    mock.enqueue({ data: [] })
    const result = await upsert(['2026-10-19'], { carriedToRunId: target })
    expect(result).toMatchObject({
      ok: false,
      code: 'SALARY_REGISTER_LATE_DAY_REFUSED',
      details: { carried_to_run_id: target, reason, late_dates: ['2026-10-19'] },
    })
    if (reason === 'not_next') {
      expect(result).toMatchObject({
        details: { later_salary_run: { salary_run_id: 'run-nov', status: 'draft', period_year: 2026, period_month: 11 } },
      })
    }
  })

  it('a correction of a declared run takes no late day: its AGI is a rättelse, so the day goes to the next run', async () => {
    const runs = [
      BOOKED_OCTOBER,
      { ...DRAFT_NOVEMBER, status: 'corrected', agi_submitted_at: '2026-12-08T10:00:00Z' },
      { ...DRAFT_NOVEMBER, id: 'run-nov-correction', corrects_run_id: 'run-nov' },
      DRAFT_DECEMBER,
    ]
    const december = { salary_run_id: 'run-dec', status: 'draft', period_year: 2026, period_month: 12 }

    mock.enqueue({ data: runs })
    mock.enqueue({ data: [] })
    const unnamed = await upsert(['2026-10-19'])
    expect(unnamed).toMatchObject({
      ok: false,
      details: { salary_run_id: 'run-oct', reason: 'late_day_needs_later_run', later_salary_run: december },
    })

    // The receipt on the corrected run settles it without a query.
    mock.enqueue({ data: runs })
    mock.enqueue({ data: [] })
    const toCorrection = await upsert(['2026-10-19'], { carriedToRunId: 'run-nov-correction' })
    expect(toCorrection).toMatchObject({
      ok: false,
      code: 'SALARY_REGISTER_LATE_DAY_REFUSED',
      details: { reason: 'correction_period_filed', later_salary_run: december },
    })
    expect(fromCalls()).not.toContain('agi_declarations')

    mock.enqueue({ data: runs })
    mock.enqueue({ data: [] })
    mock.enqueue(payslips(['run-nov-correction'], ['run-dec'], ['run-oct']))
    mock.enqueue({ data: { salary_calculation_policy: {} } })
    const toDecember = await upsert(['2026-10-19'], { carriedToRunId: 'run-dec' })
    expect(carriedTo(toDecember)).toEqual({ '2026-10-19': 'run-dec' })
  })

  it('a correction chain is followed to the receipt on its first run', async () => {
    mock.enqueue({
      data: [
        BOOKED_OCTOBER,
        { ...DRAFT_NOVEMBER, status: 'corrected', agi_submitted_at: '2026-12-08T10:00:00Z' },
        { ...DRAFT_NOVEMBER, id: 'run-nov-c1', status: 'corrected', corrects_run_id: 'run-nov' },
        { ...DRAFT_NOVEMBER, id: 'run-nov-c2', corrects_run_id: 'run-nov-c1' },
        DRAFT_DECEMBER,
      ],
    })
    mock.enqueue({ data: [] })
    const result = await upsert(['2026-10-19'], { carriedToRunId: 'run-nov-c2' })
    expect(result).toMatchObject({
      ok: false,
      details: { reason: 'correction_period_filed', later_salary_run: { salary_run_id: 'run-dec' } },
    })
  })

  it('a new day in the window of a declared run under correction is a late day of the next run', async () => {
    const runs = [
      { ...DRAFT_NOVEMBER, status: 'corrected', agi_submitted_at: '2026-12-08T10:00:00Z' },
      { ...DRAFT_NOVEMBER, id: 'run-nov-correction', corrects_run_id: 'run-nov' },
      DRAFT_DECEMBER,
    ]
    mock.enqueue({ data: runs })
    mock.enqueue({ data: [] })
    mock.enqueue({ data: [{ salary_run_id: 'run-nov' }] }) // November paid the employee
    const unnamed = await upsert(['2026-11-10'])
    expect(unnamed).toEqual({
      ok: false,
      code: 'SALARY_REGISTER_DATES_LOCKED_BY_RUN',
      details: {
        salary_run_id: 'run-nov',
        status: 'corrected',
        period_year: 2026,
        period_month: 11,
        deviation_period_start: '2026-11-01',
        deviation_period_end: '2026-11-30',
        locked_dates: ['2026-11-10'],
        settled: true,
        reason: 'late_day_needs_later_run',
        later_salary_run: { salary_run_id: 'run-dec', status: 'draft', period_year: 2026, period_month: 12 },
      },
    })
    expect(registerRefusalMessageSv('SALARY_REGISTER_DATES_LOCKED_BY_RUN', unnamed.ok ? undefined : unnamed.details, 'dashboard')).toContain(
      'lönekörning 2026-11 (rättad)',
    )

    mock.enqueue({ data: runs })
    mock.enqueue({ data: [] })
    mock.enqueue({ data: [{ salary_run_id: 'run-nov' }] })
    mock.enqueue(payslips(['run-dec'], ['run-nov']))
    mock.enqueue({ data: { salary_calculation_policy: {} } })
    const toDecember = await upsert(['2026-11-10'], { carriedToRunId: 'run-dec' })
    expect(carriedTo(toDecember)).toEqual({ '2026-11-10': 'run-dec' })

    // A day already registered there stays the correction's to rework.
    mock.enqueue({ data: runs })
    mock.enqueue({ data: [{ absence_date: '2026-11-10', carried_to_run_id: null }] })
    const existing = await upsert(['2026-11-10'])
    expect(carriedTo(existing)).toEqual({ '2026-11-10': null })
  })

  it('a new day in the window of a corrected run not yet declared is late too: its pay went out', async () => {
    mock.enqueue({
      data: [
        { ...DRAFT_NOVEMBER, status: 'corrected' },
        { ...DRAFT_NOVEMBER, id: 'run-nov-correction', corrects_run_id: 'run-nov' },
        DRAFT_DECEMBER,
      ],
    })
    mock.enqueue({ data: [] })
    mock.enqueue({ data: [{ salary_run_id: 'run-nov' }] })
    const result = await upsert(['2026-11-10'])
    expect(result).toMatchObject({
      ok: false,
      details: { salary_run_id: 'run-nov', reason: 'late_day_needs_later_run', later_salary_run: { salary_run_id: 'run-dec' } },
    })

    // Named, its own correction does not come after the day.
    mock.enqueue({
      data: [
        { ...DRAFT_NOVEMBER, status: 'corrected' },
        { ...DRAFT_NOVEMBER, id: 'run-nov-correction', corrects_run_id: 'run-nov' },
        DRAFT_DECEMBER,
      ],
    })
    mock.enqueue({ data: [] })
    mock.enqueue({ data: [{ salary_run_id: 'run-nov' }] })
    const toCorrection = await upsert(['2026-11-10'], { carriedToRunId: 'run-nov-correction' })
    expect(toCorrection).toMatchObject({ ok: false, details: { reason: 'not_later' } })
  })

  it.each([
    ['booked', { ...DRAFT_NOVEMBER, status: 'booked' }],
    ['paid', { ...DRAFT_NOVEMBER, status: 'paid' }],
    ['declared', { ...DRAFT_NOVEMBER, status: 'approved', agi_submitted_at: '2026-12-08T10:00:00Z' }],
    ['corrected', { ...DRAFT_NOVEMBER, status: 'corrected' }],
  ] as const)('a named run that is %s answers not_next with the run that takes the days', async (_label, november) => {
    mock.enqueue({ data: [BOOKED_OCTOBER, november, DRAFT_DECEMBER] })
    mock.enqueue({ data: [] })
    const result = await upsert(['2026-10-19'], { carriedToRunId: 'run-nov' })
    expect(result).toMatchObject({
      ok: false,
      code: 'SALARY_REGISTER_LATE_DAY_REFUSED',
      details: { reason: 'not_next', later_salary_run: { salary_run_id: 'run-dec' } },
    })
  })

  it.each(['vab', 'parental'])('refuses a late %s day of an hourly employee', async (absenceType) => {
    mock.enqueue({ data: [BOOKED_OCTOBER, DRAFT_NOVEMBER] })
    mock.enqueue({ data: [] })
    mock.enqueue({
      data: [
        { salary_run_id: 'run-nov', salary_type: 'monthly', employee: { salary_type: 'hourly' } },
        { salary_run_id: 'run-oct', salary_type: 'hourly' },
      ],
    })
    const result = await upsert(['2026-10-19'], { carriedToRunId: 'run-nov', absenceType })
    expect(result).toMatchObject({ ok: false, code: 'SALARY_REGISTER_LATE_DAY_REFUSED', details: { reason: 'hourly_pay' } })
    expect(fromCalls()).not.toContain('company_settings')
    expect(mock.findCall('salary_run_employees', 'select')).toEqual(['salary_run_id, salary_type, employee:employees(salary_type)'])
  })

  it("takes an hourly employee's late sick day and hours: sjuklön and timlön are owed", async () => {
    const hourly = payslips(['run-nov', 'hourly'], ['run-oct', 'hourly'])
    mock.enqueue({ data: [BOOKED_OCTOBER, DRAFT_NOVEMBER] })
    mock.enqueue({ data: [] })
    mock.enqueue(hourly)
    mock.enqueue({ data: { salary_calculation_policy: {} } })
    const sick = await upsert(['2026-10-19'], { carriedToRunId: 'run-nov', absenceType: 'sick' })
    expect(carriedTo(sick)).toEqual({ '2026-10-19': 'run-nov' })

    mock.enqueue({ data: [BOOKED_OCTOBER, DRAFT_NOVEMBER] })
    mock.enqueue({ data: [] })
    mock.enqueue(hourly)
    const hours = await upsert(['2026-10-19'], { carriedToRunId: 'run-nov', kind: 'worked' })
    expect(carriedTo(hours)).toEqual({ '2026-10-19': 'run-nov' })
  })

  it.each([
    ['monthly then, hourly now: sjuklön on top of a full salary', 'monthly', 'hourly', 'sick'],
    ['hourly then, monthly now: a deduction from hours never paid', 'hourly', 'monthly', 'vab'],
    ['monthly then, hourly now: hours the salary already paid', 'monthly', 'hourly', undefined],
  ] as const)('refuses a late day priced under another pay type than its period paid (%s)', async (_label, then, now, type) => {
    mock.enqueue({ data: [BOOKED_OCTOBER, DRAFT_NOVEMBER] })
    mock.enqueue({ data: [] })
    mock.enqueue(payslips(['run-nov', now], ['run-oct', then]))
    const result = await upsert(
      ['2026-10-19'],
      type ? { carriedToRunId: 'run-nov', absenceType: type } : { carriedToRunId: 'run-nov', kind: 'worked' },
    )
    expect(result).toMatchObject({
      ok: false,
      code: 'SALARY_REGISTER_LATE_DAY_REFUSED',
      details: {
        reason: 'pay_type_changed',
        period_salary_run: { salary_run_id: 'run-oct', status: 'booked', period_year: 2026, period_month: 10 },
      },
    })
  })

  it.each([
    ['paid by the hour in October: refused', 'hourly', false],
    ['paid monthly in October too: taken', 'monthly', true],
  ] as const)(
    "judges a late sick day carried to a correction by the pay type the corrected month was paid on, monthly, not the employee's hourly pay today (%s)",
    async (_label, october, taken) => {
      mock.enqueue({
        data: [
          BOOKED_OCTOBER,
          { ...DRAFT_NOVEMBER, status: 'corrected' },
          { ...DRAFT_NOVEMBER, id: 'run-nov-correction', corrects_run_id: 'run-nov' },
        ],
      })
      mock.enqueue({ data: [] })
      mock.enqueue({
        data: [
          { salary_run_id: 'run-nov-correction', salary_type: 'monthly', employee: { salary_type: 'hourly' } },
          { salary_run_id: 'run-oct', salary_type: october, employee: { salary_type: 'hourly' } },
        ],
      })
      mock.enqueue({ data: { status: 'generated' } }) // the period's declaration
      mock.enqueue({ data: [{ is_completed: false }] }) // its AGI deadline
      mock.enqueue(HAND_DEDUCTION) // the paid November's payslip
      mock.enqueue({ data: { salary_calculation_policy: {} } })
      const result = await upsert(['2026-10-19'], { carriedToRunId: 'run-nov-correction', absenceType: 'sick' })
      if (taken) expect(carriedTo(result)).toEqual({ '2026-10-19': 'run-nov-correction' })
      else expect(result).toMatchObject({ ok: false, details: { reason: 'pay_type_changed', period_salary_run: { salary_run_id: 'run-oct' } } })
    },
  )

  it('refuses late absence from a period that paid the employee nothing, and takes the hours worked then', async () => {
    mock.enqueue({ data: [BOOKED_OCTOBER, DRAFT_NOVEMBER] })
    mock.enqueue({ data: [] })
    mock.enqueue(payslips(['run-nov']))
    const absent = await upsert(['2026-10-19'], { carriedToRunId: 'run-nov' })
    expect(absent).toMatchObject({ ok: false, details: { reason: 'not_paid_then', period_salary_run: { salary_run_id: 'run-oct' } } })

    mock.enqueue({ data: [BOOKED_OCTOBER, DRAFT_NOVEMBER] })
    mock.enqueue({ data: [] })
    mock.enqueue(payslips(['run-nov']))
    const hours = await upsert(['2026-10-19'], { carriedToRunId: 'run-nov', kind: 'worked' })
    expect(carriedTo(hours)).toEqual({ '2026-10-19': 'run-nov' })
  })

  it('surfaces a failed read of the payslips as INTERNAL_ERROR', async () => {
    mock.enqueue({ data: [BOOKED_OCTOBER, DRAFT_NOVEMBER] })
    mock.enqueue({ data: [] })
    mock.enqueue({ data: null, error: { message: 'boom' } })
    const result = await upsert(['2026-10-19'], { carriedToRunId: 'run-nov' })
    expect(result).toEqual({ ok: false, code: 'INTERNAL_ERROR', details: { message: 'boom' } })
  })

  it('skips a run without the employee, and a run past draft, for the first draft that pays the employee', async () => {
    const extra = { ...DRAFT_NOVEMBER, id: 'run-nov-extra' }
    const runs = [BOOKED_OCTOBER, { ...DRAFT_NOVEMBER, status: 'approved' }, extra, DRAFT_DECEMBER]
    // November (approved) and December pay the employee; the extra November draft does not.
    mock.enqueue({ data: runs })
    mock.enqueue({ data: [] })
    mock.enqueue(payslips(['run-nov'], ['run-dec']))
    const unnamed = await upsert(['2026-10-19'])
    expect(unnamed).toMatchObject({ ok: false, details: { later_salary_run: { salary_run_id: 'run-dec' } } })

    mock.enqueue({ data: runs })
    mock.enqueue({ data: [] })
    mock.enqueue(payslips(['run-nov'], ['run-dec'], ['run-oct']))
    mock.enqueue({ data: { salary_calculation_policy: {} } })
    const toDecember = await upsert(['2026-10-19'], { carriedToRunId: 'run-dec' })
    expect(carriedTo(toDecember)).toEqual({ '2026-10-19': 'run-dec' })

    mock.enqueue({ data: runs })
    mock.enqueue({ data: [] })
    mock.enqueue(payslips(['run-nov'], ['run-dec'], ['run-oct']))
    const toExtra = await upsert(['2026-10-19'], { carriedToRunId: 'run-nov-extra' })
    expect(toExtra).toMatchObject({ ok: false, details: { reason: 'not_next', later_salary_run: { salary_run_id: 'run-dec' } } })
  })

  it('without a draft that pays the employee, names the run to revert, then the draft to add them to', async () => {
    mock.enqueue({ data: [BOOKED_OCTOBER, { ...DRAFT_NOVEMBER, status: 'review' }, DRAFT_DECEMBER] })
    mock.enqueue({ data: [] })
    mock.enqueue(payslips(['run-nov']))
    const toRevert = await upsert(['2026-10-19'])
    expect(toRevert).toMatchObject({ ok: false, details: { later_salary_run: { salary_run_id: 'run-nov', status: 'review' } } })

    mock.enqueue({ data: [BOOKED_OCTOBER, DRAFT_NOVEMBER, DRAFT_DECEMBER] })
    mock.enqueue({ data: [] })
    mock.enqueue(payslips())
    const toAdd = await upsert(['2026-10-19'])
    expect(toAdd).toMatchObject({ ok: false, details: { later_salary_run: { salary_run_id: 'run-nov' } } })
  })

  it('a booked November does not hold the day back: it goes to the first run not yet paid', async () => {
    mock.enqueue({ data: [BOOKED_OCTOBER, { ...DRAFT_NOVEMBER, status: 'booked' }, DRAFT_DECEMBER] })
    mock.enqueue({ data: [] })
    mock.enqueue(payslips(['run-dec'], ['run-oct']))
    mock.enqueue({ data: { salary_calculation_policy: {} } })
    const result = await upsert(['2026-10-19'], { carriedToRunId: 'run-dec' })
    expect(carriedTo(result)).toEqual({ '2026-10-19': 'run-dec' })
  })

  it('refuses a later run without the employee on it', async () => {
    mock.enqueue({ data: [BOOKED_OCTOBER, DRAFT_NOVEMBER] })
    mock.enqueue({ data: [] })
    mock.enqueue(payslips(['run-oct']))
    const result = await upsert(['2026-10-19'], { carriedToRunId: 'run-nov' })
    expect(result).toMatchObject({ ok: false, details: { reason: 'employee_not_on_run' } })
  })

  it('refuses a late parental day when the company prices long leave per calendar day', async () => {
    mock.enqueue({ data: [BOOKED_OCTOBER, DRAFT_NOVEMBER] })
    mock.enqueue({ data: [] })
    mock.enqueue(payslips(['run-nov'], ['run-oct']))
    mock.enqueue({ data: { salary_calculation_policy: { long_leave: 'calendar_after_five_workdays' } } })
    const result = await upsert(['2026-10-19'], { carriedToRunId: 'run-nov' })
    expect(result).toMatchObject({ ok: false, details: { reason: 'calendar_long_leave' } })
  })

  it('a late VAB day and late worked hours never read the calculation policy', async () => {
    mock.enqueue({ data: [BOOKED_OCTOBER, DRAFT_NOVEMBER] })
    mock.enqueue({ data: [] })
    mock.enqueue(payslips(['run-nov'], ['run-oct']))
    const vab = await upsert(['2026-10-19'], { carriedToRunId: 'run-nov', absenceType: 'vab' })
    expect(vab.ok).toBe(true)

    mock.enqueue({ data: [BOOKED_OCTOBER, DRAFT_NOVEMBER] })
    mock.enqueue({ data: [] })
    mock.enqueue(payslips(['run-nov'], ['run-oct']))
    const worked = await upsert(['2026-10-19'], { carriedToRunId: 'run-nov', kind: 'worked' })
    expect(worked.ok).toBe(true)
    expect(fromCalls()).not.toContain('company_settings')
    expect(mock.findCall('salary_worked_days', 'select')).toEqual(['work_date, carried_to_run_id'])
  })
})

describe('planRegisterUpsert: days between two windows', () => {
  /** November, booked, reading November: the run after a switch from previous_month to same_month. */
  const BOOKED_NOVEMBER = { ...DRAFT_NOVEMBER, status: 'booked' }

  it('a day no window read, behind a booked run, is a late day of the next run: October between September and November', async () => {
    const runs = [BOOKED_OCTOBER_READS_SEPTEMBER, BOOKED_NOVEMBER, DRAFT_DECEMBER]
    mock.enqueue({ data: runs })
    mock.enqueue({ data: [] })
    mock.enqueue(payslips(['run-dec'], ['run-oct']))
    const refused = await upsert(['2026-10-19', '2026-10-20', '2026-10-21'], { absenceType: 'vab' })
    expect(refused).toMatchObject({
      ok: false,
      code: 'SALARY_REGISTER_DATES_LOCKED_BY_RUN',
      details: {
        // October's pay went out in full: the days belong to its period.
        salary_run_id: 'run-oct',
        locked_dates: ['2026-10-19', '2026-10-20', '2026-10-21'],
        settled: true,
        reason: 'late_day_needs_later_run',
        later_salary_run: { salary_run_id: 'run-dec', status: 'draft', period_year: 2026, period_month: 12 },
      },
    })

    mock.enqueue({ data: runs })
    mock.enqueue({ data: [] })
    mock.enqueue(payslips(['run-dec'], ['run-oct']))
    const carried = await upsert(['2026-10-19', '2026-10-20', '2026-10-21'], { absenceType: 'vab', carriedToRunId: 'run-dec' })
    expect(carriedTo(carried)).toEqual({ '2026-10-19': 'run-dec', '2026-10-20': 'run-dec', '2026-10-21': 'run-dec' })
    expect(carried.ok && carried.plan.carriedReaderRunIds).toEqual(['run-dec'])
    expect(mock.findCalls('salary_run_employees', 'in').at(-1)).toEqual(['salary_run_id', ['run-dec', 'run-oct']])
  })

  it('leaves an hourly employee\'s absence between the windows as before', async () => {
    mock.enqueue({ data: [BOOKED_OCTOBER_READS_SEPTEMBER, BOOKED_NOVEMBER, DRAFT_DECEMBER] })
    mock.enqueue({ data: [] })
    mock.enqueue(payslips(['run-dec', 'hourly'], ['run-oct', 'hourly']))
    const result = await upsert(['2026-10-19'], { absenceType: 'vab' })
    expect(carriedTo(result)).toEqual({ '2026-10-19': null })
  })

  it('leaves hours worked between the windows as before', async () => {
    mock.enqueue({ data: [BOOKED_OCTOBER_READS_SEPTEMBER, BOOKED_NOVEMBER, DRAFT_DECEMBER] })
    mock.enqueue({ data: [] })
    const result = await upsert(['2026-10-19'], { kind: 'worked', carriedToRunId: 'run-dec' })
    expect(carriedTo(result)).toEqual({ '2026-10-19': null })
    expect(fromCalls()).not.toContain('salary_run_employees')
  })

  it('leaves absence between the windows as before when October paid the employee nothing', async () => {
    mock.enqueue({ data: [BOOKED_OCTOBER_READS_SEPTEMBER, BOOKED_NOVEMBER, DRAFT_DECEMBER] })
    mock.enqueue({ data: [] })
    mock.enqueue(payslips(['run-dec']))
    const result = await upsert(['2026-10-19'], { absenceType: 'vab', carriedToRunId: 'run-dec' })
    expect(carriedTo(result)).toEqual({ '2026-10-19': null })
  })

  it('carries a day registered between the windows before November settled, when the later run is named', async () => {
    const runs = [BOOKED_OCTOBER_READS_SEPTEMBER, BOOKED_NOVEMBER, DRAFT_DECEMBER]
    mock.enqueue({ data: runs })
    mock.enqueue({ data: [{ absence_date: '2026-10-19', carried_to_run_id: null }] })
    const kept = await upsert(['2026-10-19'], { absenceType: 'vab' })
    expect(carriedTo(kept)).toEqual({ '2026-10-19': null })
    expect(fromCalls()).not.toContain('salary_run_employees')

    mock.enqueue({ data: runs })
    mock.enqueue({ data: [{ absence_date: '2026-10-19', carried_to_run_id: null }] })
    mock.enqueue(payslips(['run-dec'], ['run-oct']))
    const carried = await upsert(['2026-10-19'], { absenceType: 'vab', carriedToRunId: 'run-dec' })
    expect(carriedTo(carried)).toEqual({ '2026-10-19': 'run-dec' })
  })

  it('leaves history before a first window that starts inside its pay month free', async () => {
    const BOOKED_FIRST_OCTOBER = run({
      id: 'run-oct',
      status: 'booked',
      period_year: 2026,
      period_month: 10,
      deviation_period_start: '2026-10-16',
      deviation_period_end: '2026-10-31',
    })
    mock.enqueue({ data: [BOOKED_FIRST_OCTOBER, BOOKED_NOVEMBER, DRAFT_DECEMBER] })
    mock.enqueue({ data: [] })
    const result = await upsert(['2026-10-05'], { absenceType: 'sick' })
    expect(carriedTo(result)).toEqual({ '2026-10-05': null })
  })

  it('leaves a day free that a later run can still read: no run after it is paid or declared', async () => {
    mock.enqueue({ data: [BOOKED_OCTOBER_READS_SEPTEMBER] })
    mock.enqueue({ data: [] })
    const noNovember = await upsert(['2026-10-19'], { absenceType: 'vab' })
    expect(carriedTo(noNovember)).toEqual({ '2026-10-19': null })

    // A November draft reading November can still be made again to read October.
    mock.enqueue({ data: [BOOKED_OCTOBER_READS_SEPTEMBER, DRAFT_NOVEMBER] })
    mock.enqueue({ data: [] })
    const draftNovember = await upsert(['2026-10-19'], { absenceType: 'vab', carriedToRunId: 'run-nov' })
    expect(carriedTo(draftNovember)).toEqual({ '2026-10-19': null })
    expect(fromCalls()).not.toContain('salary_run_employees')
  })

  it('leaves a day free in a month the company ran no payroll for: a month without a run paid nobody', async () => {
    const BOOKED_SEPTEMBER = run({
      id: 'run-sep',
      status: 'booked',
      period_year: 2026,
      period_month: 9,
      deviation_period_start: '2026-09-01',
      deviation_period_end: '2026-09-30',
    })
    mock.enqueue({ data: [BOOKED_SEPTEMBER, BOOKED_NOVEMBER, DRAFT_DECEMBER] })
    mock.enqueue({ data: [] })
    const result = await upsert(['2026-10-19'], { absenceType: 'vab', carriedToRunId: 'run-dec' })
    expect(carriedTo(result)).toEqual({ '2026-10-19': null })
  })

  it('leaves history before the first run free: sick days registered for the lookback', async () => {
    mock.enqueue({ data: [BOOKED_OCTOBER_READS_SEPTEMBER, BOOKED_NOVEMBER, DRAFT_DECEMBER] })
    mock.enqueue({ data: [] })
    const result = await upsert(['2026-06-10', '2026-08-31'], { absenceType: 'sick' })
    expect(carriedTo(result)).toEqual({ '2026-06-10': null, '2026-08-31': null })
  })

  it('takes the last version of the month that paid: a corrected October under its correction', async () => {
    const correctedOctober = { ...BOOKED_OCTOBER_READS_SEPTEMBER, status: 'corrected' }
    const octoberCorrection = { ...BOOKED_OCTOBER_READS_SEPTEMBER, id: 'run-oct-c1', corrects_run_id: 'run-oct' }
    mock.enqueue({ data: [correctedOctober, octoberCorrection, BOOKED_NOVEMBER, DRAFT_DECEMBER] })
    mock.enqueue({ data: [] })
    mock.enqueue(payslips(['run-dec'], ['run-oct-c1']))
    const result = await upsert(['2026-10-19'], { absenceType: 'vab', carriedToRunId: 'run-dec' })
    expect(carriedTo(result)).toEqual({ '2026-10-19': 'run-dec' })
  })

  describe('a booked correction of the month left the employee off', () => {
    const CORRECTED_OCTOBER = { ...BOOKED_OCTOBER_READS_SEPTEMBER, status: 'corrected' }
    const OCTOBER_CORRECTION = { ...BOOKED_OCTOBER_READS_SEPTEMBER, id: 'run-oct-c1', corrects_run_id: 'run-oct' }
    const RUNS = [CORRECTED_OCTOBER, OCTOBER_CORRECTION, BOOKED_NOVEMBER, DRAFT_DECEMBER]
    /** The employee's payslips read once, on December and on both versions of October. */
    const READ = ['salary_run_id', ['run-dec', 'run-oct', 'run-oct-c1']]

    it('refuses the day when the original paid a monthly salary: the correction paid nothing to deduct from (not_paid_then)', async () => {
      mock.enqueue({ data: RUNS })
      mock.enqueue({ data: [] })
      mock.enqueue(payslips(['run-dec'], ['run-oct']))
      const carried = await upsert(['2026-10-19'], { absenceType: 'vab', carriedToRunId: 'run-dec' })
      expect(carried).toEqual({
        ok: false,
        code: 'SALARY_REGISTER_LATE_DAY_REFUSED',
        details: {
          carried_to_run_id: 'run-dec',
          reason: 'not_paid_then',
          late_dates: ['2026-10-19'],
          salary_run: { salary_run_id: 'run-dec', status: 'draft', period_year: 2026, period_month: 12 },
          period_salary_run: { salary_run_id: 'run-oct-c1', status: 'booked', period_year: 2026, period_month: 10 },
        },
      })
      expect(mock.findCalls('salary_run_employees', 'in').at(-1)).toEqual(READ)

      // Without a later run named the write is refused as a late day, as in a window: never stored unread.
      mock.enqueue({ data: RUNS })
      mock.enqueue({ data: [] })
      mock.enqueue(payslips(['run-dec'], ['run-oct']))
      const plain = await upsert(['2026-10-19'], { absenceType: 'vab' })
      expect(plain).toMatchObject({
        ok: false,
        code: 'SALARY_REGISTER_DATES_LOCKED_BY_RUN',
        details: { salary_run_id: 'run-oct-c1', reason: 'late_day_needs_later_run', later_salary_run: { salary_run_id: 'run-dec' } },
      })
    })

    it('leaves the day as before when no version of the month paid the employee', async () => {
      mock.enqueue({ data: RUNS })
      mock.enqueue({ data: [] })
      mock.enqueue(payslips(['run-dec']))
      const result = await upsert(['2026-10-19'], { absenceType: 'vab', carriedToRunId: 'run-dec' })
      expect(carriedTo(result)).toEqual({ '2026-10-19': null })
      expect(mock.findCalls('salary_run_employees', 'in').at(-1)).toEqual(READ)
    })

    it('leaves the day as before when the original paid the employee by the hour', async () => {
      mock.enqueue({ data: RUNS })
      mock.enqueue({ data: [] })
      mock.enqueue(payslips(['run-dec', 'hourly'], ['run-oct', 'hourly']))
      const result = await upsert(['2026-10-19'], { absenceType: 'vab', carriedToRunId: 'run-dec' })
      expect(carriedTo(result)).toEqual({ '2026-10-19': null })
      expect(mock.findCalls('salary_run_employees', 'in').at(-1)).toEqual(READ)
    })
  })
})

describe('planRegisterUpsert: days already registered', () => {
  it('does not rewrite a day a booked run read, even with a later run named', async () => {
    mock.enqueue({ data: [BOOKED_OCTOBER, DRAFT_NOVEMBER] })
    mock.enqueue({ data: [{ absence_date: '2026-10-19', carried_to_run_id: null }] })
    const result = await upsert(['2026-10-19'], { carriedToRunId: 'run-nov' })
    expect(result).toMatchObject({
      ok: false,
      code: 'SALARY_REGISTER_DATES_LOCKED_BY_RUN',
      details: { salary_run_id: 'run-oct', reason: 'read_by_settled_run', settled: true },
    })
  })

  it('keeps the carry of a late day already carried to a draft, whatever window holds its date', async () => {
    mock.enqueue({ data: [BOOKED_OCTOBER, DRAFT_NOVEMBER] })
    mock.enqueue({ data: [{ absence_date: '2026-10-19', carried_to_run_id: 'run-nov' }] })
    const result = await upsert(['2026-10-19'])
    expect(carriedTo(result)).toEqual({ '2026-10-19': 'run-nov' })
    expect(result.ok && result.plan.carriedReaderRunIds).toEqual(['run-nov'])
  })

  it('locks a late day once the run it is carried to is past draft', async () => {
    mock.enqueue({ data: [BOOKED_OCTOBER, { ...DRAFT_NOVEMBER, status: 'review' }] })
    mock.enqueue({ data: [{ absence_date: '2026-10-19', carried_to_run_id: 'run-nov' }] })
    const review = await upsert(['2026-10-19'])
    expect(review).toMatchObject({ ok: false, details: { salary_run_id: 'run-nov', reason: 'run_not_settled' } })

    mock.enqueue({ data: [BOOKED_OCTOBER, { ...DRAFT_NOVEMBER, status: 'booked' }] })
    mock.enqueue({ data: [{ absence_date: '2026-10-19', carried_to_run_id: 'run-nov' }] })
    const booked = await upsert(['2026-10-19'])
    expect(booked).toMatchObject({ ok: false, details: { salary_run_id: 'run-nov', reason: 'read_by_settled_run' } })
  })

  it('a late day carried to a corrected run is read by its correction', async () => {
    mock.enqueue({
      data: [
        BOOKED_OCTOBER,
        { ...DRAFT_NOVEMBER, status: 'corrected' },
        { ...DRAFT_NOVEMBER, id: 'run-nov-correction', corrects_run_id: 'run-nov' },
      ],
    })
    mock.enqueue({ data: [{ absence_date: '2026-10-19', carried_to_run_id: 'run-nov' }] })
    const result = await upsert(['2026-10-19'])
    expect(carriedTo(result)).toEqual({ '2026-10-19': 'run-nov' })
    expect(result.ok && result.plan.carriedReaderRunIds).toEqual(['run-nov-correction'])
  })
})

describe('checkRegisterRangeDelete', () => {
  function del(from: string, to: string, kind: 'absence' | 'worked' = 'absence') {
    return checkRegisterRangeDelete(supabase, COMPANY_ID, { kind, employeeId: EMPLOYEE_ID, from, to })
  }

  it('a range with nothing registered deletes nothing and reads no runs', async () => {
    mock.enqueue({ data: [] })
    expect(await del('2026-10-01', '2026-10-31')).toEqual({ ok: true, carriedReaderRunIds: [], draftReaderRunIds: [] })
    expect(fromCalls()).toEqual(['salary_absence_days'])
  })

  it('refuses rows a booked run read, naming their dates', async () => {
    mock.enqueue({
      data: [
        { absence_date: '2026-10-05', carried_to_run_id: null },
        { absence_date: '2026-10-06', carried_to_run_id: null },
      ],
    })
    mock.enqueue({ data: [BOOKED_OCTOBER] })
    const result = await del('2026-10-01', '2026-10-31')
    expect(result).toMatchObject({
      ok: false,
      code: 'SALARY_REGISTER_DATES_LOCKED_BY_RUN',
      details: { salary_run_id: 'run-oct', locked_dates: ['2026-10-05', '2026-10-06'], reason: 'read_by_settled_run' },
    })
  })

  it('deletes a late day carried to a draft, inside a booked window', async () => {
    mock.enqueue({ data: [{ work_date: '2026-10-19', carried_to_run_id: 'run-nov' }] })
    mock.enqueue({ data: [BOOKED_OCTOBER, DRAFT_NOVEMBER] })
    expect(await del('2026-10-19', '2026-10-19', 'worked')).toEqual({
      ok: true,
      carriedReaderRunIds: ['run-nov'],
      draftReaderRunIds: ['run-nov'],
    })
  })

  it('refuses a late day whose run is booked', async () => {
    mock.enqueue({ data: [{ absence_date: '2026-10-19', carried_to_run_id: 'run-nov' }] })
    mock.enqueue({ data: [BOOKED_OCTOBER, { ...DRAFT_NOVEMBER, status: 'booked' }] })
    const result = await del('2026-10-19', '2026-10-19')
    expect(result).toMatchObject({ ok: false, details: { salary_run_id: 'run-nov', reason: 'read_by_settled_run' } })
  })

  it('reads every page of a long range before judging it: a lock past the first 1 000 rows still refuses', async () => {
    const start = Date.parse('2020-01-01T00:00:00Z')
    const firstPage = Array.from({ length: 1000 }, (_, i) => ({
      absence_date: new Date(start + i * 86_400_000).toISOString().slice(0, 10),
      carried_to_run_id: null,
    }))
    mock.enqueue({ data: firstPage })
    mock.enqueue({ data: [{ absence_date: '2026-10-05', carried_to_run_id: null }] })
    mock.enqueue({ data: [BOOKED_OCTOBER] })
    const result = await del('2020-01-01', '2026-10-31')
    expect(result).toMatchObject({
      ok: false,
      code: 'SALARY_REGISTER_DATES_LOCKED_BY_RUN',
      details: { salary_run_id: 'run-oct', locked_dates: ['2026-10-05'], reason: 'read_by_settled_run' },
    })
    expect(mock.findCalls('salary_absence_days', 'range')).toEqual([
      [0, 999],
      [1000, 1999],
    ])
  })

  it('passes a lookup failure through as INTERNAL_ERROR', async () => {
    mock.enqueue({ data: null, error: { message: 'boom' } })
    expect(await del('2026-10-01', '2026-10-31')).toEqual({ ok: false, code: 'INTERNAL_ERROR', details: { message: 'boom' } })
  })
})

describe('registerRefusalMessageSv', () => {
  const lateLock = {
    salary_run_id: 'run-oct',
    status: 'booked',
    period_year: 2026,
    period_month: 10,
    deviation_period_start: '2026-10-01',
    deviation_period_end: '2026-10-31',
    locked_dates: ['2026-10-19', '2026-10-30'],
    settled: true,
    reason: 'late_day_needs_later_run',
    later_salary_run: { salary_run_id: 'run-nov', status: 'draft', period_year: 2026, period_month: 11 },
  }

  it('tells the dashboard to register a late day from the next run, an API caller to name it', () => {
    const dashboard = registerRefusalMessageSv('SALARY_REGISTER_DATES_LOCKED_BY_RUN', lateLock, 'dashboard')
    // Two dates with working days between them are two dates, not a span.
    expect(dashboard).toContain('Dagarna 2026-10-19, 2026-10-30 hör till')
    expect(
      registerRefusalMessageSv('SALARY_REGISTER_DATES_LOCKED_BY_RUN', { ...lateLock, locked_dates: ['2026-10-19', '2026-10-20'] }, 'dashboard'),
    ).toContain('Dagarna 2026-10-19 till 2026-10-20 hör till')
    expect(dashboard).toContain('2026-10 (bokförd)')
    expect(dashboard).toContain('2026-11 (utkast)')
    expect(dashboard).toContain('kalendern på lönebeskedet')
    expect(dashboard).not.toContain('run-nov')

    const api = registerRefusalMessageSv('SALARY_REGISTER_DATES_LOCKED_BY_RUN', lateLock, 'api')
    expect(api).toContain('carried_to_run_id')
    expect(api).toContain('run-nov')
    expect(api).not.toMatch(/rättelse/)
  })

  it('words a run to revert and a day already paid', () => {
    expect(
      registerRefusalMessageSv(
        'SALARY_REGISTER_DATES_LOCKED_BY_RUN',
        { ...lateLock, status: 'review', reason: 'run_not_settled' },
        'dashboard',
      ),
    ).toContain('Återställ den till utkast')
    expect(
      registerRefusalMessageSv('SALARY_REGISTER_DATES_LOCKED_BY_RUN', { ...lateLock, reason: 'read_by_settled_run' }, 'dashboard'),
    ).toContain('egen rad på nästa lönebesked')
  })

  it('words every refused later run', () => {
    for (const reason of [
      'not_found',
      'not_draft',
      'not_later',
      'not_next',
      'correction_period_filed',
      'employee_not_on_run',
      'calendar_long_leave',
      'hourly_pay',
      'pay_type_changed',
      'not_paid_then',
    ]) {
      const text = registerRefusalMessageSv(
        'SALARY_REGISTER_LATE_DAY_REFUSED',
        { carried_to_run_id: 'run-x', reason, late_dates: ['2026-10-19'], salary_run: lateLock.later_salary_run },
        'dashboard',
      )
      expect(text, reason).toBeTruthy()
    }
  })

  it('says why an hourly employee\'s late VAB or parental day has no later run', () => {
    const text = registerRefusalMessageSv(
      'SALARY_REGISTER_LATE_DAY_REFUSED',
      { carried_to_run_id: 'run-x', reason: 'hourly_pay', late_dates: ['2026-10-19', '2026-10-20'] },
      'api',
    )
    expect(text).toBe(
      'Den anställde har timlön, så VAB och föräldraledighet 2026-10-19 till 2026-10-20 drar inget från lönen i en senare körning. ' +
        'Frånvaron påverkade lönen i perioden då den var, och frånvarouppgiften hör inte till en senare arbetsgivardeklaration.',
    )
  })

  it('names the run that takes the days instead of a correction of a filed period', () => {
    const text = registerRefusalMessageSv(
      'SALARY_REGISTER_LATE_DAY_REFUSED',
      {
        carried_to_run_id: 'run-nov-correction',
        reason: 'correction_period_filed',
        late_dates: ['2026-10-19'],
        salary_run: { salary_run_id: 'run-nov-correction', status: 'draft', period_year: 2026, period_month: 11 },
        later_salary_run: { salary_run_id: 'run-dec', status: 'draft', period_year: 2026, period_month: 12 },
      },
      'dashboard',
    )
    expect(text).toBe(
      'Lönekörning 2026-11 (utkast) rättar en period vars arbetsgivardeklaration redan finns hos Skatteverket, och en rättelse kan inte ta emot nya frånvarouppgifter. ' +
        'Dagarna 2026-10-19 dras i lönekörning 2026-12 (utkast).',
    )
  })

  it('names the period whose pay type or payslip stops a late day', () => {
    const october = { salary_run_id: 'run-oct', status: 'booked', period_year: 2026, period_month: 10 }
    const november = { salary_run_id: 'run-nov', status: 'draft', period_year: 2026, period_month: 11 }
    const base = { carried_to_run_id: 'run-nov', late_dates: ['2026-10-19'], salary_run: november, period_salary_run: october }
    expect(registerRefusalMessageSv('SALARY_REGISTER_LATE_DAY_REFUSED', { ...base, reason: 'pay_type_changed' }, 'dashboard')).toBe(
      'Den anställde hade en annan lönetyp (månadslön eller timlön) i lönekörning 2026-10 (bokförd) än på lönekörning 2026-11 (utkast). ' +
        'Dagarna 2026-10-19 kan då inte räknas om i en senare körning: lägg in skillnaden som en egen rad på lönebeskedet.',
    )
    expect(registerRefusalMessageSv('SALARY_REGISTER_LATE_DAY_REFUSED', { ...base, reason: 'not_paid_then' }, 'dashboard')).toBe(
      'Den anställde fick ingen lön i lönekörning 2026-10 (bokförd), så det finns inget utbetalt för dagarna 2026-10-19 att dra av i efterhand.',
    )
  })

  it('is null for any other code', () => {
    expect(registerRefusalMessageSv('VALIDATION_ERROR', { field: 'x' }, 'api')).toBeNull()
    expect(registerRefusalMessageSv('SALARY_REGISTER_DATES_LOCKED_BY_RUN', undefined, 'api')).toBeNull()
  })
})

describe('planRegisterUpsert: several runs in one month', () => {
  // Two runs of November share its window: the hourly staff's, booked on the
  // 5th, and the monthly staff's, still a draft.
  const BOOKED_HOURLY = run({ id: 'run-hourly', status: 'booked', period_year: 2026, period_month: 11 })
  const DRAFT_MONTHLY = run({ id: 'run-monthly', status: 'draft', period_year: 2026, period_month: 11 })

  beforeEach(() => {
    process.env.SALARY_EXTRA_RUNS_COMPANY_IDS = COMPANY_ID
  })

  afterEach(() => {
    if (rolloutBefore === undefined) delete process.env.SALARY_EXTRA_RUNS_COMPANY_IDS
    else process.env.SALARY_EXTRA_RUNS_COMPANY_IDS = rolloutBefore
  })

  it("lets the employee's own draft run read a day the other run of the period already booked past", async () => {
    mock.enqueue({ data: [BOOKED_HOURLY, DRAFT_MONTHLY] })
    mock.enqueue({ data: [{ salary_run_id: 'run-monthly' }] }) // the employee is on the monthly run
    mock.enqueue({ data: [] })
    const result = await upsert(['2026-11-10'])
    expect(carriedTo(result)).toEqual({ '2026-11-10': null })
  })

  it("still locks the day for an employee on the booked run", async () => {
    mock.enqueue({ data: [BOOKED_HOURLY, DRAFT_MONTHLY] })
    mock.enqueue({ data: [{ salary_run_id: 'run-hourly' }] })
    mock.enqueue({ data: [] })
    const result = await upsert(['2026-11-10'])
    expect(result).toMatchObject({ ok: false, code: 'SALARY_REGISTER_DATES_LOCKED_BY_RUN', details: { salary_run_id: 'run-hourly' } })
  })

  describe('a day between two windows', () => {
    // October paid two groups in two booked runs, both reading September; the
    // employee is on the second. November, booked, reads November.
    const OCTOBER_HOURLY = { ...BOOKED_OCTOBER_READS_SEPTEMBER, id: 'run-oct-hourly' }
    const OCTOBER_MONTHLY = { ...BOOKED_OCTOBER_READS_SEPTEMBER, id: 'run-oct-monthly' }
    const BOOKED_NOVEMBER = { ...DRAFT_NOVEMBER, status: 'booked' }

    it("is a late day of the employee's own October run, never of the other group's", async () => {
      mock.enqueue({ data: [OCTOBER_HOURLY, OCTOBER_MONTHLY, BOOKED_NOVEMBER, DRAFT_DECEMBER] })
      mock.enqueue({ data: [{ salary_run_id: 'run-oct-monthly' }, { salary_run_id: 'run-dec' }] })
      mock.enqueue({ data: [] })
      mock.enqueue(payslips(['run-dec'], ['run-oct-monthly']))
      const carried = await upsert(['2026-10-19'], { absenceType: 'vab', carriedToRunId: 'run-dec' })
      expect(carriedTo(carried)).toEqual({ '2026-10-19': 'run-dec' })
    })

    it("resolves to the last version of the employee's chain, refused when that correction left the employee off", async () => {
      const CORRECTED_MONTHLY = { ...OCTOBER_MONTHLY, status: 'corrected' }
      const MONTHLY_CORRECTION = { ...OCTOBER_MONTHLY, id: 'run-oct-monthly-c1', corrects_run_id: 'run-oct-monthly' }
      mock.enqueue({ data: [OCTOBER_HOURLY, CORRECTED_MONTHLY, MONTHLY_CORRECTION, BOOKED_NOVEMBER, DRAFT_DECEMBER] })
      mock.enqueue({ data: [{ salary_run_id: 'run-oct-monthly' }, { salary_run_id: 'run-dec' }] })
      mock.enqueue({ data: [] })
      mock.enqueue(payslips(['run-dec'], ['run-oct-monthly']))
      const carried = await upsert(['2026-10-19'], { absenceType: 'vab', carriedToRunId: 'run-dec' })
      expect(carried).toMatchObject({
        ok: false,
        code: 'SALARY_REGISTER_LATE_DAY_REFUSED',
        details: { reason: 'not_paid_then', period_salary_run: { salary_run_id: 'run-oct-monthly-c1' } },
      })
    })

    it("is a late day of the month's other run when that run paid the employee after a correction left them off", async () => {
      // The correction took the employee off the monthly run, and October's
      // other run paid their monthly salary instead.
      const CORRECTED_MONTHLY = { ...OCTOBER_MONTHLY, status: 'corrected' }
      const MONTHLY_CORRECTION = { ...OCTOBER_MONTHLY, id: 'run-oct-monthly-c1', corrects_run_id: 'run-oct-monthly' }
      mock.enqueue({ data: [OCTOBER_HOURLY, CORRECTED_MONTHLY, MONTHLY_CORRECTION, BOOKED_NOVEMBER, DRAFT_DECEMBER] })
      mock.enqueue({
        data: [{ salary_run_id: 'run-oct-monthly' }, { salary_run_id: 'run-oct-hourly' }, { salary_run_id: 'run-dec' }],
      })
      mock.enqueue({ data: [] })
      mock.enqueue(payslips(['run-dec'], ['run-oct-hourly']))
      const carried = await upsert(['2026-10-19'], { absenceType: 'vab', carriedToRunId: 'run-dec' })
      expect(carriedTo(carried)).toEqual({ '2026-10-19': 'run-dec' })
    })
  })
})
