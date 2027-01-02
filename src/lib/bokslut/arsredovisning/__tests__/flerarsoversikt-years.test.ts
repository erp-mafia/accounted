/**
 * Which years of the flerårsöversikt a person can state: the ones it has
 * room for that are not in the books, going back from the comparison year.
 * The report prints by the rule, the editor offers by it and a save is
 * refused by it, so each is held against the same years here.
 */
import { describe, expect, it } from 'vitest'
import {
  missingOverviewYears,
  overviewYearsRefusal,
  unplacedOverviewYears,
  withStatedOverviewYears,
  type RecordedOverviewYear,
} from '../flerarsoversikt-years'
import type { StatedOverviewYear } from '../stated-overview-year'
import type { FlerarsoversiktRow } from '../types'

/** The report's own year; its link to the year before it is what the period row carries. */
const report = (period_start = '2026-01-01') => ({ period_start }) as Parameters<typeof missingOverviewYears>[0]

const recorded = (period_start: string, period_end: string, extra: Partial<RecordedOverviewYear> = {}): RecordedOverviewYear => ({
  id: `fp-${period_end}`,
  name: period_end.slice(0, 4),
  period_start,
  period_end,
  has_figures: true,
  first: false,
  ...extra,
})

const stated = (period_start: string, period_end: string, extra: Partial<StatedOverviewYear> = {}): StatedOverviewYear => ({
  period_start,
  period_end,
  net_revenue: 520_000,
  result_after_financial: 41_000,
  soliditet_pct: 45.3,
  ...extra,
})

const Y2025 = recorded('2025-01-01', '2025-12-31')
const S2024 = stated('2024-01-01', '2024-12-31')
const S2023 = stated('2023-01-01', '2023-12-31')

/** The slots as [start, end, stated or not]. */
const slots = (...args: Parameters<typeof missingOverviewYears>) =>
  missingOverviewYears(...args).map((slot) => [slot.period_start, slot.period_end, slot.stated !== null])

