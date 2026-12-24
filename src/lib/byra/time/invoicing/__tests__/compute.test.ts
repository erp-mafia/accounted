import { describe, expect, it } from 'vitest'
import { billClient, dueIntervals, intervalOf, type AgreementTerms, type FirmPrices, type UnbilledHours } from '../compute'

const article = (name: string, hourly_rate: number) => ({ id: `art-${name}`, type: 'tjanst', name, hourly_rate, vat_rate: 25, revenue_account: null })
const FIRM: FirmPrices = { articles: new Map([['bokslut', article('Bokslut', 1150)]]), default_hourly_rate: 900 }
const NO_PRICES: FirmPrices = { articles: new Map(), default_hourly_rate: null }

const terms = (over: Partial<AgreementTerms> = {}): AgreementTerms => ({
  model: 'hourly', hourly_rate: null, fixed_price: null, billing_interval: null, included_hours: null, activity_prices: [], starts_on: '2026-11-01', ...over,
})
const fixed = (over: Partial<AgreementTerms> = {}) => terms({ model: 'fixed', fixed_price: 3600, billing_interval: 'month', ...over })
const capped = (over: Partial<AgreementTerms> = {}) => fixed({ model: 'capped', included_hours: 4, hourly_rate: 950, ...over })

let n = 0
const hours = (worked_on: string, billable_hours: number, activity: string | null = 'Löpande bokföring', user_id = 'anna'): UnbilledHours => ({
  id: `e${String((n += 1)).padStart(4, '0')}`, user_id, activity, worked_on, billable_hours,
})
const bill = (input: Partial<Parameters<typeof billClient>[0]>) =>
  billClient({ terms: null, firm: FIRM, entries: [], through: '2026-11-30', ...input })
const brief = (result: ReturnType<typeof billClient>) => result.lines.map((line) => [line.kind, line.activity, line.above_included, line.hours, line.unit_price, line.amount])

describe('what a client pays: hourly', () => {
  it('without an agreement bills each activity at the firm\'s article for it, else the firm\'s hourly price', () => {
    const result = bill({ entries: [hours('2026-11-03', 2), hours('2026-11-10', 1.5), hours('2026-11-12', 2, 'bokslut'), hours('2026-11-13', 1, null)] })
    expect(brief(result)).toEqual([
      ['hours', 'Löpande bokföring', false, 3.5, 900, 3150],
      ['hours', 'bokslut', false, 2, 1150, 2300],
      ['hours', null, false, 1, 900, 900],
    ])
    expect(result).toMatchObject({ hours: 6.5, amount: 6350, value: 6350, included_hours: 0, waiting: null, unpriced: [] })
    expect(result.lines[1]!.article?.id).toBe('art-Bokslut')
  })

  it('takes the agreement\'s price for the activity first, then the agreement\'s price', () => {
    const agreed = terms({ hourly_rate: 950, activity_prices: [{ activity: 'Bokslut', hourly_rate: 1350 }, { activity: 'Lön', hourly_rate: null }] })
    const result = bill({ terms: agreed, entries: [hours('2026-11-03', 1), hours('2026-11-03', 1, 'bokslut'), hours('2026-11-03', 1, 'Lön')] })
    expect(result.lines.map((line) => line.unit_price)).toEqual([950, 1350, 950])
  })

  it('leaves out later days and hours that are not billed, and names what has no price', () => {
    const entries = [hours('2026-12-01', 3), hours('2026-11-02', 0), hours('2026-11-03', 2), hours('2026-11-04', 1, 'LÖPANDE bokföring')]
    const result = bill({ firm: NO_PRICES, entries })
    expect(result).toMatchObject({ lines: [], amount: 0, value: null, unpriced: ['LÖPANDE bokföring'], hours: 3 })
  })

  it('groups by activity, person or day without changing the sum', () => {
    const entries = [hours('2026-11-03', 1), hours('2026-11-03', 2, 'Löpande bokföring', 'erik'), hours('2026-11-05', 1.25)]
    const by = (groupBy: 'activity' | 'person' | 'day') => bill({ entries, groupBy })
    expect(by('activity').lines).toHaveLength(1)
    expect(by('person').lines.map((line) => [line.user_id, line.hours])).toEqual([['anna', 2.25], ['erik', 2]])
    expect(by('day').lines.map((line) => [line.from, line.hours])).toEqual([['2026-11-03', 3], ['2026-11-05', 1.25]])
    expect(new Set([by('activity').amount, by('person').amount, by('day').amount])).toEqual(new Set([3825]))
  })
})

