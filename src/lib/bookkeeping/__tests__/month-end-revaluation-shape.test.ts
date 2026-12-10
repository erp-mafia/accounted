import { describe, expect, it, vi } from 'vitest'
import { BookkeepingDatabaseError } from '../errors'
import {
  hasMonthEndRevaluationShape,
  hasMonthEndRevaluationShapeInYear,
  isMonthEnd,
  isMonthEndRevaluationHalf,
} from '../month-end-revaluation-shape'

const YEAR = { period_start: '2026-01-01', period_end: '2026-12-31' }
const BROKEN_YEAR = { period_start: '2026-07-01', period_end: '2027-06-30' }

describe('month-end revaluation shape', () => {
  it('knows the last day of a month', () => {
    expect(isMonthEnd('2026-02-28')).toBe(true)
    expect(isMonthEnd('2028-02-28')).toBe(false)
    expect(isMonthEnd('2028-02-29')).toBe(true)
    expect(isMonthEnd('2026-06-15')).toBe(false)
  })

  it('a revaluation on a month end before the balansdag, and its återföring the next day, are a month end\'s pair', () => {
    expect(hasMonthEndRevaluationShape({ source_id: null, entry_date: '2026-06-30' }, YEAR)).toBe(true)
    expect(hasMonthEndRevaluationShape({ source_id: 'june', entry_date: '2026-07-01' }, YEAR)).toBe(true)
    expect(hasMonthEndRevaluationShape({ source_id: null, entry_date: '2026-11-30' }, YEAR)).toBe(true)
    expect(hasMonthEndRevaluationShape({ source_id: 'november', entry_date: '2026-12-01' }, YEAR)).toBe(true)
    expect(hasMonthEndRevaluationShape({ source_id: null, entry_date: '2026-12-31' }, BROKEN_YEAR)).toBe(true)
  })

  it("the year-end close's own pair is not: the balansdag, and the återföring on the year's first day", () => {
    expect(hasMonthEndRevaluationShape({ source_id: null, entry_date: '2026-12-31' }, YEAR)).toBe(false)
    expect(hasMonthEndRevaluationShape({ source_id: 'last-year', entry_date: '2026-01-01' }, YEAR)).toBe(false)
    expect(hasMonthEndRevaluationShape({ source_id: null, entry_date: '2027-06-30' }, BROKEN_YEAR)).toBe(false)
    expect(hasMonthEndRevaluationShape({ source_id: 'last-year', entry_date: '2026-07-01' }, BROKEN_YEAR)).toBe(false)
  })

  it('nor a day that is no month end, nor a date outside the year', () => {
    expect(hasMonthEndRevaluationShape({ source_id: null, entry_date: '2026-06-15' }, YEAR)).toBe(false)
    expect(hasMonthEndRevaluationShape({ source_id: 'june', entry_date: '2026-07-02' }, YEAR)).toBe(false)
    expect(hasMonthEndRevaluationShape({ source_id: null, entry_date: '2025-12-31' }, YEAR)).toBe(false)
    expect(hasMonthEndRevaluationShape({ source_id: 'december', entry_date: '2027-01-01' }, YEAR)).toBe(false)
  })
})

type Answer = { data: unknown; error: { message: string; code?: string } | null }

/**
 * A client whose fiscal_periods read answers `year` and whose journal_entries
 * read answers `turnBack`; `from` counts the reads and `filters` keeps each
 * read's eq, in and is filters.
 */
function reader(year: Answer, turnBack: Answer = { data: [], error: null }) {
  const filters: Array<{ table: string; column: string; value: unknown }> = []
  const from = vi.fn((table: string) => {
    const builder: Record<string, unknown> = {}
    builder.select = () => builder
    builder.limit = () => builder
    for (const method of ['eq', 'in', 'is']) {
      builder[method] = (column: string, value: unknown) => {
        filters.push({ table, column, value })
        return builder
      }
    }
    builder.maybeSingle = async () => year
    builder.then = (resolve: (value: unknown) => void) => resolve(turnBack)
    return builder
  })
  return { from, filters }
}

const JUNE = { id: 'june', source_type: 'currency_revaluation', source_id: null, entry_date: '2026-06-30', fiscal_period_id: 'fy-2026' }
const JUNE_BACK = { ...JUNE, id: 'june-back', source_id: 'june', entry_date: '2026-07-01' }
const OP = 'load_month_end_revaluation_pair' as const

