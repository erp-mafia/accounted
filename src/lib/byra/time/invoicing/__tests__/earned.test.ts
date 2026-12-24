import { describe, expect, it } from 'vitest'
import type { AgreementTerms, BillBasis, FirmPrices, UnbilledHours } from '../compute'
import { monthsProblem, activitiesTogether, earnedByClient, earnedTogether, endedPeriod, invoicedInPeriod, lowestFirst, type EarnedClientInput, type WorkedHours } from '../earned'

const Q4 = { from: '2026-10-01', to: '2026-12-31' }
const NOV = { from: '2026-11-01', to: '2026-11-30' }
const prices: FirmPrices = { articles: new Map(), default_hourly_rate: 1000 }
const noPrice: FirmPrices = { articles: new Map(), default_hourly_rate: null }
const terms = (over: Partial<AgreementTerms>): AgreementTerms => ({
  model: 'hourly', hourly_rate: null, fixed_price: null, billing_interval: null, included_hours: null, activity_prices: [], starts_on: '2026-10-01', ...over,
})
let n = 0
const hours = (worked_on: string, billable_hours: number, activity: string | null = 'Lön'): UnbilledHours => ({ id: `e${++n}`, user_id: null, activity, worked_on, billable_hours })
const work = (hours: number, activity: string | null = 'Lön', billable_hours = hours): WorkedHours[] => [{ activity, worked_on: '2026-11-15', hours, billable_hours }]
const client = (over: Partial<Omit<EarnedClientInput, 'basis'>> & { basis?: Partial<BillBasis> }): EarnedClientInput => ({
  entries: [], invoices: [], worked: [], ...over, basis: { terms: null, billedIntervals: [], billedHours: [], ...over.basis },
})

describe('endedPeriod', () => {
  it('ends with a month that has ended', () => {
    expect(endedPeriod('month', '2026-12-23')).toEqual(NOV)
    expect(endedPeriod('quarter', '2026-12-23')).toEqual({ from: '2026-07-01', to: '2026-09-30' })
    expect(endedPeriod('year', '2026-12-23')).toEqual({ from: '2026-01-01', to: '2026-11-30' })
    expect(endedPeriod('12m', '2026-12-23')).toEqual({ from: '2025-12-01', to: '2026-11-30' })
  })
  it('is the year before in January', () => {
    expect(endedPeriod('month', '2027-01-01')).toEqual({ from: '2026-12-01', to: '2026-12-31' })
    expect(endedPeriod('quarter', '2027-01-01')).toEqual(Q4)
    expect(endedPeriod('year', '2027-01-01')).toEqual({ from: '2026-01-01', to: '2026-12-31' })
  })
})

describe('monthsProblem', () => {
  it('takes whole months that have ended, at most two years of them', () => {
    const problem = (from: string, to: string) => monthsProblem({ from, to }, '2026-12-31')?.field ?? null
    expect(problem('2026-11-01', '2026-11-30')).toBeNull()
    expect(problem('2026-11-01', '2026-12-31')).toBe('to')
    expect(problem('2026-11-01', '2026-10-31')).toBe('from')
    expect(problem('2024-12-01', '2026-11-30')).toBeNull()
    expect(problem('2024-11-01', '2026-11-30')).toBe('from')
  })
})