describe('what a client pays: a fixed price', () => {
  it('bills the interval once it has ended, with or without hours, and the hours go on the same invoice', () => {
    const entry = hours('2026-11-03', 2)
    expect(bill({ terms: fixed(), entries: [entry] })).toMatchObject({
      intervals: [{ start: '2026-11-01', end: '2026-11-30' }], entry_ids: [entry.id], hours: 2, included_hours: 2, amount: 3600, value: 1800,
    })
    expect(bill({ terms: fixed() })).toMatchObject({ amount: 3600, hours: 0 })
    expect(bill({ terms: fixed(), billedIntervals: [{ start: '2026-11-01', end: '2026-11-30' }] })).toMatchObject({ amount: 0, lines: [] })
  })

  it('bills the activities it prices of their own on top', () => {
    const agreed = fixed({ activity_prices: [{ activity: 'Rådgivning', hourly_rate: 1350 }, { activity: 'Lön', hourly_rate: null }] })
    const result = bill({ terms: agreed, entries: [hours('2026-11-03', 5), hours('2026-11-04', 1, 'rådgivning'), hours('2026-11-05', 2, 'Lön')] })
    expect(brief(result)).toEqual([
      ['fixed', null, false, 0, 3600, 3600],
      ['hours', 'rådgivning', false, 1, 1350, 1350],
      ['hours', 'Lön', false, 2, 900, 1800],
    ])
  })

  it('holds the hours of an interval that has not ended, but not those billed on top of it', () => {
    const agreed = fixed({ billing_interval: 'quarter', starts_on: '2026-10-01', activity_prices: [{ activity: 'Rådgivning', hourly_rate: 1350 }] })
    const result = bill({ terms: agreed, entries: [hours('2026-10-03', 5), hours('2026-11-04', 1, 'Rådgivning')] })
    expect(result).toMatchObject({ intervals: [], amount: 1350, hours: 1, waiting: { hours: 5, until: '2026-12-31' } })
  })

  it('bills hours from before the agreement by the hour', () => {
    expect(bill({ terms: fixed(), entries: [hours('2026-10-20', 2)] })).toMatchObject({ included_hours: 0, amount: 3600 + 1800 })
  })
})

describe('what a client pays: a fixed price up to a number of hours', () => {
  it('bills the hours above it by the hour, splitting the entry that crosses the line', () => {
    const entries = [hours('2026-11-03', 3), hours('2026-11-10', 3)]
    const result = bill({ terms: capped(), entries })
    expect(brief(result)).toEqual([
      ['fixed', null, false, 0, 3600, 3600],
      ['hours', 'Löpande bokföring', true, 2, 950, 1900],
    ])
    expect(result).toMatchObject({ hours: 6, included_hours: 4, amount: 5500, value: 5700 })
    expect(result.entry_ids).toEqual(entries.map((entry) => entry.id))
  })

  it('counts each interval by itself', () => {
    const result = bill({ terms: capped({ starts_on: '2026-10-01' }), entries: [hours('2026-10-03', 5), hours('2026-11-10', 3)] })
    expect(result).toMatchObject({ included_hours: 7, amount: 3600 * 2 + 950 })
  })

  it('counts hours logged late against what the billed interval had left', () => {
    const late = bill({
      terms: capped(),
      billedIntervals: [{ start: '2026-11-01', end: '2026-11-30' }],
      billedHours: [{ activity: 'Löpande bokföring', worked_on: '2026-11-02', billable_hours: 3 }],
      entries: [hours('2026-11-20', 2)],
    })
    expect(late).toMatchObject({ intervals: [], included_hours: 1, amount: 950 })
  })
})

describe('the intervals of a fixed price', () => {
  it('are whole months counted from the first day of the agreement', () => {
    const quarter = fixed({ billing_interval: 'quarter', starts_on: '2026-11-01' })
    expect(intervalOf(quarter, '2027-01-31')).toEqual({ start: '2026-11-01', end: '2027-01-31' })
    expect(intervalOf(quarter, '2027-02-01')).toEqual({ start: '2027-02-01', end: '2027-04-30' })
    expect(intervalOf(quarter, '2026-10-31')).toBeNull()
    expect(intervalOf(fixed({ billing_interval: 'year', starts_on: '2026-07-01' }), '2027-06-30')).toEqual({ start: '2026-07-01', end: '2027-06-30' })
  })

  it('are due when they have ended, and never where one already billed overlaps', () => {
    const monthly = fixed({ starts_on: '2026-09-01' })
    expect(dueIntervals(monthly, [{ start: '2026-10-01', end: '2026-10-31' }], '2026-11-29').map((due) => due.start)).toEqual(['2026-09-01'])
    // The agreement was billed by the month, and is by the quarter from now on.
    const changed = fixed({ billing_interval: 'quarter', starts_on: '2026-09-01' })
    expect(dueIntervals(changed, [{ start: '2026-10-01', end: '2026-10-31' }], '2027-02-28').map((due) => due.start)).toEqual(['2026-12-01'])
  })
})
