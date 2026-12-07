import { describe, it, expect } from 'vitest'
import {
  accrualMonthSplit,
  accrualWorthOpening,
  resolveAccrualAmountSek,
  statedPeriodAccrual,
  statedServicePeriod,
  type StatedPeriodTerms,
} from '../stated-period'

describe('resolveAccrualAmountSek', () => {
  it('returns the amount unchanged for SEK', () => {
    expect(resolveAccrualAmountSek({ amount: 4999, currency: 'SEK' })).toBe(4999)
  })

  it('treats a missing currency as SEK (the editors default to it)', () => {
    expect(resolveAccrualAmountSek({ amount: 4999 })).toBe(4999)
    expect(resolveAccrualAmountSek({ amount: 4999, currency: null })).toBe(4999)
    expect(resolveAccrualAmountSek({ amount: 4999, currency: '' })).toBe(4999)
  })

  it('converts a foreign amount with the given rate, rounded to ore', () => {
    // 500 EUR at 11.5012 = 5750.60 kr, not 5750.5999999999995.
    expect(
      resolveAccrualAmountSek({ amount: 500, currency: 'EUR', exchangeRate: 11.5012 }),
    ).toBe(5750.6)
  })

  it('returns null for a foreign amount with no usable rate', () => {
    expect(resolveAccrualAmountSek({ amount: 500, currency: 'EUR' })).toBeNull()
    expect(
      resolveAccrualAmountSek({ amount: 500, currency: 'EUR', exchangeRate: null }),
    ).toBeNull()
    // An empty rate field parses to NaN; a cleared one to 0.
    expect(
      resolveAccrualAmountSek({ amount: 500, currency: 'EUR', exchangeRate: NaN }),
    ).toBeNull()
    expect(
      resolveAccrualAmountSek({ amount: 500, currency: 'EUR', exchangeRate: 0 }),
    ).toBeNull()
    expect(
      resolveAccrualAmountSek({ amount: 500, currency: 'EUR', exchangeRate: -11.5 }),
    ).toBeNull()
  })

  it('returns null for a non-finite amount', () => {
    expect(resolveAccrualAmountSek({ amount: NaN, currency: 'SEK' })).toBeNull()
  })

  it('accepts a lowercase or padded currency code', () => {
    expect(resolveAccrualAmountSek({ amount: 100, currency: ' sek ' })).toBe(100)
    expect(
      resolveAccrualAmountSek({ amount: 100, currency: ' eur ', exchangeRate: 11.5 }),
    ).toBe(1150)
  })
})

describe('accrualWorthOpening', () => {
  it('opens a line at or above the ceiling, and one whose kronor are not known yet', () => {
    expect(accrualWorthOpening({ amount: 7000, currency: 'SEK', thresholdSek: 7000 })).toBe(true)
    expect(accrualWorthOpening({ amount: 6999, currency: 'SEK', thresholdSek: 7000 })).toBe(false)
    expect(accrualWorthOpening({ amount: 100, currency: 'EUR', thresholdSek: 7000 })).toBe(true)
    expect(accrualWorthOpening({ amount: 100, currency: 'EUR', exchangeRate: 11.5, thresholdSek: 7000 })).toBe(false)
  })

  it('opens every line under K3, which has no limit', () => {
    expect(accrualWorthOpening({ amount: 100, currency: 'SEK', thresholdSek: null })).toBe(true)
  })
})

describe('statedServicePeriod', () => {
  it('reads two ISO dates in order spanning two or more calendar months', () => {
    expect(statedServicePeriod('2026-03-01', '2026-06-30')).toEqual({ start: '2026-03-01', end: '2026-06-30', months: 4 })
    // Two calendar months touched, whatever the days.
    expect(statedServicePeriod('2026-03-31', '2026-04-01')).toEqual({ start: '2026-03-31', end: '2026-04-01', months: 2 })
  })

  it('reads none for a single month: it is booked in full', () => {
    expect(statedServicePeriod('2026-03-01', '2026-03-31')).toBeNull()
  })

  it('reads none for anything an extraction may get wrong', () => {
    expect(statedServicePeriod('2026-06-30', '2026-03-01')).toBeNull()
    expect(statedServicePeriod('1 mars', '30 juni')).toBeNull()
    expect(statedServicePeriod('2026-03-01T00:00:00Z', '2026-06-30')).toBeNull()
    expect(statedServicePeriod('2026-03-01', null)).toBeNull()
    expect(statedServicePeriod(undefined, undefined)).toBeNull()
    expect(statedServicePeriod(20260301, 20260630)).toBeNull()
    expect(statedServicePeriod('2026-13-01', '2027-02-28')).toBeNull()
  })
})