describe('invoicedInPeriod', () => {
  const quarter = { start: '2026-10-01', end: '2026-12-31' }
  const OCT = { from: '2026-10-01', to: '2026-10-31' }
  const DEC = { from: '2026-12-01', to: '2026-12-31' }
  const fixed = terms({ model: 'fixed', fixed_price: 9000, billing_interval: 'quarter', activity_prices: [{ activity: 'Rådgivning', hourly_rate: 1500 }] })
  const parts = (invoice: Parameters<typeof invoicedInPeriod>[0], agreed: AgreementTerms | null = null) => [OCT, NOV, DEC].map((period) => invoicedInPeriod(invoice, agreed, prices, period))

  it('splits hours by what they cost, whatever the amount was changed to', () => {
    const agreed = terms({ activity_prices: [{ activity: 'Rådgivning', hourly_rate: 3000 }] })
    expect(parts({ amount: 3000, hours: [hours('2026-10-31', 3), hours('2026-11-01', 1, 'Rådgivning')], intervals: [] }, agreed)).toEqual([1500, 1500, 0])
  })

  it('splits a fixed price by the month, wherever its hours were, and the hours on top by theirs', () => {
    expect(parts({ amount: 9000, hours: [hours('2026-11-05', 5)], intervals: [quarter] }, fixed)).toEqual([3000, 3000, 3000])
    expect(parts({ amount: 10500, hours: [hours('2026-11-05', 5), hours('2026-12-05', 1, 'Rådgivning')], intervals: [quarter] }, fixed)).toEqual([3000, 3000, 4500])
    // A discount on it, and an agreement that has since become hourly.
    expect(parts({ amount: 6000, hours: [], intervals: [quarter] }, fixed)).toEqual([2000, 2000, 2000])
    expect(parts({ amount: 9000, hours: [], intervals: [quarter] }, terms({}))).toEqual([3000, 3000, 3000])
  })

  it('splits by the hours alone when one of them has no price any more', () => {
    expect(invoicedInPeriod({ amount: 4000, hours: [hours('2026-10-05', 3), hours('2026-11-05', 1)], intervals: [] }, null, noPrice, NOV)).toBe(1000)
  })
})

describe('earnedByClient', () => {
  it('adds what is invoiced to what is not, over every hour worked', () => {
    // 4 h invoiced at a discount, 2 h to invoice, 2 h given away.
    const earned = earnedByClient(
      client({ invoices: [{ amount: 3000, hours: [{ worked_on: '2026-11-02', billable_hours: 4, activity: 'Lön' }], intervals: [] }], entries: [hours('2026-11-20', 2)], worked: work(8) }),
      prices,
      NOV,
    )
    expect(earned).toMatchObject({ hours: 8, amount: 5000, per_hour: 625, unpriced: [] })
  })

  it("leaves out hours of another period that are still to be invoiced", () => {
    expect(earnedByClient(client({ entries: [hours('2026-10-31', 5), hours('2026-11-01', 1), hours('2026-12-01', 5)], worked: work(1) }), prices, NOV).amount).toBe(1000)
  })

  it('counts a fixed price by the month, before its interval has ended and not again once invoiced', () => {
    const quarterly = terms({ model: 'fixed', fixed_price: 9000, billing_interval: 'quarter' })
    const open = client({ basis: { terms: quarterly }, entries: [hours('2026-11-10', 6)], worked: work(6) })
    expect(earnedByClient(open, prices, NOV)).toMatchObject({ amount: 3000, per_hour: 500 })
    const interval = { start: '2026-10-01', end: '2026-12-31' }
    const invoiced = client({ basis: { terms: quarterly, billedIntervals: [interval] }, invoices: [{ amount: 9000, hours: [], intervals: [interval] }], worked: work(6) })
    expect(earnedByClient(invoiced, prices, NOV).amount).toBe(3000)
    expect(earnedByClient(invoiced, prices, Q4).amount).toBe(9000)
  })

  it('counts no month before the agreement began', () => {
    const late = terms({ model: 'fixed', fixed_price: 1000, billing_interval: 'month', starts_on: '2026-12-01' })
    expect(earnedByClient(client({ basis: { terms: late }, worked: work(2) }), prices, Q4).amount).toBe(1000)
    expect(earnedByClient(client({ basis: { terms: late }, worked: work(2) }), prices, NOV).amount).toBe(0)
  })

  it('counts the hours above what a capped price covers, used up by the months before the period', () => {
    const capped = terms({ model: 'capped', fixed_price: 3000, billing_interval: 'quarter', included_hours: 5 })
    // October uses four of the five hours, so two of November's three are above.
    const earned = earnedByClient(client({ basis: { terms: capped }, entries: [hours('2026-10-05', 4), hours('2026-11-05', 3)], worked: work(3) }), prices, NOV)
    expect(earned.amount).toBe(1000 + 2000)
  })

  it('gives no figure per hour without hours, or while hours of the period have no price', () => {
    expect(earnedByClient(client({}), prices, NOV)).toEqual({ hours: 0, amount: 0, per_hour: null, unpriced: [], activities: [] })
    expect(earnedByClient(client({ entries: [hours('2026-11-05', 3, null)], worked: work(3) }), noPrice, NOV)).toMatchObject({ per_hour: null, unpriced: [null] })
    // An invoice in euro without a rate has no kronor to count.
    const euro = earnedByClient(client({ invoices: [{ amount: null, hours: [], intervals: [] }], worked: work(3) }), prices, NOV)
    expect([euro.per_hour, euro.activities[0]?.per_hour]).toEqual([null, null])
    // Hours without a price from another period are that period's.
    expect(earnedByClient(client({ entries: [hours('2026-10-05', 3)], worked: [] }), noPrice, NOV).unpriced).toEqual([])
  })
})

