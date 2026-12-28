import { describe, expect, it } from 'vitest'
import {
  countryHasRate,
  isReverseChargeRate,
  rateInCountry,
  reverseChargeRateDefault,
  reverseChargeRateOf,
  standardRate,
} from '../reverse-charge-rate'

describe('reverseChargeRateDefault', () => {
  it('keeps the row\'s own sats when it is a Swedish sats a reverse-charge purchase can carry', () => {
    expect(reverseChargeRateDefault(0.25)).toBe(0.25)
    expect(reverseChargeRateDefault(0.12)).toBe(0.12)
    expect(reverseChargeRateDefault(0.06)).toBe(0.06)
  })

  // Issue #227: a row read at 0 % got a reverse-charge sats of 0, which the
  // sats select cannot show and the API refuses.
  it('gives 25 % for a row read at 0 %, never 0', () => {
    expect(reverseChargeRateDefault(0)).toBe(0.25)
  })

  it('gives 25 % for a rate that is not Swedish, a percent-shaped one or none', () => {
    expect(reverseChargeRateDefault(0.2)).toBe(0.25)
    expect(reverseChargeRateDefault(0.19)).toBe(0.25)
    expect(reverseChargeRateDefault(12)).toBe(0.25)
    expect(reverseChargeRateDefault(-0.25)).toBe(0.25)
    expect(reverseChargeRateDefault(Number.NaN)).toBe(0.25)
    expect(reverseChargeRateDefault(null)).toBe(0.25)
    expect(reverseChargeRateDefault(undefined)).toBe(0.25)
  })
})

describe('isReverseChargeRate', () => {
  it('is true for 6, 12 and 25 % only', () => {
    expect([0.06, 0.12, 0.25].every(isReverseChargeRate)).toBe(true)
    expect([0, 0.2, 25, null, undefined].some(isReverseChargeRate)).toBe(false)
  })
})

describe('reverseChargeRateOf', () => {
  it('is the sats the row holds when it is one a reverse-charge purchase can carry', () => {
    expect(reverseChargeRateOf({ vat_rate: 0.25, reverse_charge_rate: 0.06 })).toBe(0.06)
    expect(reverseChargeRateOf({ vat_rate: 0, reverse_charge_rate: 0.12 })).toBe(0.12)
  })

  it('is the row\'s default where it holds none, or one the API would refuse', () => {
    expect(reverseChargeRateOf({ vat_rate: 0.12 })).toBe(0.12)
    expect(reverseChargeRateOf({ vat_rate: 0.12, reverse_charge_rate: null })).toBe(0.12)
    expect(reverseChargeRateOf({ vat_rate: 0, reverse_charge_rate: 0 })).toBe(0.25)
    expect(reverseChargeRateOf({ vat_rate: 0.12, reverse_charge_rate: 0 })).toBe(0.12)
    expect(reverseChargeRateOf({})).toBe(0.25)
  })
})

describe('under a VAT registration in another country', () => {
  const NL = [0.21, 0.09]
  const FR = [0.2, 0.1, 0.055, 0.021]

  it('has that country\'s rates, and Sweden\'s without one', () => {
    expect([0.21, 0.09].every((rate) => countryHasRate(rate, NL))).toBe(true)
    expect([0.25, 0.12, 0, null, undefined].some((rate) => countryHasRate(rate, NL))).toBe(false)
    expect([0.25, 0.12, 0.06].every((rate) => countryHasRate(rate))).toBe(true)
    expect([0.21, 0, null].some((rate) => countryHasRate(rate, null))).toBe(false)
  })

  it('starts a row on its highest rate, whatever order they are listed in', () => {
    expect(standardRate(FR)).toBe(0.2)
    expect(standardRate([0.09, 0.21])).toBe(0.21)
    expect(standardRate(null)).toBe(0.25)
    expect(standardRate([])).toBe(0.25)
  })

  it('self-assesses at the row\'s own rate where the country has it, else at its highest', () => {
    expect(reverseChargeRateDefault(0.09, NL)).toBe(0.09)
    expect(reverseChargeRateDefault(0.25, NL)).toBe(0.21)
    expect(reverseChargeRateDefault(0, NL)).toBe(0.21)
    expect(reverseChargeRateOf({ vat_rate: 0.2, reverse_charge_rate: 0.055 }, FR)).toBe(0.055)
    expect(reverseChargeRateOf({ vat_rate: 0.1, reverse_charge_rate: 0.25 }, FR)).toBe(0.1)
  })

  it('moves a row between countries: 0 % and a shared rate stay, any other becomes the standard rate', () => {
    expect(rateInCountry(0.25, NL)).toBe(0.21)
    expect(rateInCountry(0.09, NL)).toBe(0.09)
    expect(rateInCountry(0, NL)).toBe(0)
    expect(rateInCountry(undefined, NL)).toBe(0)
    expect(rateInCountry(0.21, null)).toBe(0.25)
    // A Swedish row in the Swedish return is never touched.
    for (const rate of [0.25, 0.12, 0.06, 0]) expect(rateInCountry(rate)).toBe(rate)
  })
})