describe('isMonthEndRevaluationHalf', () => {
  it("a revaluation of the shape is a half while an återföring of the next day names it, posted or stornoed", async () => {
    const turnedBack = reader({ data: YEAR, error: null }, { data: [{ id: 'june-back' }], error: null })
    expect(await isMonthEndRevaluationHalf(turnedBack as never, 'company-1', JUNE, OP)).toBe(true)
    expect(turnedBack.filters.filter((f) => f.table === 'journal_entries')).toEqual([
      { table: 'journal_entries', column: 'company_id', value: 'company-1' },
      { table: 'journal_entries', column: 'fiscal_period_id', value: 'fy-2026' },
      { table: 'journal_entries', column: 'source_type', value: 'currency_revaluation' },
      { table: 'journal_entries', column: 'source_id', value: 'june' },
      { table: 'journal_entries', column: 'entry_date', value: '2026-07-01' },
      { table: 'journal_entries', column: 'status', value: ['posted', 'reversed'] },
    ])
  })

  it("a revaluation of the shape that nothing turns back is none: the year's revaluation run on a mid-year date", async () => {
    const alone = reader({ data: YEAR, error: null }, { data: [], error: null })
    expect(await isMonthEndRevaluationHalf(alone as never, 'company-1', JUNE, OP)).toBe(false)
  })

  it('an återföring of the shape is a half while the revaluation it names is of the same company and year, dated the day before', async () => {
    const supabase = reader({ data: YEAR, error: null }, { data: [{ id: 'june' }], error: null })
    expect(await isMonthEndRevaluationHalf(supabase as never, 'company-1', JUNE_BACK, OP)).toBe(true)
    expect(supabase.filters.filter((f) => f.table === 'journal_entries')).toEqual([
      { table: 'journal_entries', column: 'id', value: 'june' },
      { table: 'journal_entries', column: 'company_id', value: 'company-1' },
      { table: 'journal_entries', column: 'fiscal_period_id', value: 'fy-2026' },
      { table: 'journal_entries', column: 'source_type', value: 'currency_revaluation' },
      { table: 'journal_entries', column: 'source_id', value: null },
      { table: 'journal_entries', column: 'entry_date', value: '2026-06-30' },
      { table: 'journal_entries', column: 'status', value: ['posted', 'reversed'] },
    ])
  })

  it("an återföring of the shape naming no such revaluation is none: the year-end close's återföring moved by a date rättelse to 1 February", async () => {
    // It names the balansdag revaluation of the year before, so no revaluation
    // of its own year is dated 31 January.
    const moved = { ...JUNE_BACK, id: 'closing-back', source_id: 'closing-2025', entry_date: '2026-02-01' }
    const supabase = reader({ data: YEAR, error: null }, { data: [], error: null })
    expect(await isMonthEndRevaluationHalf(supabase as never, 'company-1', moved, OP)).toBe(false)
    expect(supabase.filters).toContainEqual({ table: 'journal_entries', column: 'entry_date', value: '2026-01-31' })

    const failed = await isMonthEndRevaluationHalf(
      reader({ data: YEAR, error: null }, { data: null, error: { message: 'connection reset', code: '08006' } }) as never,
      'company-1', JUNE_BACK, OP,
    ).catch((error: unknown) => error)
    expect(failed).toMatchObject({ name: 'BookkeepingDatabaseError', operation: OP, pgCode: '08006' })
  })

  it('answers false without the shape, reading no återföring; and with no read at all for any other source type', async () => {
    const balansdag = reader({ data: YEAR, error: null }, { data: [{ id: 'x' }], error: null })
    expect(await isMonthEndRevaluationHalf(balansdag as never, 'company-1', { ...JUNE, entry_date: '2026-12-31' }, OP)).toBe(false)
    expect(balansdag.from.mock.calls.map(([table]) => table)).toEqual(['fiscal_periods'])

    const other = reader({ data: YEAR, error: null })
    for (const sourceType of ['manual', 'correction', 'storno', null, undefined]) {
      expect(await isMonthEndRevaluationHalf(other as never, 'company-1', { ...JUNE, source_type: sourceType }, OP)).toBe(false)
    }
    expect(other.from).not.toHaveBeenCalled()
  })

  it('answers false when no year of the company holds the verifikat, and throws on a failed read of either', async () => {
    expect(await isMonthEndRevaluationHalf(reader({ data: null, error: null }) as never, 'company-1', JUNE, OP)).toBe(false)

    const yearFailed = await isMonthEndRevaluationHalf(
      reader({ data: null, error: { message: 'connection reset', code: '08006' } }) as never, 'company-1', JUNE, 'commit_entry',
    ).catch((error: unknown) => error)
    expect(yearFailed).toBeInstanceOf(BookkeepingDatabaseError)
    expect(yearFailed).toMatchObject({ operation: 'commit_entry', pgCode: '08006' })

    const turnBackFailed = await isMonthEndRevaluationHalf(
      reader({ data: YEAR, error: null }, { data: null, error: { message: 'connection reset', code: '08006' } }) as never,
      'company-1', JUNE, OP,
    ).catch((error: unknown) => error)
    expect(turnBackFailed).toMatchObject({ name: 'BookkeepingDatabaseError', operation: OP })
  })
})

describe('hasMonthEndRevaluationShapeInYear: the ordinary commit\'s check of a draft', () => {
  it('answers the shape from the year alone: a draft revaluation is refused before any återföring names it', async () => {
    const supabase = reader({ data: YEAR, error: null })
    expect(await hasMonthEndRevaluationShapeInYear(supabase as never, 'company-1', JUNE, 'commit_entry')).toBe(true)
    expect(supabase.from.mock.calls.map(([table]) => table)).toEqual(['fiscal_periods'])
  })
})
