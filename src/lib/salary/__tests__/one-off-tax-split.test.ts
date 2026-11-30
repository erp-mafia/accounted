import { describe, expect, it } from 'vitest'
import { OneOffTaxAllocationError, groupOneOffBasesByRate, splitTaxableIncome } from '../one-off-tax'

describe('splitTaxableIncome', () => {
  it('leaves the engångsbelopp whole when the regular pay absorbs the deductions', () => {
    const split = splitTaxableIncome(12_000, new Map([[30, 10_000]]))
    expect(split.regular).toBe(2_000)
    expect(split.oneOffByRate.get(30)).toBe(10_000)
    expect(split.reduction).toBe(0)
  })

  it('takes the shortfall off the engångsbelopp at one percentage', () => {
    const split = splitTaxableIncome(8_000, new Map([[30, 10_000]]))
    expect(split.regular).toBe(0)
    expect(split.oneOffByRate.get(30)).toBe(8_000)
    expect(split.oneOffAmount).toBe(10_000)
    expect(split.reduction).toBe(2_000)
  })

  it('reduces two rows at the same percentage as one engångsbelopp', () => {
    const bases = groupOneOffBasesByRate([
      { amount: 5_000, oneOffTaxPercent: 30 },
      { amount: 5_000, oneOffTaxPercent: 30 },
    ])
    const split = splitTaxableIncome(9_000, bases)
    expect(split.oneOffByRate.get(30)).toBe(9_000)
    expect(split.reduction).toBe(1_000)
  })

  it('keeps öre exact', () => {
    const split = splitTaxableIncome(4_999.99, new Map([[30, 5_000.01]]))
    expect(split.oneOffByRate.get(30)).toBe(4_999.99)
    expect(split.reduction).toBe(0.02)
  })

  it('refuses when a shortfall reaches engångsbelopp at several percentages', () => {
    expect(() => splitTaxableIncome(1_000, new Map([[30, 1_000], [34, 1_000]]))).toThrow(OneOffTaxAllocationError)
  })

  it('does not refuse at several percentages when nothing taxable is left', () => {
    for (const income of [0, -500]) {
      const split = splitTaxableIncome(income, new Map([[30, 1_000], [34, 1_000]]))
      expect(split.regular).toBe(0)
      expect(split.oneOffByRate.get(30)).toBe(0)
      expect(split.oneOffByRate.get(34)).toBe(0)
      expect(split.reduction).toBe(2_000)
    }
  })

  it('does not refuse at several percentages when the regular pay absorbs the deductions', () => {
    const split = splitTaxableIncome(2_500, new Map([[30, 1_000], [34, 1_000]]))
    expect(split.regular).toBe(500)
    expect(split.reduction).toBe(0)
  })
})