describe('the years that can be stated', () => {
  it('offers the year before the comparison year, then the one before it, then no more', () => {
    expect(slots(report(), [Y2025], [])).toEqual([['2024-01-01', '2024-12-31', false]])
    expect(slots(report(), [Y2025], [S2024])).toEqual([
      ['2024-01-01', '2024-12-31', true],
      ['2023-01-01', '2023-12-31', false],
    ])
    expect(slots(report(), [Y2025], [S2024, S2023])).toEqual([
      ['2024-01-01', '2024-12-31', true],
      ['2023-01-01', '2023-12-31', true],
    ])
  })

  it('names a year as Accounted would', () => {
    expect(missingOverviewYears(report(), [Y2025], [])[0].name).toBe('Räkenskapsår 2024')
    const broken = [recorded('2024-07-01', '2025-06-30')]
    expect(missingOverviewYears(report('2025-07-01'), broken, [])[0]).toMatchObject({
      name: 'Räkenskapsår 2023/2024',
      period_start: '2023-07-01',
      period_end: '2024-06-30',
      recorded: false,
    })
  })

  it('never offers a year with figures in the books: it passes it to the next one', () => {
    const Y2024 = recorded('2024-01-01', '2024-12-31')
    expect(slots(report(), [Y2025, Y2024], [])).toEqual([['2023-01-01', '2023-12-31', false]])
    // Stated before the year came into the books: the books' year is passed all the same.
    expect(slots(report(), [Y2025, Y2024], [S2024, S2023])).toEqual([['2023-01-01', '2023-12-31', true]])
    const Y2023 = recorded('2023-01-01', '2023-12-31')
    expect(slots(report(), [Y2025, Y2024, Y2023], [S2024, S2023])).toEqual([])
  })

  it('offers a year that is in Accounted without figures, on its own dates', () => {
    const empty = recorded('2023-09-01', '2024-12-31', { has_figures: false, name: 'Första året' })
    expect(missingOverviewYears(report(), [Y2025, empty], [])).toEqual([
      { name: 'Första året', period_start: '2023-09-01', period_end: '2024-12-31', recorded: true, stated: null },
    ])
    // Another start than its own is another year: it is not taken.
    expect(slots(report(), [Y2025, empty], [stated('2024-01-01', '2024-12-31')])).toEqual([['2023-09-01', '2024-12-31', false]])
    expect(slots(report(), [Y2025, empty], [stated('2023-09-01', '2024-12-31')])).toEqual([
      ['2023-09-01', '2024-12-31', true],
      ['2022-09-01', '2023-08-31', false],
    ])
  })

  it('offers nothing without the comparison year in Accounted', () => {
    expect(slots(report(), [], [S2024])).toEqual([])
    // A gap: the year in Accounted does not end the day before the report's own starts.
    expect(slots(report(), [recorded('2024-01-01', '2024-12-31')], [S2023])).toEqual([])
  })

  it('offers nothing before the company\'s first year', () => {
    expect(slots(report(), [{ ...Y2025, first: true }], [])).toEqual([])
    // Another start than the first of a month is a first year's (BFL 3 kap. 1 and 3 §§).
    expect(slots(report(), [recorded('2025-03-14', '2025-12-31')], [])).toEqual([])
    expect(slots(report(), [Y2025], [stated('2024-03-14', '2024-12-31')])).toEqual([['2024-03-14', '2024-12-31', true]])
    const emptyFirst = recorded('2024-01-01', '2024-12-31', { has_figures: false, first: true })
    expect(slots(report(), [Y2025, emptyFirst], [S2024])).toEqual([['2024-01-01', '2024-12-31', true]])
  })

  it('takes a shortened and an extended year on the dates stated', () => {
    const short = stated('2024-07-01', '2024-12-31')
    expect(slots(report(), [Y2025], [short])).toEqual([
      ['2024-07-01', '2024-12-31', true],
      ['2023-07-01', '2024-06-30', false],
    ])
    const long = stated('2023-07-01', '2024-12-31')
    expect(slots(report(), [Y2025], [long, stated('2022-07-01', '2023-06-30')])).toEqual([
      ['2023-07-01', '2024-12-31', true],
      ['2022-07-01', '2023-06-30', true],
    ])
  })

  it('does not take a stated year that no longer ends where the next one starts', () => {
    // The comparison year was changed to start on 1 July after 2024 was stated.
    expect(slots(report(), [recorded('2025-07-01', '2025-12-31')], [S2024])).toEqual([['2024-07-01', '2025-06-30', false]])
    // Nor the older of two when the newer one is gone.
    expect(slots(report(), [Y2025], [S2023])).toEqual([['2024-01-01', '2024-12-31', false]])
  })

  it('keeps a year between two in the books clear of the older one', () => {
    const Y2023 = recorded('2023-01-01', '2023-12-31')
    expect(slots(report(), [Y2025, Y2023], [])).toEqual([['2024-01-01', '2024-12-31', false]])
    expect(slots(report(), [Y2025, Y2023], [S2024])).toEqual([['2024-01-01', '2024-12-31', true]])
    // An older year that ends inside the twelve months cuts the proposal short.
    const long2023 = recorded('2023-01-01', '2024-03-31')
    expect(slots(report(), [Y2025, long2023], [])).toEqual([['2024-04-01', '2024-12-31', false]])
    expect(slots(report(), [Y2025, long2023], [S2024])).toEqual([['2024-04-01', '2024-12-31', false]])
  })
})

describe('a stated year the report does not print', () => {
  const unplaced = (years: readonly RecordedOverviewYear[], figures: readonly StatedOverviewYear[]) =>
    unplacedOverviewYears(missingOverviewYears(report(), years, figures), years, figures).map((year) => year.period_end)

  it('is named when the years around it have changed', () => {
    expect(unplaced([recorded('2025-07-01', '2025-12-31')], [S2024, S2023])).toEqual(['2024-12-31', '2023-12-31'])
    expect(unplaced([Y2025], [S2023])).toEqual(['2023-12-31'])
  })

  it('is not named when it prints, or when the books have got its figures since', () => {
    expect(unplaced([Y2025], [S2024, S2023])).toEqual([])
    expect(unplaced([Y2025, recorded('2024-01-01', '2024-12-31')], [S2024, S2023])).toEqual([])
  })

  it('is named when the books have got another year that ends on the same day', () => {
    // Stated for eighteen months; the books hold its last twelve.
    const long = stated('2023-07-01', '2024-12-31')
    expect(unplaced([Y2025, recorded('2024-01-01', '2024-12-31')], [long])).toEqual(['2024-12-31'])
  })
})

