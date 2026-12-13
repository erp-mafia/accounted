import { describe, expect, it } from 'vitest'
import { accrualPeriodProblem, recurringLineAccrual } from '@/lib/invoices/recurring-accrual'
import { advancePeriodStart } from '@/lib/invoices/recurring-placeholders'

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
