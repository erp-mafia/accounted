/**
 * The month's mark as filed outside Accounted, as the run page reads it
 * (readAgiFilingMark) and sets it (setDeadlineCompletion, the service behind
 * POST /api/deadlines/:id/complete). The rule for when a mark covers a pay is
 * agiPeriodMarkedFiled's, tested through the payroll checklist
 * (lib/salary/__tests__/payroll-cycle.test.ts).
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'
import { agiPeriodMarkedFiled, readAgiFilingMark } from '../agi-period-filed'
import { setDeadlineCompletion } from '../completion'

const COMPANY = '5c1f0000-0000-4000-8000-000000000001'
const DEADLINE = '5c1f0000-0000-4000-8000-0000000000d1'
const NOVEMBER = { periodYear: 2026, periodMonth: 11 }
const PAID_AT = '2026-11-11T22:56:30+00:00'

interface Row {
  id: string
  status: string
  is_completed: boolean
  completed_at: string | null
  status_changed_at: string | null
}

const OPEN: Row = {
  id: DEADLINE,
  status: 'upcoming',
  is_completed: false,
  completed_at: null,
  status_changed_at: '2026-11-18T00:00:43+00:00',
}
/** "Markera klar" under Viktiga datum: a tick with no filing date. */
const TICKED: Row = { ...OPEN, is_completed: true, completed_at: '2026-11-26T14:43:06+00:00' }
/** Ticked off before the pay went out. */
const TICKED_BEFORE: Row = { ...TICKED, completed_at: '2026-11-09T08:00:00+00:00', status_changed_at: '2026-10-18T00:00:00+00:00' }

function company(rows: Row[]) {
  const { supabase, findCalls } = createTableMockSupabase({ deadlines: { data: rows } })
  return { client: supabase as never, findCalls }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('readAgiFilingMark', () => {
  it('a month ticked off after the pay went out is marked, on the day of the tick', async () => {
    const { client, findCalls } = company([TICKED])
    expect(await readAgiFilingMark(client, COMPANY, NOVEMBER, PAID_AT)).toEqual({
      ok: true,
      mark: { deadline_id: DEADLINE, marked: true, completed_at: TICKED.completed_at },
    })
    expect(findCalls('deadlines', 'eq')).toEqual([
      ['company_id', COMPANY],
      ['tax_deadline_type', 'arbetsgivardeklaration'],
      ['tax_period', '2026-11'],
    ])
    // A deadline taken off the list neither shows nor takes a mark.
    expect(findCalls('deadlines', 'is')).toEqual([['dismissed_at', null]])
  })

  it('an open deadline can take the mark', async () => {
    const { client } = company([OPEN])
    expect(await readAgiFilingMark(client, COMPANY, NOVEMBER, PAID_AT)).toMatchObject({
      mark: { deadline_id: DEADLINE, marked: false },
    })
  })

  it('a tick from before the pay went out does not cover it', async () => {
    const { client } = company([TICKED_BEFORE])
    expect(await readAgiFilingMark(client, COMPANY, NOVEMBER, PAID_AT)).toMatchObject({
      mark: { deadline_id: DEADLINE, marked: false },
    })
  })

  it.each<[string, Row[]]>([
    ['the company has no AGI deadline for the month', []],
    ["Skatteverket's kvittens confirmed the month", [{ ...TICKED, status: 'confirmed' }]],
  ])('has nothing to show or set when %s', async (_why, rows) => {
    const { client } = company(rows)
    expect(await readAgiFilingMark(client, COMPANY, NOVEMBER, PAID_AT)).toEqual({ ok: true, mark: null })
  })

  it('a run not paid out has no mark, and nothing is read', async () => {
    const { client, findCalls } = company([TICKED])
    expect(await readAgiFilingMark(client, COMPANY, NOVEMBER, null)).toEqual({ ok: true, mark: null })
    expect(findCalls('deadlines', 'select')).toEqual([])
  })

  it('an unreadable deadline is an error, never "not marked"', async () => {
    const { supabase } = createTableMockSupabase({ deadlines: { data: null, error: { message: 'boom' } } })
    expect(await readAgiFilingMark(supabase as never, COMPANY, NOVEMBER, PAID_AT)).toMatchObject({
      ok: false,
      error: { message: 'boom' },
    })
  })
})

describe('setting the mark from the run page', () => {
  /** One deadline row that keeps what is written to it. */
  function table(start: Row) {
    let row: Record<string, unknown> = { ...start }
    const { supabase } = createTableMockSupabase({
      deadlines: (calls) => {
        const write = calls.find((c) => c.method === 'update')
        // As the client sends it: an undefined column is left out of the write.
        if (write) row = { ...row, ...JSON.parse(JSON.stringify(write.args[0])) }
        return { data: calls.some((c) => c.method === 'maybeSingle') ? row : [row] }
      },
    })
    return supabase as never
  }
  const tick = (supabase: never, isCompleted: boolean, doneOn?: string, replace?: boolean) =>
    setDeadlineCompletion(
      { supabase, companyId: COMPANY },
      { deadlineId: DEADLINE, isCompleted, doneOn, replace },
      { dryRun: false, tickRule: null },
    )

  it('marks an open month on the filing date given, and the checklist agrees', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-24T09:00:00Z'))
    const supabase = table(OPEN)
    // Filed on a day before the pay was recorded here: the press is later than both.
    await tick(supabase, true, '2026-11-10')
    expect(await readAgiFilingMark(supabase, COMPANY, NOVEMBER, PAID_AT)).toMatchObject({
      mark: { marked: true, completed_at: '2026-11-10T12:00:00.000Z' },
    })
    expect(await agiPeriodMarkedFiled(supabase, COMPANY, NOVEMBER, PAID_AT)).toEqual({ ok: true, marked: true })
  })

  it('a tick from before the pay is replaced: ticking it again alone changes nothing', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-24T09:00:00Z'))
    const supabase = table(TICKED_BEFORE)
    await tick(supabase, true, '2026-12-10')
    expect(await readAgiFilingMark(supabase, COMPANY, NOVEMBER, PAID_AT)).toMatchObject({
      mark: { marked: false, completed_at: TICKED_BEFORE.completed_at },
    })

    await tick(supabase, true, '2026-12-10', true)
    expect(await readAgiFilingMark(supabase, COMPANY, NOVEMBER, PAID_AT)).toMatchObject({
      mark: { marked: true, completed_at: '2026-12-10T12:00:00.000Z' },
    })
  })

  it('a mark dated today in the morning does not cover pay that goes out later the same morning', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-11-25T08:00:00Z'))
    const supabase = table(OPEN)
    await tick(supabase, true, '2026-11-25')
    expect(await readAgiFilingMark(supabase, COMPANY, NOVEMBER, '2026-11-25T07:30:00Z')).toMatchObject({
      mark: { marked: true, completed_at: '2026-11-25T08:00:00.000Z' },
    })
    expect(await readAgiFilingMark(supabase, COMPANY, NOVEMBER, '2026-11-25T09:00:00Z')).toMatchObject({
      mark: { marked: false },
    })
  })

  it('undoing it offers the mark again', async () => {
    const supabase = table(TICKED)
    await tick(supabase, false)
    expect(await readAgiFilingMark(supabase, COMPANY, NOVEMBER, PAID_AT)).toMatchObject({
      mark: { marked: false, completed_at: null },
    })
  })
})
