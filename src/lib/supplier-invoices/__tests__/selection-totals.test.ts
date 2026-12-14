import { describe, expect, it } from 'vitest'
import { selectionTotals } from '../selection-totals'

describe('selectionTotals', () => {
  it('adds what is left on each picked invoice', () => {
    expect(
      selectionTotals([
        { remaining_amount: 1989, currency: 'SEK' },
        { remaining_amount: 12990, currency: 'SEK' },
        { remaining_amount: 6244, currency: 'SEK' },
      ]),
    ).toEqual([{ currency: 'SEK', amount: 21223 }])
  })

  it('counts a partly paid invoice with its rest, not its total', () => {
    // The list rows carry both; only remaining_amount is read.
    const partlyPaid = { total: 10000, remaining_amount: 2500.5, currency: 'SEK' }
    expect(selectionTotals([partlyPaid, { remaining_amount: 99.5, currency: 'SEK' }])).toEqual([
      { currency: 'SEK', amount: 2600 },
    ])
  })

  it('sums to the öre without float drift', () => {
    expect(
      selectionTotals([
        { remaining_amount: 0.1, currency: 'SEK' },
        { remaining_amount: 0.2, currency: 'SEK' },
      ]),
    ).toEqual([{ currency: 'SEK', amount: 0.3 }])
  })

  it('never adds euro to kronor: one total per currency, kronor first', () => {
    expect(
      selectionTotals([
        { remaining_amount: 1200, currency: 'USD' },
        { remaining_amount: 500, currency: 'EUR' },
        { remaining_amount: 1000, currency: 'SEK' },
        { remaining_amount: 250.25, currency: 'EUR' },
      ]),
    ).toEqual([
      { currency: 'SEK', amount: 1000 },
      { currency: 'EUR', amount: 750.25 },
      { currency: 'USD', amount: 1200 },
    ])
  })

  it('reads a NULL currency as the legacy kronor default', () => {
    expect(
      selectionTotals([
        { remaining_amount: 100, currency: null },
        { remaining_amount: 50, currency: 'SEK' },
      ]),
    ).toEqual([{ currency: 'SEK', amount: 150 }])
  })

  it('reads a numeric column that arrives as a string', () => {
    expect(selectionTotals([{ remaining_amount: '1989.40', currency: 'SEK' }])).toEqual([
      { currency: 'SEK', amount: 1989.4 },
    ])
  })

  it('has no total for an empty selection', () => {
    expect(selectionTotals([])).toEqual([])
  })
})
