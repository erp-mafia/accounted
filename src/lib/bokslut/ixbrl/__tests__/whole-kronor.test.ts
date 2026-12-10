import { describe, expect, it } from 'vitest'
import { hasOre, roundingDifferenceTaker, roundWhole } from '../whole-kronor'

describe('roundWhole', () => {
  it('rounds a half krona away from zero, whatever its sign', () => {
    expect(roundWhole(3_000.5)).toBe(3_001)
    expect(roundWhole(-3_000.5)).toBe(-3_001)
    expect(roundWhole(-0.4)).toBe(0)
  })
})

describe('hasOre', () => {
  it('tells an amount with öre from one in whole kronor', () => {
    expect(hasOre(1_000.5)).toBe(true)
    expect(hasOre(5_000)).toBe(false)
    expect(hasOre(0)).toBe(false)
  })
})

describe('roundingDifferenceTaker', () => {
  const part = (key: string, exact: number) => ({ key, exact, shown: roundWhole(exact) })

  it('gives the krona to the largest part with öre that stays within a krona of its booked amount', () => {
    expect(roundingDifferenceTaker([part('a', 100.6), part('b', 200.6)], -1)).toBe('b')
  })

  it('never gives it to a part booked in whole kronor', () => {
    expect(roundingDifferenceTaker([part('fund', 1_000.5), part('reserve', 5_000)], -1)).toBe('fund')
    expect(roundingDifferenceTaker([part('reserve', 5_000)], -1)).toBeUndefined()
  })

  it('passes over a part the krona would take a krona or more from its booked amount', () => {
    // 100.40 prints 100: another krona down prints 99, 1.40 away.
    expect(roundingDifferenceTaker([part('a', 100.4), part('b', 10.6)], -1)).toBe('b')
    expect(roundingDifferenceTaker([part('a', 100.4)], -1)).toBeUndefined()
  })

  it('takes the earlier of two as large', () => {
    expect(roundingDifferenceTaker([part('a', 0.5), part('b', 0.5)], -1)).toBe('a')
  })
})
