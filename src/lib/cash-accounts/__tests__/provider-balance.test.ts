import { describe, expect, it } from 'vitest'
import {
  hasOtherProviderAccountBalance,
  isProviderOwnCurrencyBalance,
  providerBalanceAccount,
  providerBalanceName,
  providerBalanceStartLedger,
  providerCurrencyBalanceAccounts,
  providerCurrencyBalanceName,
  providerCurrencyBalanceSlot,
  type ProviderBalanceRow,
} from '../provider-balance'
import { providerBalanceLedgers } from '../provider-balance-read'
import { createTableMockSupabase } from '@/tests/helpers'

const row = (overrides: Partial<ProviderBalanceRow> & { id: string; ledger_account: string }): ProviderBalanceRow => ({
  bank_connection_id: null,
  payment_provider: null,
  currency: 'SEK',
  ...overrides,
})

const SEK_MARKED = row({ id: 'sek', ledger_account: '1943', payment_provider: 'stripe' })
const USD_MARKED = row({ id: 'usd', ledger_account: '1935', payment_provider: 'stripe', currency: 'USD' })
const UNMARKED_1686 = row({ id: 'plain', ledger_account: '1686' })

describe('providerBalanceAccount', () => {
  it('answers the SEK balance by default, never the one in another currency', () => {
    expect(providerBalanceAccount([USD_MARKED, SEK_MARKED], 'stripe')?.id).toBe('sek')
    expect(providerBalanceAccount([USD_MARKED], 'stripe')).toBeNull()
  })

  it('keeps the unmarked 1686 account as the SEK balance while none is marked', () => {
    expect(providerBalanceAccount([USD_MARKED, UNMARKED_1686], 'stripe')?.id).toBe('plain')
  })

  it('reads a row without a currency as SEK', () => {
    expect(providerBalanceAccount([{ ...SEK_MARKED, currency: undefined }], 'stripe')?.id).toBe('sek')
  })

  it('answers the balance in a currency only from the account marked in it', () => {
    expect(providerBalanceAccount([SEK_MARKED, USD_MARKED], 'stripe', 'usd')?.id).toBe('usd')
    // The unmarked 1686 account is the SEK balance's place, never another currency's.
    expect(providerBalanceAccount([UNMARKED_1686], 'stripe', 'USD')).toBeNull()
  })

  it('never answers an account a bank connection holds', () => {
    expect(providerBalanceAccount([{ ...USD_MARKED, bank_connection_id: 'bank-1' }], 'stripe', 'USD')).toBeNull()
  })
})

describe('providerCurrencyBalanceAccounts', () => {
  it('lists the marked balances in other currencies than SEK', () => {
    const eur = row({ id: 'eur', ledger_account: '1936', payment_provider: 'stripe', currency: 'EUR' })
    expect(providerCurrencyBalanceAccounts([SEK_MARKED, USD_MARKED, UNMARKED_1686, eur], 'stripe').map((r) => r.id)).toEqual([
      'usd',
      'eur',
    ])
  })
})

describe('providerCurrencyBalanceSlot', () => {
  it('takes the first free-use bank account no cash account holds and the chart does not name', () => {
    expect(providerCurrencyBalanceSlot(['1930', '1686'], [])).toBe('1931')
    expect(providerCurrencyBalanceSlot(['1931'], ['1935'])).toBe('1936')
  })

  it('never takes a currency default (1932-1934), where the bank puts the company\'s own account', () => {
    expect(providerCurrencyBalanceSlot(['1931'], [])).toBe('1935')
  })

  it('answers null rather than a number the chart already has', () => {
    const chart = Array.from({ length: 29 }, (_, i) => String(1931 + i))
    expect(providerCurrencyBalanceSlot([], chart)).toBeNull()
  })
})

describe('providerCurrencyBalanceName', () => {
  it('names the balance and its currency', () => {
    expect(providerCurrencyBalanceName('stripe', 'usd')).toBe('Stripe-saldo USD')
  })
})

