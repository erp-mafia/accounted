import { describe, expect, it } from 'vitest'
import { ink2ResultRows, ink2sDeficitRows } from '../types'

describe('ink2sDeficitRows (INK2S 4.14)', () => {
  it('shows the deficit brought forward and each reduction with an amount', () => {
    expect(ink2sDeficitRows({ '7763': 1_000_000, '7671': 0, '7672': 950_000 }).map((r) => [r.code, r.amount])).toEqual([
      ['4.14a', 1_000_000],
      ['4.14c', 950_000],
    ])
    expect(ink2sDeficitRows({ '7763': 0, '7671': 0, '7672': 0 })).toEqual([])
  })
})

describe('ink2ResultRows (INK2 1.1 and 1.2)', () => {
  it('carries both 1.1 and 1.2 in a year with a koncernbidragsspärr', () => {
    expect(ink2ResultRows({ '7104': 150_000, '7114': 950_000 }).map((r) => [r.field, r.amount])).toEqual([
      ['7104', 150_000],
      ['7114', 950_000],
    ])
  })

  it('shows one of them otherwise, and 1.2 at zero for a zero result', () => {
    expect(ink2ResultRows({ '7104': 406_000, '7114': 0 }).map((r) => r.field)).toEqual(['7104'])
    expect(ink2ResultRows({ '7104': 0, '7114': 0 })).toEqual([{ field: '7114', label: 'Underskott (punkt 1.2)', amount: 0 }])
  })
})
