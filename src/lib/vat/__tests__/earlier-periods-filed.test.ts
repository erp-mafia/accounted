/**
 * Marking every earlier VAT period as filed in one step: which periods the
 * books cover (vatPeriodsOfBooks), where each stands (listEarlierVatPeriods)
 * and the write (markEarlierVatPeriodsFiled), which must leave filed periods
 * and declarations started through the Skatteverket connection alone, stop at
 * the period named, and give every marked period the record a manual mark
 * gives it.
 */
import { describe, it, expect } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { vatPeriodsOfBooks, vatSubmissionStateKey } from '../filing-record'
import { listEarlierVatPeriods, markEarlierVatPeriodsFiled } from '../filing-record-store'

const COMPANY = 'company-1'
const TODAY = '2026-02-20'
const FILED_AT = `${TODAY}T12:00:00.000Z`

const CALENDAR_AB = {
  entity_type: 'aktiebolag',
  fiscal_year_start_month: 1,
  vat_taxable_base_over_40m: false,
  vat_has_eu_trade: false,
  vat_filing_method: 'electronic',
  moms_period: 'quarterly',
}

const YEARS = [
  { name: '2024', period_start: '2024-01-01', period_end: '2024-12-31' },
  { name: '2025', period_start: '2025-01-01', period_end: '2025-12-31' },
  { name: '2026', period_start: '2026-01-01', period_end: '2026-12-31' },
]

interface Captured {
  kind: 'select' | 'update' | 'insert'
  payload?: unknown
  filters: unknown[][]
}

/**
 * Settings, the recorded years and the connection's submission states are
 * answered by table; the deadlines table answers from a queue, one entry per
 * awaited chain (the read first, then each write), and every deadlines chain
 * is captured with its payload and filters.
 */
function createSupabase(opts: {
  deadlines: { data?: unknown; error?: unknown }[]
  submissions?: string[]
  years?: typeof YEARS
  settings?: Record<string, unknown>
}) {
  const captured: Captured[] = []
  const submissionReads: unknown[][][] = []
  let idx = 0
  const from = (table: string) => {
    const entry: Captured = { kind: 'select', filters: [] }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const b: any = {}
    for (const m of ['select', 'order', 'range', 'limit', 'maybeSingle', 'single']) b[m] = () => b
    for (const m of ['eq', 'in', 'is', 'or', 'like']) {
      b[m] = (...args: unknown[]) => {
        entry.filters.push([m, ...args])
        return b
      }
    }
    b.update = (payload: unknown) => {
      entry.kind = 'update'
      entry.payload = payload
      return b
    }
    b.insert = (payload: unknown) => {
      entry.kind = 'insert'
      entry.payload = payload
      return b
    }
    b.then = (resolve: (v: unknown) => void) => {
      if (table === 'company_settings') return resolve({ data: opts.settings ?? CALENDAR_AB, error: null })
      if (table === 'fiscal_periods') return resolve({ data: opts.years ?? YEARS, error: null })
      if (table === 'vat_eu_trade_fiscal_years') return resolve({ data: [], error: null })
      if (table === 'extension_data') {
        submissionReads.push(entry.filters)
        const keys = opts.submissions ?? []
        return resolve({ data: keys.map((key, i) => ({ id: `x-${i}`, key })), error: null })
      }
      captured.push(entry)
      const result = opts.deadlines[idx++] ?? { data: null, error: null }
      return resolve({ data: result.data ?? null, error: result.error ?? null })
    }
    return b
  }
  return { supabase: { from } as unknown as SupabaseClient, captured, submissionReads }
}

function pendingRow(id: string, taxPeriod: string) {
  return { id, tax_period: taxPeriod, is_completed: false }
}

function filedRow(id: string, taxPeriod: string) {
  return { id, tax_period: taxPeriod, is_completed: true }
}

/** A deadline row as the write's select() returns it, completed by a manual mark today. */
function writtenRow(id: string, taxPeriod: string, type = 'moms_quarterly') {
  return {
    id,
    tax_deadline_type: type,
    tax_period: taxPeriod,
    is_completed: true,
    completed_at: FILED_AT,
    status: 'submitted',
    notes: null,
    due_date: '2026-01-01',
  }
}