describe('the rows of the table', () => {
  const row = (year: string, extra: Partial<FlerarsoversiktRow> = {}): FlerarsoversiktRow => ({
    year,
    net_revenue: 1_000,
    result_after_financial: 100,
    soliditet_pct: 50,
    ...extra,
  })
  const period = (year: string) => ({ period_start: `${year}-01-01` })

  it('puts the stated years before the ones in the books, oldest first, and says that they are stated', () => {
    const missing = missingOverviewYears(report(), [Y2025], [S2024, S2023])
    const books = [row('2025'), row('2026')]
    expect(withStatedOverviewYears(books, [period('2025'), period('2026')], missing, false)).toEqual([
      {
        year: 'Räkenskapsår 2023',
        net_revenue: 520_000,
        result_after_financial: 41_000,
        soliditet_pct: 45.3,
        stated: { period_start: '2023-01-01', period_end: '2023-12-31' },
      },
      {
        year: 'Räkenskapsår 2024',
        net_revenue: 520_000,
        result_after_financial: 41_000,
        soliditet_pct: 45.3,
        stated: { period_start: '2024-01-01', period_end: '2024-12-31' },
      },
      ...books,
    ])
  })

  it('leaves the rows as they are without a stated year', () => {
    const books = [row('2025'), row('2026')]
    expect(withStatedOverviewYears(books, [period('2025'), period('2026')], missingOverviewYears(report(), [Y2025], []), false)).toEqual(books)
  })

  it('shows balansomslutning in K3 only', () => {
    const missing = missingOverviewYears(report(), [Y2025], [{ ...S2024, balance_sheet_total: 610_000 }])
    const books = [row('2025'), row('2026')]
    const periods = [period('2025'), period('2026')]
    expect(withStatedOverviewYears(books, periods, missing, true)[0].balance_sheet_total).toBe(610_000)
    expect(withStatedOverviewYears(books, periods, missing, false)[0]).not.toHaveProperty('balance_sheet_total')
  })

  it('takes the place of a year in Accounted without figures', () => {
    const empty = recorded('2024-01-01', '2024-12-31', { has_figures: false, name: '2024' })
    const missing = missingOverviewYears(report(), [Y2025, empty], [S2024])
    const books = [row('2024', { net_revenue: 0, result_after_financial: 0, soliditet_pct: null }), row('2025'), row('2026')]
    const rows = withStatedOverviewYears(books, [period('2024'), period('2025'), period('2026')], missing, false)
    expect(rows.map((r) => [r.year, r.net_revenue, r.stated !== undefined])).toEqual([
      ['2024', 520_000, true],
      ['2025', 1_000, false],
      ['2026', 1_000, false],
    ])
  })

  it('shows four years: a year stated between two in the books pushes out the oldest', () => {
    const years = [Y2025, recorded('2023-01-01', '2023-12-31'), recorded('2022-01-01', '2022-12-31')]
    const books = ['2022', '2023', '2025', '2026'].map((year) => row(year))
    const rows = withStatedOverviewYears(books, ['2022', '2023', '2025', '2026'].map(period), missingOverviewYears(report(), years, [S2024]), false)
    expect(rows.map((r) => r.year)).toEqual(['2023', 'Räkenskapsår 2024', '2025', '2026'])
  })
})