describe('providerBalanceLedgers', () => {
  it('lists the SEK balance first, then each other currency', async () => {
    const { supabase } = createTableMockSupabase({ cash_accounts: { data: [USD_MARKED, SEK_MARKED] } })
    expect(await providerBalanceLedgers(supabase as never, 'company-1', 'stripe')).toEqual(['1943', '1935'])
  })

  it('starts from 1686 while the SEK balance has no account yet', async () => {
    const { supabase } = createTableMockSupabase({ cash_accounts: { data: [USD_MARKED] } })
    expect(await providerBalanceLedgers(supabase as never, 'company-1', 'stripe')).toEqual(['1686', '1935'])
  })

  it('throws when the cash accounts cannot be read', async () => {
    const { supabase } = createTableMockSupabase({ cash_accounts: { data: null, error: { code: '57014', message: 'timeout' } } })
    await expect(providerBalanceLedgers(supabase as never, 'company-1', 'stripe')).rejects.toThrow('cash accounts unreadable')
  })
})

describe('several provider accounts in one company', () => {
  const A_SEK = row({ id: 'a-sek', ledger_account: '1686', payment_provider: 'stripe', payment_provider_account: 'acct_a' })
  const A_USD = row({ id: 'a-usd', ledger_account: '1935', payment_provider: 'stripe', payment_provider_account: 'acct_a', currency: 'USD' })
  const B_SEK = row({ id: 'b-sek', ledger_account: '1931', payment_provider: 'stripe', payment_provider_account: 'acct_b' })

  it('answers each account its own balance, never another account\'s', () => {
    const rows = [A_SEK, A_USD, B_SEK]
    expect(providerBalanceAccount(rows, 'stripe', undefined, 'acct_a')?.id).toBe('a-sek')
    expect(providerBalanceAccount(rows, 'stripe', undefined, 'acct_b')?.id).toBe('b-sek')
    expect(providerBalanceAccount([A_SEK, A_USD], 'stripe', undefined, 'acct_b')).toBeNull()
    expect(providerBalanceAccount(rows, 'stripe', 'USD', 'acct_b')).toBeNull()
  })

  it('reads a balance that names no account as the account of a company that had one', () => {
    expect(providerBalanceAccount([SEK_MARKED], 'stripe', undefined, 'acct_a')?.id).toBe('sek')
    expect(providerBalanceAccount([UNMARKED_1686], 'stripe', undefined, 'acct_a')?.id).toBe('plain')
  })

  it('lists only the account\'s own balances in other currencies', () => {
    expect(providerCurrencyBalanceAccounts([A_SEK, A_USD, B_SEK], 'stripe', 'acct_a').map((r) => r.id)).toEqual(['a-usd'])
    expect(providerCurrencyBalanceAccounts([A_SEK, A_USD, B_SEK], 'stripe', 'acct_b')).toEqual([])
  })

  it('starts the first connected account on 1686 and every further one on a number of its own', () => {
    expect(providerBalanceStartLedger([], 'stripe', 'SEK', true)).toBe('1686')
    expect(providerBalanceStartLedger([A_USD], 'stripe', 'SEK', true)).toBe('1686')
    // A further account, even while the first has no balance yet: two feeds starting at once never share 1686.
    expect(providerBalanceStartLedger([], 'stripe', 'SEK', false)).toBeNull()
    expect(providerBalanceStartLedger([], 'stripe', 'USD', true)).toBeNull()
    // 1686 held by any cash account: the balance goes elsewhere rather than share it.
    expect(providerBalanceStartLedger([UNMARKED_1686], 'stripe', 'SEK', true)).toBeNull()
  })

  it('never gives a further account a balance that names no account once another has one that names it', () => {
    const leftover = row({ id: 'leftover', ledger_account: '1943', payment_provider: 'stripe' })
    const leftoverUsd = row({ id: 'leftover-usd', ledger_account: '1936', payment_provider: 'stripe', currency: 'USD' })
    expect(providerBalanceAccount([A_SEK, leftover], 'stripe', undefined, 'acct_b')).toBeNull()
    expect(providerBalanceAccount([A_SEK, UNMARKED_1686], 'stripe', undefined, 'acct_b')).toBeNull()
    expect(providerCurrencyBalanceAccounts([A_SEK, leftoverUsd], 'stripe', 'acct_b')).toEqual([])
    // The account the stamped one names keeps reading its own.
    expect(providerBalanceAccount([A_SEK, leftover], 'stripe', undefined, 'acct_a')?.id).toBe('a-sek')
  })

  it('gives a balance that names no account to the company\'s first account alone, when the caller knows which is first', () => {
    // Two accounts connected at once, before the claim named the old balances.
    const leftover = row({ id: 'leftover', ledger_account: '1943', payment_provider: 'stripe' })
    const leftoverUsd = row({ id: 'leftover-usd', ledger_account: '1936', payment_provider: 'stripe', currency: 'USD' })
    expect(providerBalanceAccount([leftover], 'stripe', undefined, 'acct_b', false)).toBeNull()
    expect(providerBalanceAccount([UNMARKED_1686], 'stripe', undefined, 'acct_b', false)).toBeNull()
    expect(providerCurrencyBalanceAccounts([leftoverUsd], 'stripe', 'acct_b', false)).toEqual([])
    // The first keeps them, also once the further account has made its own.
    expect(providerBalanceAccount([leftover, B_SEK], 'stripe', undefined, 'acct_a', true)?.id).toBe('leftover')
    expect(providerCurrencyBalanceAccounts([leftoverUsd, B_SEK], 'stripe', 'acct_a', true).map((r) => r.id)).toEqual(['leftover-usd'])
    // Its own balance in a currency comes before one that names none.
    expect(providerBalanceAccount([leftover, A_SEK], 'stripe', undefined, 'acct_a', true)?.id).toBe('a-sek')
    expect(providerCurrencyBalanceAccounts([leftoverUsd, A_USD], 'stripe', 'acct_a', true).map((r) => r.id)).toEqual(['a-usd'])
  })

  it('knows another account has a balance only from a balance that names it', () => {
    expect(hasOtherProviderAccountBalance([A_SEK], 'stripe', 'acct_b')).toBe(true)
    expect(hasOtherProviderAccountBalance([A_SEK], 'stripe', 'acct_a')).toBe(false)
    expect(hasOtherProviderAccountBalance([SEK_MARKED, UNMARKED_1686], 'stripe', 'acct_b')).toBe(false)
  })

  it('treats every account\'s own-currency balance as one that moves between 1686 and the bank accounts', () => {
    const rows = [A_SEK, A_USD, B_SEK]
    expect(isProviderOwnCurrencyBalance(rows, 'stripe', 'a-sek')).toBe(true)
    expect(isProviderOwnCurrencyBalance(rows, 'stripe', 'b-sek')).toBe(true)
    expect(isProviderOwnCurrencyBalance(rows, 'stripe', 'a-usd')).toBe(false)
    expect(isProviderOwnCurrencyBalance([UNMARKED_1686], 'stripe', 'plain')).toBe(true)
  })

  it('names a further account\'s balance after the account', () => {
    expect(providerBalanceName('stripe', 'SEK')).toBe('Stripe-saldo')
    expect(providerBalanceName('stripe', 'SEK', ' Butik ')).toBe('Stripe-saldo Butik')
    expect(providerBalanceName('stripe', 'usd', 'Butik')).toBe('Stripe-saldo Butik USD')
  })

  it('lists only the account\'s own ledgers', async () => {
    const { supabase } = createTableMockSupabase({ cash_accounts: { data: [A_SEK, A_USD, B_SEK] } })
    expect(await providerBalanceLedgers(supabase as never, 'company-1', 'stripe', 'acct_a')).toEqual(['1686', '1935'])
    expect(await providerBalanceLedgers(supabase as never, 'company-1', 'stripe', 'acct_b')).toEqual(['1931'])
  })

  it('has no ledger yet for a further account with no balance, rather than guess 1686', async () => {
    const { supabase } = createTableMockSupabase({ cash_accounts: { data: [A_SEK] } })
    expect(await providerBalanceLedgers(supabase as never, 'company-1', 'stripe', 'acct_b')).toEqual([])
  })
})
