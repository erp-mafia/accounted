import { describe, expect, it } from 'vitest'
import { accrualPeriodProblem, recurringLineAccrual } from '@/lib/invoices/recurring-accrual'
import { advancePeriodStart } from '@/lib/invoices/recurring-placeholders'
import { computeInstallments } from '@/lib/bookkeeping/accruals/compute'

describe('recurringLineAccrual', () => {
  it('defers rent invoiced the month before to the month it is for, across the year end', () => {
    let periodStart = '2026-12-01'
    const seen = ['2026-11-25', '2026-12-25', '2027-01-25'].map((invoiceDate) => {
      const accrual = recurringLineAccrual(periodStart, 1, invoiceDate)
      periodStart = advancePeriodStart(periodStart, 1)
      return accrual
    })
    expect(seen).toEqual([
      { accrual_period_start: '2026-12-01', accrual_period_end: '2026-12-31', accrual_balance_account: '2970' },
      { accrual_period_start: '2027-01-01', accrual_period_end: '2027-01-31', accrual_balance_account: '2970' },
      { accrual_period_start: '2027-02-01', accrual_period_end: '2027-02-28', accrual_balance_account: '2970' },
    ])
  })

  it('covers the whole interval of a quarterly schedule, the invoice month included', () => {
    expect(recurringLineAccrual('2027-01-01', 3, '2027-01-15')).toEqual({
      accrual_period_start: '2027-01-01',
      accrual_period_end: '2027-03-31',
      accrual_balance_account: '2970',
    })
  })

  it('spreads an every-other-year invoice over its 24 months, across two year ends', () => {
    const accrual = recurringLineAccrual('2027-07-01', 24, '2027-07-01')
    expect(accrual).toEqual({
      accrual_period_start: '2027-07-01',
      accrual_period_end: '2029-06-30',
      accrual_balance_account: '2970',
    })
    // 10 000 kr does not divide evenly by 24: the öre still sum to the line.
    const plan = computeInstallments(10000, accrual!.accrual_period_start, accrual!.accrual_period_end)
    const ore = (year: string) =>
      plan.filter((p) => p.period_month.startsWith(year)).reduce((sum, p) => sum + Math.round(p.amount * 100), 0)
    expect(plan).toHaveLength(24)
    expect(plan[0].period_month).toBe('2027-07-01')
    expect(plan[23].period_month).toBe('2029-06-01')
    expect(ore('2027') + ore('2028') + ore('2029')).toBe(1_000_000)
    // Six, twelve and six months of it: each year carries its own share.
    expect(Math.abs(ore('2027') - 250_000)).toBeLessThan(24)
    expect(Math.abs(ore('2028') - 500_000)).toBeLessThan(24)
    expect(Math.abs(ore('2029') - 250_000)).toBeLessThan(24)
    // The next invoice's period starts where this one ended.
    expect(advancePeriodStart('2027-07-01', 24)).toBe('2029-07-01')
  })

  it('defers nothing when the period lies in the invoice month', () => {
    expect(recurringLineAccrual('2027-01-01', 1, '2027-01-25')).toBeNull()
  })

  it('never posts into months before the invoice: a period that began earlier is left alone', () => {
    // Ended before the invoice month: a period_start left behind by a pause.
    expect(recurringLineAccrual('2026-07-01', 1, '2027-01-25')).toBeNull()
    // Began before it and reaches into it.
    expect(recurringLineAccrual('2026-12-15', 1, '2027-01-15')).toBeNull()
    // Began earlier in the invoice month itself.
    expect(recurringLineAccrual('2026-12-15', 1, '2026-12-20')).toEqual({
      accrual_period_start: '2026-12-15',
      accrual_period_end: '2027-01-14',
      accrual_balance_account: '2970',
    })
  })
})

describe('accrualPeriodProblem', () => {
  it('asks for a period start only when a line periodiserar', () => {
    expect(accrualPeriodProblem({ items: [{ accrue_to_period: true }], periodStart: null })).toContain('Periodstart')
    expect(accrualPeriodProblem({ items: [{ accrue_to_period: true }], periodStart: '2027-01-01' })).toBeNull()
    expect(accrualPeriodProblem({ items: [{ accrue_to_period: false }, {}], periodStart: null })).toBeNull()
  })
})
