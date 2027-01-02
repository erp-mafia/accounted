import { describe, expect, it } from 'vitest'
import { giftUnderlagOf, giftYearOf } from '../gift-reduction'

describe('giftYearOf: the calendar year whose gifts a räkenskapsår claims', () => {
  it.each([
    // Declared in the calendar year after the year end.
    ['2026-12-31', 2026],
    ['2026-05-31', 2026],
    ['2026-08-31', 2026],
    // Skatteverket: a year end in January to April claims 2026's gifts in the return due December 2027.
    ['2027-01-31', 2026],
    ['2027-04-30', 2026],
    ['2027-05-31', 2027],
    // Before the rules: no gift from 2025 gives a reduction.
    ['2026-04-30', null],
    ['2025-12-31', null],
  ])('%s: %s', (periodEnd, year) => expect(giftYearOf(periodEnd)).toBe(year))
})

describe('giftUnderlagOf', () => {
  it('is what the company entered as 1581, in a year that claims gifts', () => {
    expect(giftUnderlagOf({ '1581': 10_000 }, '2026-12-31')).toBe(10_000)
    expect(giftUnderlagOf({ '1581': 10_000 }, '2026-06-30')).toBe(10_000)
    expect(giftUnderlagOf({}, '2026-12-31')).toBe(0)
    expect(giftUnderlagOf({ '1581': 10_000 }, '2025-12-31')).toBe(0)
  })
})