describe('vatPeriodsOfBooks', () => {
  it('lists every month from the first recorded year up to and including the one named', () => {
    const years = [{ period_start: '2025-05-15', period_end: '2026-04-30' }]
    const periods = vatPeriodsOfBooks('monthly', years, { year: 2025, period: 8 })
    expect(periods).toEqual([
      { year: 2025, period: 5 },
      { year: 2025, period: 6 },
      { year: 2025, period: 7 },
      { year: 2025, period: 8 },
    ])
  })

  it('lists quarters across a year boundary from the earliest recorded year', () => {
    const years = [
      { period_start: '2025-01-01', period_end: '2025-12-31' },
      { period_start: '2024-07-01', period_end: '2024-12-31' },
    ]
    expect(vatPeriodsOfBooks('quarterly', years, { year: 2025, period: 1 })).toEqual([
      { year: 2024, period: 3 },
      { year: 2024, period: 4 },
      { year: 2025, period: 1 },
    ])
  })

  it('lists each recorded räkenskapsår by the year it ends in for helårsmoms', () => {
    const years = [
      { period_start: '2023-07-01', period_end: '2024-06-30' },
      { period_start: '2024-07-01', period_end: '2025-06-30' },
      { period_start: '2025-07-01', period_end: '2026-06-30' },
    ]
    expect(vatPeriodsOfBooks('yearly', years, { year: 2025, period: 1 })).toEqual([
      { year: 2024, period: 1 },
      { year: 2025, period: 1 },
    ])
  })

  it('skips a gap between recorded räkenskapsår', () => {
    const years = [
      { period_start: '1993-01-01', period_end: '1993-12-31' },
      { period_start: '2025-01-01', period_end: '2025-12-31' },
    ]
    expect(vatPeriodsOfBooks('quarterly', years, { year: 2025, period: 2 })).toEqual([
      { year: 1993, period: 1 },
      { year: 1993, period: 2 },
      { year: 1993, period: 3 },
      { year: 1993, period: 4 },
      { year: 2025, period: 1 },
      { year: 2025, period: 2 },
    ])
  })

  it('keeps a period shared by adjacent or overlapping years once', () => {
    const overlapping = [
      { period_start: '2024-06-01', period_end: '2024-12-31' },
      { period_start: '2024-01-01', period_end: '2024-06-30' },
    ]
    const months = vatPeriodsOfBooks('monthly', overlapping, { year: 2024, period: 12 })
    expect(months).toHaveLength(12)
    expect(months[0]).toEqual({ year: 2024, period: 1 })
    expect(months[11]).toEqual({ year: 2024, period: 12 })

    const brokenAdjacent = [
      { period_start: '2023-07-01', period_end: '2024-06-30' },
      { period_start: '2024-07-01', period_end: '2025-06-30' },
    ]
    expect(vatPeriodsOfBooks('quarterly', brokenAdjacent, { year: 2024, period: 4 })).toEqual([
      { year: 2023, period: 3 },
      { year: 2023, period: 4 },
      { year: 2024, period: 1 },
      { year: 2024, period: 2 },
      { year: 2024, period: 3 },
      { year: 2024, period: 4 },
    ])
  })

  it('counts an extended first year from the period holding its first day', () => {
    const years = [
      { period_start: '2023-05-15', period_end: '2024-12-31' },
      { period_start: '2025-01-01', period_end: '2025-12-31' },
    ]
    expect(vatPeriodsOfBooks('quarterly', years, { year: 2023, period: 4 })).toEqual([
      { year: 2023, period: 2 },
      { year: 2023, period: 3 },
      { year: 2023, period: 4 },
    ])
    expect(vatPeriodsOfBooks('quarterly', years, { year: 2025, period: 4 })).toHaveLength(11)
  })

  it('is empty without recorded years or before the books start', () => {
    expect(vatPeriodsOfBooks('monthly', [], { year: 2025, period: 1 })).toEqual([])
    expect(vatPeriodsOfBooks('quarterly', YEARS, { year: 2023, period: 4 })).toEqual([])
  })
})

describe('vatSubmissionStateKey', () => {
  it('names the period by its last month, as the Skatteverket connection stores it', () => {
    expect(vatSubmissionStateKey('2025-03-31')).toBe('submission_202503')
  })
})

