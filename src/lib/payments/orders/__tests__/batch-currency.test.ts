import { describe, expect, it } from 'vitest'
import { batchInOneCurrency } from '../batch-currency'

describe('batchInOneCurrency', () => {
  it('holds when every line is in the currency the preview names', () => {
    expect(batchInOneCurrency({ currency: 'SEK', lines: [{ currency: 'SEK' }, { currency: 'SEK' }] })).toBe(true)
    expect(batchInOneCurrency({ currency: 'EUR', lines: [{ currency: 'EUR' }] })).toBe(true)
  })

  it('fails for a payment abroad beside kronor ones, whichever line comes first', () => {
    expect(batchInOneCurrency({ currency: 'SEK', lines: [{ currency: 'SEK' }, { currency: 'EUR' }] })).toBe(false)
    expect(batchInOneCurrency({ currency: 'EUR', lines: [{ currency: 'EUR' }, { currency: 'SEK' }] })).toBe(false)
  })

  it('takes a line that names no currency, and a preview without lines, as saying nothing against it', () => {
    expect(batchInOneCurrency({ currency: 'SEK', lines: [{ account: '2440', debit: 100 }, { currency: null }] })).toBe(true)
    expect(batchInOneCurrency({ currency: 'SEK', amount: 100 })).toBe(true)
    expect(batchInOneCurrency(null)).toBe(true)
  })
})
