import { describe, expect, it } from 'vitest'
import { accrualPosted, accrualRemaining } from '../remaining'
import { computeInstallmentAmounts, listCalendarMonths, replanPendingInstallments } from '../compute'

/** An active schedule of `count` months, the first `posted` of them booked. */
const schedule = (total: number, count: number, posted: number) => ({
  status: 'active',
  total_amount: total,
  installments: computeInstallmentAmounts(total, count).map((amount, i) => ({ status: i < posted ? 'posted' : 'pending', amount })),
})

const ore = (amount: number) => Math.round(amount * 100)
const sumInOre = (months: readonly { amount: number }[]) => months.reduce((sum, m) => sum + ore(m.amount), 0)

// 36 months of this and 35 of them posted: a float sum of the posted months is an öre off.
const NEAR_THE_COLUMN_CEILING = 9000000000000.32

describe('accrualRemaining', () => {
  it('is the total minus the posted months', () => {
    // A twelve-month schedule with its first month posted at approval.
    expect(accrualRemaining(schedule(25000, 12, 1))).toBe(22916.66)
  })

  it('is the whole total before any month is posted, and zero once every month is', () => {
    expect(accrualRemaining(schedule(25000, 12, 0))).toBe(25000)
    expect(accrualRemaining(schedule(25000, 12, 12))).toBe(0)
  })

  it('is what the months not yet posted add up to, however many are posted', () => {
    for (let posted = 0; posted <= 7; posted++) {
      const s = schedule(10000.03, 7, posted)
      expect(ore(accrualRemaining(s))).toBe(sumInOre(s.installments.filter((m) => m.status === 'pending')))
      expect(ore(accrualRemaining(s)) + ore(accrualPosted(s.installments))).toBe(1000003)
    }
  })

  it('is nothing once the schedule is cancelled, its posted months stornoed', () => {
    const installments = [{ status: 'posted', amount: 100 }, { status: 'cancelled', amount: 200 }]
    expect(accrualRemaining({ status: 'cancelled', total_amount: 300, installments })).toBe(0)
  })

  it('counts a schedule whose undo left a storno undone like any other active one', () => {
    const installments = [{ status: 'posted', amount: 100 }, { status: 'cancelled', amount: 200 }]
    expect(accrualRemaining({ status: 'active', total_amount: 300, installments })).toBe(200)
  })

  it('is exact to the öre on a total near the column ceiling', () => {
    const s = schedule(NEAR_THE_COLUMN_CEILING, 36, 35)
    expect(accrualRemaining(s)).toBe(250000000000)
    expect(accrualPosted(s.installments)).toBe(8750000000000.32)
  })

  it('leaves the re-plan months that add up to the total with the posted ones', () => {
    for (const total of [25000, 10000.03, NEAR_THE_COLUMN_CEILING]) {
      const months = listCalendarMonths('2026-01-01', '2028-12-31')
      const posted = schedule(total, 36, 35).installments.slice(0, 35).map((m, i) => ({ period_month: months[i], amount: m.amount }))
      const plan = replanPendingInstallments({ totalAmount: total, periodStart: '2026-01-01', periodEnd: '2029-02-28', posted })
      expect(plan.map((m) => m.period_month)).toEqual(['2028-12-01', '2029-01-01', '2029-02-01'])
      expect(sumInOre(plan) + sumInOre(posted)).toBe(ore(total))
    }
  })

  it('reads amounts that arrive as text', () => {
    const fromDb = { status: 'active', total_amount: '0.30', installments: [{ status: 'posted', amount: '0.10' }] }
    expect(accrualRemaining(fromDb as unknown as Parameters<typeof accrualRemaining>[0])).toBe(0.2)
  })
})
