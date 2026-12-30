import { describe, it, expect } from 'vitest'
import { vatFilingTaxPeriod } from '../filing-record'
import { resolveInitialVatPeriodSelection, vatPeriodHref, vatReturnToSignFrom, vatReturnToSignHref } from '../period-selection'

describe('the address of a period whose declaration waits for its signature', () => {
  it.each([
    ['2026-10', { periodType: 'monthly', year: 2026, period: 10 }],
    ['2026-Q3', { periodType: 'quarterly', year: 2026, period: 3 }],
    ['2026', { periodType: 'yearly', year: 2026, period: 1 }],
    ['2025/2026', { periodType: 'yearly', year: 2026, period: 1 }],
  ])('%s opens the Moms page on its period', (taxPeriod, selection) => {
    const address = new URL(vatReturnToSignHref(taxPeriod), 'https://app.example')
    expect(address.pathname).toBe('/reports/vat-declaration')
    expect(vatReturnToSignFrom(address.searchParams.get('sign'))).toEqual(selection)
  })

  // BankID is asked for on one period and answers on the page: on that period, whichever cadence.
  it.each([
    ['monthly', 2026, 10, 12],
    ['quarterly', 2026, 3, 12],
    ['yearly', 2026, 1, 12],
    ['yearly', 2026, 1, 6],
  ] as const)('comes back from BankID to the %s period it left (%i, %i)', (periodType, year, period, yearEndMonth) => {
    const address = new URL(vatReturnToSignHref(vatFilingTaxPeriod(periodType, year, period, yearEndMonth)), 'https://app.example')
    expect(vatReturnToSignFrom(address.searchParams.get('sign'))).toEqual({ periodType, year, period })
  })

  it.each([null, '', '1', '2026-13', '2026-Q5'])('%s names no period', (sign) => {
    expect(vatReturnToSignFrom(sign)).toBeNull()
  })
})

describe('the address of the period a deadline names', () => {
  it.each(['2026-10', '2026-Q3', '2026', '2025/2026'])('%s opens the Moms page on its period', (taxPeriod) => {
    const address = new URL(vatPeriodHref(taxPeriod), 'https://app.example')
    expect(address.pathname).toBe('/reports/vat-declaration')
    expect(vatReturnToSignFrom(address.searchParams.get('tax_period'))).toEqual(vatReturnToSignFrom(taxPeriod))
    // Not the address of one waiting for its signature, which opens on the step that signs.
    expect(address.searchParams.get('sign')).toBeNull()
  })

  it.each([null, '', 'kvartal 3'])('%s leaves the period to the page', (taxPeriod) => {
    expect(vatPeriodHref(taxPeriod)).toBe('/reports/vat-declaration')
  })
})

describe('resolveInitialVatPeriodSelection', () => {
  const today = new Date(2026, 7, 27) // 2026-08-27

  it('seeds a yearly setting with the most recently ended räkenskapsår', () => {
    // Calendar räkenskapsår: 2025 is the one that has ended and can be filed.
    expect(
      resolveInitialVatPeriodSelection({ momsPeriod: 'yearly', over40m: false, today }),
    ).toEqual({ periodType: 'yearly', year: 2025, period: 1 })
    // Räkenskapsår ending in June: the one ending 2026-06-30 has ended.
    expect(
      resolveInitialVatPeriodSelection({
        momsPeriod: 'yearly',
        over40m: false,
        fiscalYearEndMonth: 6,
        today,
      }),
    ).toEqual({ periodType: 'yearly', year: 2026, period: 1 })
  })

  it('seeds the most recently ended quarter for a quarterly setting', () => {
    expect(
      resolveInitialVatPeriodSelection({ momsPeriod: 'quarterly', over40m: false, today }),
    ).toEqual({ periodType: 'quarterly', year: 2026, period: 2 })
  })

  it('rolls a quarterly seed back across the year boundary in Q1', () => {
    expect(
      resolveInitialVatPeriodSelection({
        momsPeriod: 'quarterly',
        over40m: false,
        today: new Date(2026, 1, 10),
      }),
    ).toEqual({ periodType: 'quarterly', year: 2025, period: 4 })
  })

  it('seeds monthly filers from the deadline-aware default', () => {
    // 2026-08-06: June's declaration is due 17 Aug, so June is the open one.
    expect(
      resolveInitialVatPeriodSelection({
        momsPeriod: 'monthly',
        over40m: false,
        today: new Date(2026, 7, 6),
      }),
    ).toEqual({ periodType: 'monthly', year: 2026, period: 6 })
  })

  it('honors the over-40M monthly rule (always the most recently ended month)', () => {
    expect(
      resolveInitialVatPeriodSelection({
        momsPeriod: 'monthly',
        over40m: true,
        today: new Date(2026, 7, 6),
      }),
    ).toEqual({ periodType: 'monthly', year: 2026, period: 7 })
  })

  it('falls back to quarterly when moms_period is unset (state is gated, never rendered)', () => {
    expect(
      resolveInitialVatPeriodSelection({ momsPeriod: null, over40m: false, today }),
    ).toEqual({ periodType: 'quarterly', year: 2026, period: 2 })
  })
})