describe('a save of stated years', () => {
  /** A save that sends `sent` where `kept` is stated already; both newest first. */
  const refusal = (
    years: readonly RecordedOverviewYear[],
    sent: readonly StatedOverviewYear[],
    { kept = [], k3 = false }: { kept?: readonly StatedOverviewYear[]; k3?: boolean } = {},
  ) =>
    overviewYearsRefusal({
      report: report(),
      k3,
      recorded: years,
      stated: [...sent, ...kept].sort((a, b) => b.period_end.localeCompare(a.period_end)),
      sent: sent.map((year) => year.period_end),
    })
  const rule = (...args: Parameters<typeof refusal>) => refusal(...args)?.rule ?? null

  it('takes the years the table is missing, one or both, and a save that states none', () => {
    expect(rule([Y2025], [])).toBeNull()
    expect(rule([Y2025], [S2024])).toBeNull()
    expect(rule([Y2025], [S2024, S2023])).toBeNull()
    expect(rule([], [])).toBeNull()
  })

  it('refuses a year when the one before the report\'s own is not in Accounted', () => {
    expect(refusal([], [S2024])).toMatchObject({ rule: 'no_previous_year', messageSv: expect.stringContaining('ÅRL 3 kap. 5 §') })
  })

  it('refuses a year that is in the books, the comparison year included', () => {
    const Y2024 = recorded('2024-01-01', '2024-12-31')
    expect(refusal([Y2025, Y2024], [S2024])).toMatchObject({
      rule: 'not_the_missing_year',
      details: { expected: { period_end: '2023-12-31' } },
    })
    expect(rule([Y2025], [stated('2025-01-01', '2025-12-31')])).toBe('not_the_missing_year')
  })

  it('refuses the older year without the one after it, and takes it once that one is stated', () => {
    expect(rule([Y2025], [S2023])).toBe('not_the_missing_year')
    expect(rule([Y2025], [S2023], { kept: [S2024] })).toBeNull()
  })

  it('judges the years sent, not the ones left as they were', () => {
    // 2022 lost its place when the comparison year was changed: it stays until it is taken away.
    expect(rule([Y2025], [S2024], { kept: [stated('2022-01-01', '2022-12-31')] })).toBeNull()
    expect(rule([Y2025], [], { kept: [S2023] })).toBeNull()
  })

  it('asks a K3 year for its balansomslutning, which a K2 year does not show', () => {
    expect(rule([Y2025], [S2024], { k3: true })).toBe('balance_sheet_total_missing')
    expect(rule([Y2025], [{ ...S2024, balance_sheet_total: 0 }], { k3: true })).toBeNull()
    expect(rule([Y2025], [{ ...S2023, balance_sheet_total: 610_000 }], { k3: true, kept: [S2024] })).toBeNull()
    expect(rule([Y2025], [{ ...S2024, balance_sheet_total: 610_000 }])).toBeNull()
  })

  it('refuses a year when the table has no room or the company had no year before', () => {
    const Y2024 = recorded('2024-01-01', '2024-12-31')
    const Y2023 = recorded('2023-01-01', '2023-12-31')
    expect(rule([Y2025, Y2024, Y2023], [stated('2022-01-01', '2022-12-31')])).toBe('no_year_missing')
    expect(rule([{ ...Y2025, first: true }], [S2024])).toBe('no_year_missing')
    expect(rule([Y2025], [stated('2024-03-14', '2024-12-31'), stated('2023-01-01', '2024-03-13')])).toBe('start_not_first_of_month')
  })

  it('holds a year that is in Accounted without figures to its own dates', () => {
    const empty = recorded('2023-09-01', '2024-12-31', { has_figures: false })
    expect(rule([Y2025, empty], [stated('2023-09-01', '2024-12-31')])).toBeNull()
    expect(refusal([Y2025, empty], [S2024])).toMatchObject({
      rule: 'not_the_missing_year',
      details: { expected: { period_start: '2023-09-01', period_end: '2024-12-31' } },
    })
  })

  it('takes a shortened and an extended year, up to 18 months (BFL 3 kap. 3 §)', () => {
    expect(rule([Y2025], [stated('2024-10-01', '2024-12-31')])).toBeNull()
    expect(rule([Y2025], [stated('2023-07-01', '2024-12-31')])).toBeNull()
    expect(refusal([Y2025], [stated('2023-06-01', '2024-12-31')])).toMatchObject({
      rule: 'exceeds_18_months',
      messageSv: expect.stringContaining('18 månader'),
    })
  })

  it('takes another start than the first of a month for the oldest year only: the company\'s first', () => {
    expect(rule([Y2025], [stated('2024-03-14', '2024-12-31')])).toBeNull()
    expect(rule([Y2025], [S2024, stated('2023-02-08', '2023-12-31')])).toBeNull()
    expect(rule([Y2025], [S2024, stated('2023-12-31', '2023-12-31')])).toBeNull()
    // A year before it, in Accounted or stated, says it was not the first.
    expect(rule([Y2025, recorded('2022-01-01', '2022-12-31')], [stated('2024-03-14', '2024-12-31')])).toBe('start_not_first_of_month')
    expect(rule([Y2025], [stated('2024-03-14', '2024-12-31')], { kept: [S2023] })).toBe('start_not_first_of_month')
    expect(rule([Y2025], [stated('2024-12-31', '2024-12-31')], { kept: [stated('2023-01-01', '2024-12-30')] })).toBe('start_not_first_of_month')
  })

  it('refuses a year that runs into an older one in Accounted', () => {
    const long2023 = recorded('2023-01-01', '2024-03-31', { name: '2023/2024' })
    expect(refusal([Y2025, long2023], [S2024])).toMatchObject({
      rule: 'overlaps_recorded_year',
      details: { earliest_start: '2024-04-01' },
    })
    expect(rule([Y2025, long2023], [stated('2024-04-01', '2024-12-31')])).toBeNull()
  })

  it('takes every year it lets the table print: a save it takes is a year the report places', () => {
    const cases: Array<[RecordedOverviewYear[], StatedOverviewYear[]]> = [
      [[Y2025], [S2024]],
      [[Y2025], [S2024, S2023]],
      [[Y2025], [stated('2023-07-01', '2024-12-31'), stated('2022-07-01', '2023-06-30')]],
      [[Y2025, recorded('2023-01-01', '2023-12-31')], [S2024]],
      [[Y2025, recorded('2024-01-01', '2024-12-31')], [S2023]],
      [[Y2025, recorded('2024-01-01', '2024-12-31', { has_figures: false })], [S2024, S2023]],
    ]
    for (const [years, sent] of cases) {
      expect(refusal(years, sent)).toBeNull()
      const placed = missingOverviewYears(report(), years, sent).filter((slot) => slot.stated).map((slot) => slot.stated)
      expect(placed).toEqual(sent)
    }
  })
})