describe('listEarlierVatPeriods', () => {
  it('lists every ended period of the books with where it stands', async () => {
    const { supabase, captured, submissionReads } = createSupabase({
      deadlines: [
        {
          data: [
            filedRow('d-1', '2024-Q1'),
            pendingRow('d-2', '2024-Q2'),
            // A stale pending row beside the filing record: the record wins.
            pendingRow('d-3', '2024-Q1'),
          ],
        },
      ],
      submissions: ['submission_202409'],
    })
    const periods = await listEarlierVatPeriods(supabase, COMPANY, 'quarterly', { today: TODAY })

    // 2024-Q1 through 2025-Q4; 2026-Q1 is running on TODAY and is left out.
    expect(periods.map((p) => p.tax_period)).toEqual([
      '2024-Q1', '2024-Q2', '2024-Q3', '2024-Q4', '2025-Q1', '2025-Q2', '2025-Q3', '2025-Q4',
    ])
    expect(periods.map((p) => p.state)).toEqual([
      'filed', 'unfiled', 'connection', 'unfiled', 'unfiled', 'unfiled', 'unfiled', 'unfiled',
    ])
    expect(periods[1]).toEqual({
      period_type: 'quarterly',
      year: 2024,
      period: 2,
      tax_period: '2024-Q2',
      period_start: '2024-04-01',
      period_end: '2024-06-30',
      state: 'unfiled',
    })
    // The submission states are read by an escaped prefix: `_` is a LIKE wildcard.
    expect(submissionReads[0]).toEqual(
      expect.arrayContaining([
        ['eq', 'company_id', COMPANY],
        ['eq', 'extension_id', 'skatteverket'],
        ['like', 'key', 'submission\\_%'],
      ]),
    )
    // One read of the deadlines, scoped to the company's live moms rows.
    expect(captured).toHaveLength(1)
    expect(captured[0].filters).toEqual(
      expect.arrayContaining([
        ['eq', 'company_id', COMPANY],
        ['in', 'tax_deadline_type', ['moms_monthly', 'moms_quarterly', 'moms_yearly']],
        ['is', 'dismissed_at', null],
      ]),
    )
  })

  it('reads nothing more for a company without recorded years', async () => {
    const { supabase, captured } = createSupabase({ deadlines: [], years: [] })
    expect(await listEarlierVatPeriods(supabase, COMPANY, 'monthly', { today: TODAY })).toEqual([])
    expect(captured).toHaveLength(0)
  })
})

