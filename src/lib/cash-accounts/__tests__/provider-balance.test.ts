import { describe, expect, it } from 'vitest'
import {
  providerBalanceAccount,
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
