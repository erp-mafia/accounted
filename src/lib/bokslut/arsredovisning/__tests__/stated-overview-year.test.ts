/**
 * A year of the flerårsöversikt as the person states it: which figures it
 * takes, how the stored years are read and changed one at a time, and how the
 * form reads back what is typed in kronor or in thousands of kronor.
 */
import { describe, expect, it } from 'vitest'
import {
  mergeStatedOverviewYears,
  normalizeStatedOverviewYears,
  overviewAmountIssue,
  overviewSoliditetIssue,
  overviewYearDraft,
  readOverviewYearDraft,
  type OverviewYearDraft,
  type StatedOverviewYear,
  type StatedOverviewYears,
} from '../stated-overview-year'

const YEAR_2023: StatedOverviewYear = {
  period_start: '2023-01-01',
  period_end: '2023-12-31',
  net_revenue: 1_520_400,
  result_after_financial: -41_500,
  soliditet_pct: 45.3,
}
const YEAR_2022: StatedOverviewYear = {
  period_start: '2022-01-01',
  period_end: '2022-12-31',
  net_revenue: 900_000,
  result_after_financial: 12_000,
  soliditet_pct: 38,
  balance_sheet_total: 610_000,
}

/** The years as the narrative row holds them: by their last day. */
const stored = (...years: StatedOverviewYear[]): StatedOverviewYears =>
  Object.fromEntries(years.map(({ period_end, ...figures }) => [period_end, figures]))

describe('the figures a stated year takes', () => {
  it('takes whole kronor, a loss negative, and refuses öre and amounts out of range', () => {
    expect(overviewAmountIssue(0)).toBeNull()
    expect(overviewAmountIssue(-41_500)).toBeNull()
    expect(overviewAmountIssue(1_520_400.5)).toMatch(/hela kronor/)
    expect(overviewAmountIssue(Number.NaN)).toMatch(/hela kronor/)
    expect(overviewAmountIssue(1_000_000_000_000)).toMatch(/för stort/)
    expect(overviewAmountIssue(-1_000_000_000_000)).toMatch(/för stort/)
  })

  it('takes a soliditet in percent with one decimal at most, negative when the equity is, never over 100', () => {
    for (const percent of [0, 45.3, 100, -4.2, -350, 0.1, 33.3, 66.7]) expect(overviewSoliditetIssue(percent)).toBeNull()
    expect(overviewSoliditetIssue(45.35)).toMatch(/en decimal/)
    expect(overviewSoliditetIssue(100.1)).toMatch(/100 procent/)
    expect(overviewSoliditetIssue(-1_000_001)).toMatch(/för låg/)
    expect(overviewSoliditetIssue(Number.POSITIVE_INFINITY)).toMatch(/en decimal/)
  })
})

describe('the stored years', () => {
  it('reads them newest first', () => {
    expect(normalizeStatedOverviewYears(stored(YEAR_2022, YEAR_2023))).toEqual([YEAR_2023, YEAR_2022])
  })

  it('reads a column that is not there, or holds no years, as nothing stated', () => {
    for (const nothing of [undefined, null, {}, 'x', [], [YEAR_2023]]) expect(normalizeStatedOverviewYears(nothing)).toEqual([])
  })

  it('leaves out an entry that is not a whole stated year: half a year never prints', () => {
    const { net_revenue: _net, ...withoutSales } = YEAR_2023
    const { soliditet_pct: _pct, ...withoutSoliditet } = YEAR_2023
    const broken = [
      null,
      'x',
      withoutSales,
      withoutSoliditet,
      { ...YEAR_2023, net_revenue: '1520400' },
      { ...YEAR_2023, net_revenue: 1_520_400.5 },
      { ...YEAR_2023, soliditet_pct: 145.3 },
      { ...YEAR_2023, period_start: '2023-02-30' },
      { ...YEAR_2023, period_start: '2024-01-01' },
    ]
    for (const entry of broken) {
      expect(normalizeStatedOverviewYears({ ...stored(YEAR_2022), '2023-12-31': entry })).toEqual([YEAR_2022])
    }
    expect(normalizeStatedOverviewYears({ ...stored(YEAR_2022), '2023': YEAR_2023 })).toEqual([YEAR_2022])
  })

  it('keeps a first year of one day', () => {
    const oneDay = { ...YEAR_2023, period_start: '2023-12-31' }
    expect(normalizeStatedOverviewYears(stored(oneDay))).toEqual([oneDay])
  })

  it('keeps nothing but the figures of the year', () => {
    expect(normalizeStatedOverviewYears({ '2023-12-31': { ...YEAR_2023, note: 'x', balance_sheet_total: null } })).toEqual([YEAR_2023])
  })
})

describe('a save of one year', () => {
  const [FIGURES_2023, FIGURES_2022] = [stored(YEAR_2023)['2023-12-31'], stored(YEAR_2022)['2022-12-31']]

  it('adds or replaces that year and leaves the others, so a page opened before them cannot take them away', () => {
    expect(mergeStatedOverviewYears(undefined, { '2023-12-31': FIGURES_2023 })).toEqual(stored(YEAR_2023))
    expect(mergeStatedOverviewYears(stored(YEAR_2022), { '2023-12-31': FIGURES_2023 })).toEqual(stored(YEAR_2023, YEAR_2022))
    expect(mergeStatedOverviewYears(stored(YEAR_2023, YEAR_2022), { '2022-12-31': { ...FIGURES_2022, net_revenue: 1 } })).toEqual(
      stored(YEAR_2023, { ...YEAR_2022, net_revenue: 1 }),
    )
  })

  it('replaces the whole year: a balansomslutning not sent is gone', () => {
    const { balance_sheet_total: _total, ...without } = FIGURES_2022
    expect(mergeStatedOverviewYears(stored(YEAR_2022), { '2022-12-31': without })).toEqual({ '2022-12-31': without })
  })

  it('takes away a year sent as null, and all of them when the field is null', () => {
    expect(mergeStatedOverviewYears(stored(YEAR_2023, YEAR_2022), { '2022-12-31': null })).toEqual(stored(YEAR_2023))
    expect(mergeStatedOverviewYears(stored(YEAR_2023), { '2021-12-31': null })).toEqual(stored(YEAR_2023))
    expect(mergeStatedOverviewYears(stored(YEAR_2023, YEAR_2022), null)).toEqual({})
  })
})

