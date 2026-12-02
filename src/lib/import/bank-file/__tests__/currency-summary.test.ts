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

  it('returns an empty list for no transactions', () => {
    expect(summarizeByCurrency([])).toEqual([])
  })

  it('counts a row the file states no currency for in the account\'s currency', () => {
    const rows = [tx({ amount: 250, currency: null }), tx({ amount: -40.5, currency: null })]

    expect(summarizeByCurrency(rows, 'EUR')).toEqual([{ currency: 'EUR', total_income: 250, total_expenses: -40.5 }])
    // No account chosen yet, or one in kronor: the rows are kronor.
    expect(summarizeByCurrency(rows)).toEqual([{ currency: 'SEK', total_income: 250, total_expenses: -40.5 }])
  })

  it('keeps a stated currency on a foreign account', () => {
    expect(summarizeByCurrency([tx({ amount: 100, currency: 'SEK' })], 'EUR')).toEqual([
      { currency: 'SEK', total_income: 100, total_expenses: 0 },
    ])
  })
})

describe('dominantCurrency', () => {
  it('is the currency most rows state', () => {
    expect(dominantCurrency([{ currency: 'EUR' }, { currency: 'sek' }, { currency: 'eur' }])).toBe('EUR')
  })

  it('is null when no row states one, so the account decides', () => {
    expect(dominantCurrency([{ currency: null }, { currency: '' }])).toBeNull()
    expect(dominantCurrency([])).toBeNull()
  })

  it('counts only the rows that state one', () => {
    expect(dominantCurrency([{ currency: null }, { currency: null }, { currency: 'GBP' }])).toBe('GBP')
  })
})
