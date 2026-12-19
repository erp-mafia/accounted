import { describe, expect, it } from 'vitest'
import { paidByRoundedTransfers } from '../dividend-math'

const of = (...amounts: number[]) => amounts.map((amount) => ({ amount }))

describe('paidByRoundedTransfers', () => {
  it.each([
    [of(33_333, 33_333, 33_333), true],
    [of(50_000.5, 50_000), true],
    [of(50_000, 50_000), false],
    [of(99_999.99), false],
    [of(100_000, 100_000), false],
    [of(49_999, 49_999), false],
    [of(), false],
  ])('%j of 100 000: %s', (payouts, rounded) => {
    expect(paidByRoundedTransfers(payouts, 100_000)).toBe(rounded)
  })
})