/** What the form reads: the year, or its fields left empty and wrong. */
function read(
  draft: Partial<OverviewYearDraft>,
  options: { stated?: StatedOverviewYear | null; thousands?: boolean; k3?: boolean } = {},
) {
  const { stated = null, thousands = false, k3 = false } = options
  return readOverviewYearDraft(
    { ...overviewYearDraft('2023-01-01', stated, thousands), ...draft },
    { periodEnd: '2023-12-31', stated, thousands, withBalanceSheetTotal: k3 },
  )
}

const TYPED = { net_revenue: '1 520 400', result_after_financial: '-41 500', soliditet_pct: '45,3' }

describe('the form of a stated year', () => {
  it('opens empty for a year that is not stated yet', () => {
    expect(overviewYearDraft('2023-01-01', null, false)).toEqual({
      period_start: '2023-01-01',
      net_revenue: '',
      result_after_financial: '',
      balance_sheet_total: '',
      soliditet_pct: '',
    })
  })

  it('reads kronor and percent as they are typed', () => {
    expect(read(TYPED)).toEqual({ year: YEAR_2023 })
    // A percent sign after the figure, a dot for the comma, a real minus sign.
    expect(read({ ...TYPED, result_after_financial: '−41 500', soliditet_pct: '45.3 %' })).toEqual({ year: YEAR_2023 })
  })

  it('reads thousands of kronor when the table shows them', () => {
    expect(read({ ...TYPED, net_revenue: '1 520', result_after_financial: '-42' }, { thousands: true })).toEqual({
      year: { ...YEAR_2023, net_revenue: 1_520_000, result_after_financial: -42_000 },
    })
  })

  it('names every field left empty, balansomslutning only for K3', () => {
    expect(read({})).toEqual({
      year: null,
      empty: ['net_revenue', 'result_after_financial', 'soliditet_pct'],
      invalid: [],
    })
    expect(read(TYPED, { k3: true })).toEqual({ year: null, empty: ['balance_sheet_total'], invalid: [] })
    expect(read({ ...TYPED, period_start: '' })).toEqual({ year: null, empty: ['period_start'], invalid: [] })
  })

  it('names every field that is not a figure the table can hold', () => {
    expect(
      read(
        { period_start: '2023-02-30', net_revenue: '1 520 400,50', result_after_financial: 'vinst', balance_sheet_total: '-1', soliditet_pct: '45,35' },
        { k3: true },
      ),
    ).toEqual({
      year: null,
      empty: [],
      invalid: ['period_start', 'net_revenue', 'result_after_financial', 'balance_sheet_total', 'soliditet_pct'],
    })
    // In thousands of kronor the table prints no decimals.
    expect(read({ ...TYPED, net_revenue: '1 520,4', result_after_financial: '-42' }, { thousands: true })).toMatchObject({
      year: null,
      invalid: ['net_revenue'],
    })
    expect(read({ ...TYPED, soliditet_pct: '101' })).toMatchObject({ invalid: ['soliditet_pct'] })
    // A year does not start after it ends; a first year may be one day.
    expect(read({ ...TYPED, period_start: '2024-01-01' })).toMatchObject({ invalid: ['period_start'] })
    expect(read({ ...TYPED, period_start: '2023-12-31' })).toEqual({ year: { ...YEAR_2023, period_start: '2023-12-31' } })
  })

  it('keeps a balansomslutning stated before when the report does not show it', () => {
    const stated = { ...YEAR_2023, balance_sheet_total: 610_499 }
    expect(read({ net_revenue: '1' }, { stated })).toEqual({ year: { ...stated, net_revenue: 1 } })
  })

  it('takes a balansomslutning in K3, 0 kr included, and states none in K2', () => {
    expect(read({ ...TYPED, balance_sheet_total: '610 000' }, { k3: true })).toEqual({ year: { ...YEAR_2023, balance_sheet_total: 610_000 } })
    expect(read({ ...TYPED, balance_sheet_total: '0' }, { k3: true })).toEqual({ year: { ...YEAR_2023, balance_sheet_total: 0 } })
    expect(read({ ...TYPED, balance_sheet_total: '610 000' })).toEqual({ year: YEAR_2023 })
  })

  it('opens on the figures as the table shows them and reads them back unchanged, in kronor and in thousands', () => {
    for (const thousands of [false, true]) {
      expect(read({}, { stated: YEAR_2023, thousands })).toEqual({ year: YEAR_2023 })
      const k3 = { ...YEAR_2023, balance_sheet_total: 610_499 }
      expect(read({}, { stated: k3, thousands, k3: true })).toEqual({ year: k3 })
    }
  })

  it('keeps the kronor of a figure left alone in thousands, and takes the thousands typed for one that is changed', () => {
    // 1 520 400 kr shows as 1 520 tkr: only the changed result becomes whole thousands.
    expect(read({ result_after_financial: '-40' }, { stated: YEAR_2023, thousands: true })).toEqual({
      year: { ...YEAR_2023, result_after_financial: -40_000 },
    })
  })
})