describe('statedPeriodAccrual', () => {
  const period = statedServicePeriod('2026-03-01', '2026-06-30')
  const terms: StatedPeriodTerms = {
    reverseCharge: false,
    accountingMethod: 'accrual',
    thresholdSek: 7000,
    invoiceDate: '2026-03-02',
    currency: 'SEK',
  }

  it('spreads a row at or above the limit over the stated period, on the 17xx account its cost suggests', () => {
    expect(statedPeriodAccrual(period, terms, { amount: 10000, account: '5420' })).toEqual({
      accrual_period_start: '2026-03-01',
      accrual_period_end: '2026-06-30',
      accrual_balance_account: '1790',
    })
    expect(statedPeriodAccrual(period, terms, { amount: 7000, account: '5010' })?.accrual_balance_account).toBe('1710')
    expect(statedPeriodAccrual(period, terms, { amount: 7000, account: '6310' })?.accrual_balance_account).toBe('1730')
  })

  it('suggests nothing below the limit (K2 2.4: a post below it need not be accrued)', () => {
    expect(statedPeriodAccrual(period, terms, { amount: 6999.99, account: '5420' })).toBeNull()
    expect(statedPeriodAccrual(period, { ...terms, thresholdSek: 5000 }, { amount: 6999.99, account: '5420' })).not.toBeNull()
  })

  it('suggests every positive row where the rules have no limit (K3)', () => {
    expect(statedPeriodAccrual(period, { ...terms, thresholdSek: null }, { amount: 100, account: '5420' })).not.toBeNull()
  })

  it('suggests nothing under reverse charge: the cost line is the momsunderlag', () => {
    expect(statedPeriodAccrual(period, { ...terms, reverseCharge: true }, { amount: 50000, account: '5420' })).toBeNull()
  })

  it('suggests nothing under kontantmetoden, and leaves the method to a caller that gates it itself', () => {
    expect(statedPeriodAccrual(period, { ...terms, accountingMethod: 'cash' }, { amount: 50000, account: '5420' })).toBeNull()
    expect(statedPeriodAccrual(period, { ...terms, accountingMethod: null }, { amount: 50000, account: '5420' })).not.toBeNull()
  })

  it('suggests nothing for a row that is not positive, nor without a stated period', () => {
    expect(statedPeriodAccrual(period, terms, { amount: 0, account: '5420' })).toBeNull()
    expect(statedPeriodAccrual(period, terms, { amount: -10000, account: '5420' })).toBeNull()
    expect(statedPeriodAccrual(null, terms, { amount: 10000, account: '5420' })).toBeNull()
  })

  it('measures a foreign row in kronor, and suggests one whose kronor are not known yet', () => {
    const euro = { ...terms, currency: 'EUR' }
    expect(statedPeriodAccrual(period, { ...euro, exchangeRate: 11.5 }, { amount: 1000, account: '5420' })).not.toBeNull()
    expect(statedPeriodAccrual(period, { ...euro, exchangeRate: 11.5 }, { amount: 500, account: '5420' })).toBeNull()
    expect(statedPeriodAccrual(period, euro, { amount: 500, account: '5420' })).not.toBeNull()
  })

  it('makes a period wholly before the invoice month an upplupen kostnad: 2990, 2960 for interest', () => {
    const late = { ...terms, invoiceDate: '2026-07-10' }
    expect(statedPeriodAccrual(period, late, { amount: 10000, account: '5020' })?.accrual_balance_account).toBe('2990')
    expect(statedPeriodAccrual(period, late, { amount: 10000, account: '8410' })?.accrual_balance_account).toBe('2960')
    // One that reaches the invoice month stays a förutbetald kostnad.
    expect(statedPeriodAccrual(period, { ...terms, invoiceDate: '2026-06-15' }, { amount: 10000, account: '5020' })?.accrual_balance_account).toBe('1710')
  })
})

describe('accrualMonthSplit', () => {
  const accrual = { accrual_period_start: '2026-03-01', accrual_period_end: '2026-06-30' }

  it('splits the kronor over the months as the schedule does, the odd öre first', () => {
    expect(accrualMonthSplit(accrual, { amount: 10000.03, currency: 'SEK' })).toEqual([
      { period_month: '2026-03-01', amount: 2500.01 },
      { period_month: '2026-04-01', amount: 2500.01 },
      { period_month: '2026-05-01', amount: 2500.01 },
      { period_month: '2026-06-01', amount: 2500 },
    ])
  })

  it('splits a foreign line in kronor at its rate, and gives none without one', () => {
    const split = accrualMonthSplit(accrual, { amount: 1000, currency: 'EUR', exchangeRate: 11.5 })
    expect(split?.map((month) => month.amount)).toEqual([2875, 2875, 2875, 2875])
    expect(accrualMonthSplit(accrual, { amount: 1000, currency: 'EUR' })).toBeNull()
  })

  it('gives none for an amount too small to put an öre in every month', () => {
    expect(accrualMonthSplit(accrual, { amount: 0.03, currency: 'SEK' })).toBeNull()
    expect(accrualMonthSplit(accrual, { amount: 0, currency: 'SEK' })).toBeNull()
  })
})

describe('the stated period: only dates the calendar has, only kronor a schedule can take', () => {
  const k3: StatedPeriodTerms = {
    reverseCharge: false,
    accountingMethod: 'accrual',
    thresholdSek: null,
    invoiceDate: '2026-03-02',
    currency: 'SEK',
  }

  it('reads a period with a day the month does not have as none', () => {
    expect(statedServicePeriod('2026-02-30', '2026-06-30')).toBeNull()
    expect(statedServicePeriod('2026-04-01', '2026-06-31')).toBeNull()
    expect(statedServicePeriod('2026-02-28', '2026-03-31')).toEqual({ start: '2026-02-28', end: '2026-03-31', months: 2 })
  })

  it('suggests none for a row with fewer öre than months, where the schedule could not be made', () => {
    const period = statedServicePeriod('2026-03-01', '2026-06-30')
    expect(statedPeriodAccrual(period, k3, { amount: 0.03, account: '5420' })).toBeNull()
    expect(statedPeriodAccrual(period, k3, { amount: 0.04, account: '5420' })).toMatchObject({ accrual_period_start: '2026-03-01' })
    // The kronor of a foreign row without its rate are not known yet: a person judges it.
    expect(statedPeriodAccrual(period, { ...k3, currency: 'EUR', exchangeRate: null }, { amount: 0.01, account: '5420' })).not.toBeNull()
  })
})
