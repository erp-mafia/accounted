import { describe, it, expect } from 'vitest'
import { dominantCurrency, summarizeByCurrency } from '../currency-summary'
import type { ParsedBankTransaction } from '../types'

function tx(overrides: Partial<ParsedBankTransaction>): ParsedBankTransaction {
  return {
    date: '2026-07-01',
    description: 'Test',
    amount: 0,
    currency: 'SEK',
    ...overrides,
  }
}

describe('summarizeByCurrency', () => {
  it('groups income and expenses per currency instead of mixing them', () => {
    const result = summarizeByCurrency([
      tx({ amount: 2500, currency: 'USD' }),
      tx({ amount: -100.5, currency: 'USD' }),
      tx({ amount: 1000, currency: 'SEK' }),
      tx({ amount: -250, currency: 'SEK' }),
      tx({ amount: -30, currency: 'EUR' }),
    ])

    expect(result).toEqual([
      { currency: 'EUR', total_income: 0, total_expenses: -30 },
      { currency: 'SEK', total_income: 1000, total_expenses: -250 },
      { currency: 'USD', total_income: 2500, total_expenses: -100.5 },
    ])
  })

  it('defaults a missing currency to SEK and rounds to ore', () => {
    const result = summarizeByCurrency([
      tx({ amount: 0.105, currency: '' }),
      tx({ amount: 0.105, currency: '' }),
    ])

    expect(result).toEqual([{ currency: 'SEK', total_income: 0.21, total_expenses: 0 }])
  })

  it('counts rows that state no currency in the currency of their account', () => {
    expect(summarizeByCurrency([tx({ amount: 10, currency: null }), tx({ amount: -4, currency: 'EUR' })], 'EUR')).toEqual([
      { currency: 'EUR', total_income: 10, total_expenses: -4 },
    ])
  })

  it('returns an empty list for no transactions', () => {
    expect(summarizeByCurrency([])).toEqual([])
  })
})

describe('dominantCurrency', () => {
  it('is the currency most rows state', () => {
    expect(dominantCurrency([
      tx({ currency: 'EUR' }),
      tx({ currency: 'sek' }),
      tx({ currency: 'eur' }),
    ])).toBe('EUR')
  })

  it('is a currency more than half of all rows state, rows stating none counting against it', () => {
    expect(dominantCurrency([tx({ currency: null }), tx({ currency: 'USD' }), tx({ currency: 'USD' })])).toBe('USD')
    // A bank export without a currency column and one stray USD row.
    const stray = [...Array.from({ length: 100 }, () => tx({ currency: null })), tx({ currency: 'USD' })]
    expect(dominantCurrency(stray)).toBeNull()
    expect(dominantCurrency([tx({ currency: null }), tx({ currency: 'USD' })])).toBeNull()
  })

  it('is null when no currency covers more than half of the rows', () => {
    expect(dominantCurrency([tx({ currency: 'USD' }), tx({ currency: 'EUR' }), tx({ currency: 'SEK' })])).toBeNull()
  })

  // A bank export without a currency column: the account decides, never a guess.
  it('is null when no row states a currency', () => {
    expect(dominantCurrency([tx({ currency: null }), tx({ currency: '' })])).toBeNull()
    expect(dominantCurrency([])).toBeNull()
  })
})