describe('markEarlierVatPeriodsFiled', () => {
  const through2025 = { periodType: 'quarterly' as const, year: 2025, period: 2, userId: 'user-1' }

  it('marks only the unfiled periods up to the one named, the way a manual mark does', async () => {
    const { supabase, captured } = createSupabase({
      deadlines: [
        {
          data: [
            filedRow('d-q1', '2024-Q1'),
            pendingRow('d-q2', '2024-Q2'),
            pendingRow('d-25q2', '2025-Q2'),
            // Beyond the period named: never touched.
            pendingRow('d-25q3', '2025-Q3'),
          ],
        },
        { data: [writtenRow('d-q2', '2024-Q2'), writtenRow('d-25q2', '2025-Q2')] },
        { data: [writtenRow('n-1', '2024-Q4'), writtenRow('n-2', '2025-Q1')] },
      ],
      // 2024-Q3 was started through the Skatteverket connection.
      submissions: ['submission_202409'],
    })

    const result = await markEarlierVatPeriodsFiled(supabase, COMPANY, through2025, { today: TODAY })

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.marked.map((r) => r.tax_period)).toEqual(['2024-Q2', '2024-Q4', '2025-Q1', '2025-Q2'])
    expect(result.marked.every((r) => r.source === 'manual' && r.filed_on === TODAY)).toBe(true)

    // read, one update of the pending rows, one insert of the missing ones
    expect(captured.map((c) => c.kind)).toEqual(['select', 'update', 'insert'])

    const [, update, insert] = captured
    expect(update.payload).toMatchObject({ is_completed: true, completed_at: FILED_AT, status: 'submitted' })
    // The notes (and a stored reference) are left as they are.
    expect(update.payload).not.toHaveProperty('notes')
    expect(update.filters).toEqual(
      expect.arrayContaining([
        ['in', 'id', ['d-q2', 'd-25q2']],
        ['eq', 'company_id', COMPANY],
        // The guard: a row completed under us is never relabelled.
        ['eq', 'is_completed', false],
      ]),
    )

    const inserted = insert.payload as Record<string, unknown>[]
    expect(inserted.map((row) => row.tax_period)).toEqual(['2024-Q4', '2025-Q1'])
    for (const row of inserted) {
      expect(row).toMatchObject({
        company_id: COMPANY,
        user_id: 'user-1',
        is_completed: true,
        completed_at: FILED_AT,
        status: 'submitted',
        notes: null,
        tax_deadline_type: 'moms_quarterly',
        deadline_type: 'tax',
        linked_report_type: 'vat',
        is_auto_generated: true,
      })
    }
    expect(inserted[0].due_date).toBe('2025-02-12')
  })

  it('refuses a cadence other than the saved redovisningsperiod, before reading any deadline', async () => {
    const monthly = createSupabase({ deadlines: [], settings: { ...CALENDAR_AB, moms_period: 'monthly' } })
    expect(await markEarlierVatPeriodsFiled(monthly.supabase, COMPANY, through2025, { today: TODAY })).toEqual({
      ok: false,
      code: 'VAT_FILING_CADENCE_MISMATCH',
    })
    expect(monthly.captured).toHaveLength(0)

    const unset = createSupabase({ deadlines: [], settings: { ...CALENDAR_AB, moms_period: null } })
    expect(await markEarlierVatPeriodsFiled(unset.supabase, COMPANY, through2025, { today: TODAY })).toEqual({
      ok: false,
      code: 'VAT_FILING_CADENCE_MISMATCH',
    })
    expect(unset.captured).toHaveLength(0)
  })

  it('marks nothing before `from`', async () => {
    const { supabase, captured } = createSupabase({
      deadlines: [
        { data: [pendingRow('d-q1', '2024-Q1'), pendingRow('d-q4', '2024-Q4')] },
        { data: [writtenRow('d-q4', '2024-Q4')] },
        { data: [writtenRow('n-1', '2025-Q1')] },
      ],
    })
    const result = await markEarlierVatPeriodsFiled(
      supabase,
      COMPANY,
      { periodType: 'quarterly', year: 2025, period: 1, from: { year: 2024, period: 4 } },
      { today: TODAY },
    )
    expect(result.ok && result.marked.map((r) => r.tax_period)).toEqual(['2024-Q4', '2025-Q1'])
    const [, update, insert] = captured
    expect(update.filters).toContainEqual(['in', 'id', ['d-q4']])
    expect((insert.payload as Record<string, unknown>[]).map((row) => row.tax_period)).toEqual(['2025-Q1'])
  })

  it('refuses a last period that has not ended, before reading any deadline', async () => {
    const { supabase, captured } = createSupabase({ deadlines: [] })
    const result = await markEarlierVatPeriodsFiled(
      supabase,
      COMPANY,
      { periodType: 'quarterly', year: 2026, period: 1 },
      { today: TODAY },
    )
    expect(result).toEqual({ ok: false, code: 'VAT_FILING_PERIOD_NOT_ENDED' })
    expect(captured).toHaveLength(0)
  })

  it('answers nothing to mark, and writes nothing, when every period is filed or under way at Skatteverket', async () => {
    const { supabase, captured } = createSupabase({
      deadlines: [{ data: [filedRow('a', '2024-Q1'), filedRow('b', '2024-Q2'), filedRow('c', '2024-Q3')] }],
      submissions: ['submission_202412'],
    })
    const result = await markEarlierVatPeriodsFiled(
      supabase,
      COMPANY,
      { periodType: 'quarterly', year: 2024, period: 4 },
      { today: TODAY },
    )
    expect(result).toEqual({ ok: false, code: 'VAT_FILING_NOTHING_TO_MARK' })
    expect(captured.map((c) => c.kind)).toEqual(['select'])
  })

  it('plans again once when a pending row changed under the write', async () => {
    const { supabase, captured } = createSupabase({
      deadlines: [
        { data: [pendingRow('d-q1', '2024-Q1'), pendingRow('d-q2', '2024-Q2')] },
        // d-q2 was completed by the kvittens cron between the read and the write.
        { data: [writtenRow('d-q1', '2024-Q1')] },
        // Second pass: both periods are on record now; nothing is left to write.
        { data: [filedRow('d-q1', '2024-Q1'), filedRow('d-q2', '2024-Q2')] },
      ],
    })
    const result = await markEarlierVatPeriodsFiled(
      supabase,
      COMPANY,
      { periodType: 'quarterly', year: 2024, period: 2 },
      { today: TODAY },
    )
    expect(result).toMatchObject({ ok: true })
    if (!result.ok) return
    expect(result.marked.map((r) => r.tax_period)).toEqual(['2024-Q1'])
    expect(captured.map((c) => c.kind)).toEqual(['select', 'update', 'select'])
  })

  it('answers CONFLICT when another filing record keeps landing on the insert', async () => {
    const conflict = {
      code: '23505',
      message: 'duplicate key value violates unique constraint "idx_deadlines_vat_filing_period_unique"',
    }
    const { supabase } = createSupabase({
      deadlines: [{ data: [] }, { error: conflict }, { data: [] }, { error: conflict }],
    })
    const result = await markEarlierVatPeriodsFiled(
      supabase,
      COMPANY,
      { periodType: 'quarterly', year: 2024, period: 1 },
      { today: TODAY },
    )
    expect(result).toEqual({ ok: false, code: 'CONFLICT' })
  })

  it('throws any other write error', async () => {
    const { supabase } = createSupabase({
      deadlines: [{ data: [] }, { error: { code: '42501', message: 'permission denied' } }],
    })
    await expect(
      markEarlierVatPeriodsFiled(supabase, COMPANY, { periodType: 'quarterly', year: 2024, period: 1 }, { today: TODAY }),
    ).rejects.toMatchObject({ code: '42501' })
  })
})
