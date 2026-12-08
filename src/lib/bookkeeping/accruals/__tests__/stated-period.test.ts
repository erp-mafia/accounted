import { describe, it, expect } from 'vitest'
import { ORE_ROUNDING_ACCOUNT } from '@/lib/money'
import {
  accrualMonthSplit,
  accrualWorthOpening,
  belowAccrualLimit,
  invoiceAmountOfRows,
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

describe('belowAccrualLimit', () => {
  it('is the one comparison: kronor below the limit, the limit itself not', () => {
    expect(belowAccrualLimit(6999.99, 7000)).toBe(true)
    expect(belowAccrualLimit(7000, 7000)).toBe(false)
    expect(belowAccrualLimit(0, 5000)).toBe(true)
    expect(belowAccrualLimit(-100, 5000)).toBe(true)
  })

  it('never holds without a limit (K3), nor for kronor that are not known', () => {
    expect(belowAccrualLimit(100, null)).toBe(false)
    expect(belowAccrualLimit(null, 7000)).toBe(false)
    expect(belowAccrualLimit(null, null)).toBe(false)
  })
})

describe('invoiceAmountOfRows', () => {
  it('is all the rows together, rounded to the öre once', () => {
    expect(invoiceAmountOfRows([3000, 3000, 1000])).toBe(7000)
    expect(invoiceAmountOfRows([0.1, 0.2])).toBe(0.3)
    expect(invoiceAmountOfRows([10000, -4000])).toBe(6000)
    expect(invoiceAmountOfRows([])).toBe(0)
  })
})

describe('accrualWorthOpening', () => {
  it('opens an invoice at or above the ceiling, and one whose kronor are not known yet', () => {
    expect(accrualWorthOpening({ amount: 7000, currency: 'SEK', thresholdSek: 7000 })).toBe(true)
    expect(accrualWorthOpening({ amount: 6999, currency: 'SEK', thresholdSek: 7000 })).toBe(false)
    expect(accrualWorthOpening({ amount: 100, currency: 'EUR', thresholdSek: 7000 })).toBe(true)
    expect(accrualWorthOpening({ amount: 100, currency: 'EUR', exchangeRate: 11.5, thresholdSek: 7000 })).toBe(false)
  })

  it('opens every invoice under K3, which has no limit', () => {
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
  const terms: Omit<StatedPeriodTerms, 'invoiceAmount'> = {
    reverseCharge: false,
    accountingMethod: 'accrual',
    thresholdSek: 7000,
    invoiceDate: '2026-03-02',
    currency: 'SEK',
  }
  /** A row that is alone on its invoice: its amount is the invoice's. */
  const alone = (amount: number, account: string, more: Partial<StatedPeriodTerms> = {}) =>
    statedPeriodAccrual(period, { ...terms, invoiceAmount: amount, ...more }, { amount, account })
  /** Each row of an invoice of these rows, the limit measured on them together. */
  const onInvoice = (amounts: number[], more: Partial<StatedPeriodTerms> = {}) =>
    amounts.map((amount) =>
      statedPeriodAccrual(period, { ...terms, invoiceAmount: invoiceAmountOfRows(amounts), ...more }, { amount, account: '5420' }),
    )

  it('spreads an invoice at or above the limit over the stated period, on the 17xx account its cost suggests', () => {
    expect(alone(10000, '5420')).toEqual({
      accrual_period_start: '2026-03-01',
      accrual_period_end: '2026-06-30',
      accrual_balance_account: '1790',
    })
    expect(alone(7000, '5010')?.accrual_balance_account).toBe('1710')
    expect(alone(7000, '6310')?.accrual_balance_account).toBe('1730')
  })

  it('suggests nothing below the limit (K2 2.4: an invoice below it need not be accrued)', () => {
    expect(alone(6999.99, '5420')).toBeNull()
    expect(alone(6999.99, '5420', { thresholdSek: 5000 })).not.toBeNull()
  })

  it('measures the limit on the invoice: rows each below it, together at or above it, are all suggested', () => {
    // 3 500 + 3 500 kr is a 7 000 kr invoice (BFN's kommentar to K2 2.4: the amount on each faktura).
    expect(onInvoice([3500, 3500]).every((accrual) => accrual?.accrual_period_start === '2026-03-01')).toBe(true)
    expect(onInvoice([100, 6900]).map((accrual) => accrual !== null)).toEqual([true, true])
  })

  it('suggests no row of an invoice that is below the limit as a whole', () => {
    expect(onInvoice([3500, 3499.99])).toEqual([null, null])
    // A row above the limit on an invoice a credit row brings below it.
    expect(onInvoice([10000, -4000])).toEqual([null, null])
  })

  it('suggests only the positive rows of an invoice at or above the limit', () => {
    expect(onInvoice([12000, 0, -4000]).map((accrual) => accrual !== null)).toEqual([true, false, false])
  })

  it('leaves the öresavrundning in the invoice month, though it counts in the invoice', () => {
    // 6 999.60 kr and a rounding of 0.40 kr is a 7 000 kr invoice: the cost is spread, the rounding never.
    const invoice = { ...terms, invoiceAmount: invoiceAmountOfRows([6999.6, 0.4]) }
    expect(statedPeriodAccrual(period, invoice, { amount: 6999.6, account: '5420' })).not.toBeNull()
    expect(statedPeriodAccrual(period, invoice, { amount: 0.4, account: ORE_ROUNDING_ACCOUNT })).toBeNull()
    // Nor without a limit (K3).
    expect(statedPeriodAccrual(period, { ...invoice, thresholdSek: null }, { amount: 0.4, account: ORE_ROUNDING_ACCOUNT })).toBeNull()
  })

  it('suggests every positive row where the rules have no limit (K3)', () => {
    expect(alone(100, '5420', { thresholdSek: null })).not.toBeNull()
    expect(onInvoice([100, -500], { thresholdSek: null }).map((accrual) => accrual !== null)).toEqual([true, false])
  })

  it('suggests nothing under reverse charge: the cost line is the momsunderlag', () => {
    expect(alone(50000, '5420', { reverseCharge: true })).toBeNull()
  })

  it('suggests nothing under kontantmetoden, and leaves the method to a caller that gates it itself', () => {
    expect(alone(50000, '5420', { accountingMethod: 'cash' })).toBeNull()
    expect(alone(50000, '5420', { accountingMethod: null })).not.toBeNull()
  })

  it('suggests nothing for a row that is not positive, nor without a stated period', () => {
    expect(alone(0, '5420')).toBeNull()
    expect(alone(-10000, '5420')).toBeNull()
    expect(statedPeriodAccrual(null, { ...terms, invoiceAmount: 10000 }, { amount: 10000, account: '5420' })).toBeNull()
  })

  it('measures a foreign invoice in kronor, and suggests one whose kronor are not known yet', () => {
    const euro = { currency: 'EUR' }
    expect(alone(1000, '5420', { ...euro, exchangeRate: 11.5 })).not.toBeNull()
    expect(alone(500, '5420', { ...euro, exchangeRate: 11.5 })).toBeNull()
    expect(alone(500, '5420', euro)).not.toBeNull()
    // 300 + 400 euro is 8 050 kr together, each row under 7 000 kr.
    expect(onInvoice([300, 400], { ...euro, exchangeRate: 11.5 }).map((accrual) => accrual !== null)).toEqual([true, true])
    expect(onInvoice([300, 300], { ...euro, exchangeRate: 11.5 })).toEqual([null, null])
  })

  it('makes a period wholly before the invoice month an upplupen kostnad: 2990, 2960 for interest', () => {
    const late = { invoiceDate: '2026-07-10' }
    expect(alone(10000, '5020', late)?.accrual_balance_account).toBe('2990')
    expect(alone(10000, '8410', late)?.accrual_balance_account).toBe('2960')
    // One that reaches the invoice month stays a förutbetald kostnad.
    expect(alone(10000, '5020', { invoiceDate: '2026-06-15' })?.accrual_balance_account).toBe('1710')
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
  const k3 = (invoiceAmount: number): StatedPeriodTerms => ({
    reverseCharge: false,
    accountingMethod: 'accrual',
    thresholdSek: null,
    invoiceAmount,
    invoiceDate: '2026-03-02',
    currency: 'SEK',
  })

  it('reads a period with a day the month does not have as none', () => {
    expect(statedServicePeriod('2026-02-30', '2026-06-30')).toBeNull()
    expect(statedServicePeriod('2026-04-01', '2026-06-31')).toBeNull()
    expect(statedServicePeriod('2026-02-28', '2026-03-31')).toEqual({ start: '2026-02-28', end: '2026-03-31', months: 2 })
  })

  it('suggests none for a row with fewer öre than months, where the schedule could not be made', () => {
    const period = statedServicePeriod('2026-03-01', '2026-06-30')
    expect(statedPeriodAccrual(period, k3(0.03), { amount: 0.03, account: '5420' })).toBeNull()
    expect(statedPeriodAccrual(period, k3(0.04), { amount: 0.04, account: '5420' })).toMatchObject({ accrual_period_start: '2026-03-01' })
    // A row of an invoice at the limit is still held to the schedule: fewer öre than months get none.
    expect(statedPeriodAccrual(period, { ...k3(7000), thresholdSek: 7000 }, { amount: 0.03, account: '5420' })).toBeNull()
    // The kronor of a foreign row without its rate are not known yet: a person judges it.
    expect(statedPeriodAccrual(period, { ...k3(0.01), currency: 'EUR', exchangeRate: null }, { amount: 0.01, account: '5420' })).not.toBeNull()
  })
})
