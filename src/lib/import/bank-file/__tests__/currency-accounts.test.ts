import { describe, it, expect } from 'vitest'
import { currenciesWithoutAccount, needsAccountPerCurrency } from '../currency-accounts'

describe('needsAccountPerCurrency', () => {
  // A payment service's balance is never the company's bank account.
  it('asks every currency of a PayPal download for its account, a bank file for none', () => {
    expect(needsAccountPerCurrency('paypal')).toBe(true)
    expect(needsAccountPerCurrency('seb')).toBe(false)
    expect(needsAccountPerCurrency('wise')).toBe(false)
  })
})

describe('currenciesWithoutAccount', () => {
  it('names each stated currency without an account once, sorted', () => {
    const rows = [{ currency: 'usd' }, { currency: 'SEK' }, { currency: 'EUR' }, { currency: 'USD' }, { currency: null }]
    expect(currenciesWithoutAccount(rows, { EUR: '1932' })).toEqual(['SEK', 'USD'])
    expect(currenciesWithoutAccount(rows, undefined)).toEqual(['EUR', 'SEK', 'USD'])
    expect(currenciesWithoutAccount(rows, { EUR: '1932', SEK: '1935', USD: '1933' })).toEqual([])
  })

  it('counts an empty pick as no account', () => {
    expect(currenciesWithoutAccount([{ currency: 'USD' }], { USD: '' })).toEqual(['USD'])
  })
})
