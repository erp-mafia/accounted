import { describe, expect, it } from 'vitest'
import { cashAccountChosenTwice, cashAccountsOfOtherBalances, feedCashAccountRefusal, type FeedCashAccount } from '../cash-account-choice'

const account = (over: Partial<FeedCashAccount> = {}): FeedCashAccount => ({ id: 'cash-1', currency: 'SEK', bank_connection_id: null, ...over })

describe('feedCashAccountRefusal', () => {
  it('takes a manual account in the balance\'s currency, whatever the case it is written in', () => {
    expect(feedCashAccountRefusal(account(), 'SEK')).toBeNull()
    expect(feedCashAccountRefusal(account({ kind: 'bank', payment_provider: null, currency: 'sek' }), 'SEK')).toBeNull()
  })

  it('refuses another currency, a company card, an account a bank connection feeds and another provider\'s balance', () => {
    expect(feedCashAccountRefusal(account({ currency: 'EUR' }), 'SEK')).toBe('PAYMENT_FEED_CASH_ACCOUNT_CURRENCY')
    expect(feedCashAccountRefusal(account({ enabled: false }), 'SEK')).toBe('PAYMENT_FEED_CASH_ACCOUNT_DISABLED')
    expect(feedCashAccountRefusal(account({ enabled: true }), 'SEK')).toBeNull()
    expect(feedCashAccountRefusal(account({ kind: 'card' }), 'SEK')).toBe('PAYMENT_FEED_CASH_ACCOUNT_CARD')
    expect(feedCashAccountRefusal(account({ bank_connection_id: 'bank-1' }), 'SEK')).toBe('PAYMENT_FEED_CASH_ACCOUNT_BANK_FED')
    expect(feedCashAccountRefusal(account({ payment_provider: 'stripe' }), 'SEK')).toBe('PAYMENT_FEED_CASH_ACCOUNT_PROVIDER_BALANCE')
  })

  it('names the currency first: an account in another currency is refused for that, whatever else it is', () => {
    expect(feedCashAccountRefusal(account({ currency: 'EUR', kind: 'card', bank_connection_id: 'bank-1' }), 'SEK')).toBe(
      'PAYMENT_FEED_CASH_ACCOUNT_CURRENCY',
    )
  })
})

describe('cashAccountChosenTwice', () => {
  it('finds the account two balances share, and none when each has its own or none', () => {
    expect(cashAccountChosenTwice([{ cash_account_id: 'a' }, { cash_account_id: null }, { cash_account_id: 'a' }])).toBe('a')
    expect(cashAccountChosenTwice([{ cash_account_id: 'a' }, { cash_account_id: 'b' }, { cash_account_id: null }, { cash_account_id: null }])).toBeNull()
  })
})

describe('cashAccountsOfOtherBalances', () => {
  const others = [{ accounts: [{ cash_account_id: 'x' }, { cash_account_id: null }] }, { accounts: [{ cash_account_id: 'y' }] }]

  it('collects what the other connections\' balances land on', () => {
    expect([...cashAccountsOfOtherBalances(others)].sort()).toEqual(['x', 'y'])
  })

  it('adds the other balances of the same connection, never the balance asked about', () => {
    const own = {
      accounts: [
        { ref: 'one', cash_account_id: 'a' },
        { ref: 'two', cash_account_id: 'b' },
      ],
      ref: 'one',
    }
    expect([...cashAccountsOfOtherBalances(others, own)].sort()).toEqual(['b', 'x', 'y'])
  })
})