describe('what each activity gives', () => {
  const activities = (over: Parameters<typeof client>[0]) => earnedByClient(client(over), prices, NOV).activities
  const fixed = terms({ model: 'fixed', fixed_price: 3000, billing_interval: 'month', activity_prices: [{ activity: 'Rådgivning', hourly_rate: 1500 }] })

  it('gives hourly work its price, and shares the fixed price between the hours it covers', () => {
    expect(
      activities({ basis: { terms: fixed }, entries: [hours('2026-11-02', 2, 'rådgivning')], worked: [...work(4), ...work(2, 'Moms'), ...work(2, 'Rådgivning')] }),
    ).toEqual([
      { activity: 'Lön', hours: 4, amount: 2000, per_hour: 500 },
      { activity: 'Moms', hours: 2, amount: 1000, per_hour: 500 },
      { activity: 'Rådgivning', hours: 2, amount: 3000, per_hour: 1500 },
    ])
  })

  it('shares a discount by price, and counts hours given away', () => {
    const invoices = [{ amount: 1500, hours: [hours('2026-11-15', 2)], intervals: [] }]
    expect(activities({ invoices, worked: [...work(2), ...work(1, 'Moms', 0)] })).toEqual([
      { activity: 'Lön', hours: 2, amount: 1500, per_hour: 750 },
      { activity: 'Moms', hours: 1, amount: 0, per_hour: 0 },
    ])
    // Nothing billed at all: no hour earned more than another.
    expect(activities({ worked: work(3, 'Lön', 0) })).toEqual([{ activity: 'Lön', hours: 3, amount: 0, per_hour: 0 }])
  })

  it('puts the clients together by activity, whatever its case, and leaves out what has no price', () => {
    const one = earnedByClient(client({ entries: [hours('2026-11-02', 2)], worked: work(2) }), prices, NOV)
    const other = earnedByClient(client({ entries: [hours('2026-11-02', 1, 'lön')], worked: work(3, 'lön', 1) }), prices, NOV)
    const unknown = earnedByClient(client({ entries: [hours('2026-11-02', 5, 'Bokslut')], worked: work(5, 'Bokslut') }), noPrice, NOV)
    expect(activitiesTogether([one, other, unknown])).toEqual([
      { activity: 'Lön', hours: 5, amount: 3000, per_hour: 600 },
      { activity: 'Bokslut', hours: 5, amount: 0, per_hour: null },
    ])
    expect(earnedTogether([one, other, unknown])).toEqual({ hours: 5, amount: 3000, per_hour: 600 })
    expect([unknown, one, other].sort(lowestFirst)).toEqual([other, one, unknown])
  })
})
