import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/cash-accounts/service', () => ({ ensureManualCashAccount: vi.fn() }))
vi.mock('@/lib/cash-accounts/invoice-payee', () => ({ ensureChartAccount: vi.fn() }))

import { ensureManualCashAccount } from '@/lib/cash-accounts/service'
import { ensureChartAccount } from '@/lib/cash-accounts/invoice-payee'
import {
  NoFreeProviderBalanceNumberError,
  claimProviderBalanceAccounts,
  ensureProviderBalanceAccount,
  readOrPlanProviderBalance,
} from '../provider-balance-read'
import type { ProviderBalanceRow } from '../provider-balance'
import { createTableMockSupabase } from '@/tests/helpers'

const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as never
const OWNER_A = { provider: 'stripe' as const, account: 'acct_a', label: 'Butik A', userId: 'user-1' }
const OWNER_B = { ...OWNER_A, account: 'acct_b', label: 'Butik B' }

const row = (overrides: Partial<ProviderBalanceRow> & { id: string; ledger_account: string }): ProviderBalanceRow => ({
  bank_connection_id: null,
  payment_provider: null,
  payment_provider_account: null,
  currency: 'SEK',
  ...overrides,
})

const A_SEK = row({ id: 'a-sek', ledger_account: '1686', payment_provider: 'stripe', payment_provider_account: 'acct_a' })
const B_SEK = row({ id: 'b-sek', ledger_account: '1931', payment_provider: 'stripe', payment_provider_account: 'acct_b' })

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(ensureManualCashAccount).mockResolvedValue('cash-1686')
  vi.mocked(ensureChartAccount).mockResolvedValue(undefined as never)
})

describe('ensureProviderBalanceAccount', () => {
  it('makes the first account\'s balance on 1686, marked with its account', async () => {
    const { supabase } = createTableMockSupabase({ cash_accounts: { data: [] } })
    expect(await ensureProviderBalanceAccount(supabase as never, 'company-1', OWNER_A, 'SEK', log)).toEqual({
      id: 'cash-1686',
      ledger: '1686',
    })
    expect(ensureManualCashAccount).toHaveBeenCalledWith(supabase, 'company-1', '1686', 'SEK', 'Stripe-saldo', {
      payment_provider: 'stripe',
      payment_provider_account: 'acct_a',
    })
  })

  it('makes a further account\'s balance on a free bank account named after it, never on 1686', async () => {
    const { supabase, payloads } = createTableMockSupabase({
      cash_accounts: [{ data: [A_SEK] }, { data: { id: 'cash-b' } }],
      chart_of_accounts: { data: [] },
    })
    expect(await ensureProviderBalanceAccount(supabase as never, 'company-1', OWNER_B, 'SEK', log)).toEqual({
      id: 'cash-b',
      ledger: '1931',
    })
    expect(payloads('cash_accounts', 'insert')[0]).toEqual({
      company_id: 'company-1',
      ledger_account: '1931',
      currency: 'SEK',
      name: 'Stripe-saldo Butik B',
      enabled: true,
      is_primary: false,
      invoice_payee: false,
      source: 'manual',
      payment_provider: 'stripe',
      payment_provider_account: 'acct_b',
    })
    expect(ensureChartAccount).toHaveBeenCalledWith(supabase, 'company-1', 'user-1', '1931', 'Stripe-saldo Butik B')
    expect(ensureManualCashAccount).not.toHaveBeenCalled()
  })

  it('never starts a further account on 1686, even before the first account has a balance', async () => {
    // Both accounts' first runs at once: only the one connected first may take 1686.
    const first = createTableMockSupabase({
      cash_accounts: { data: [] },
      stripe_connections: { data: [{ stripe_account_id: 'acct_a' }] },
    })
    expect(await ensureProviderBalanceAccount(first.supabase as never, 'company-1', OWNER_A, 'SEK', log)).toEqual({
      id: 'cash-1686',
      ledger: '1686',
    })
    expect(first.findCalls('stripe_connections', 'order')).toEqual([['connected_at', { ascending: true }]])

    const further = createTableMockSupabase({
      cash_accounts: [{ data: [] }, { data: { id: 'cash-b' } }],
      chart_of_accounts: { data: [] },
      stripe_connections: { data: [{ stripe_account_id: 'acct_a' }] },
    })
    vi.mocked(ensureManualCashAccount).mockClear()
    expect(await ensureProviderBalanceAccount(further.supabase as never, 'company-1', OWNER_B, 'SEK', log)).toEqual({
      id: 'cash-b',
      ledger: '1931',
    })
    expect(ensureManualCashAccount).not.toHaveBeenCalled()
  })

  it('answers the account\'s own balance where it has one', async () => {
    const { supabase, payloads } = createTableMockSupabase({ cash_accounts: { data: [A_SEK, B_SEK] } })
    expect(await ensureProviderBalanceAccount(supabase as never, 'company-1', OWNER_B, 'SEK', log)).toEqual({
      id: 'b-sek',
      ledger: '1931',
    })
    expect(payloads('cash_accounts', 'insert')).toEqual([])
  })

  it('reads the winner when another run made the balance first', async () => {
    const { supabase } = createTableMockSupabase({
      cash_accounts: [{ data: [A_SEK] }, { data: null, error: { code: '23505', message: 'duplicate key' } }, { data: [A_SEK, B_SEK] }],
      chart_of_accounts: { data: [] },
    })
    expect(await ensureProviderBalanceAccount(supabase as never, 'company-1', OWNER_B, 'SEK', log)).toEqual({
      id: 'b-sek',
      ledger: '1931',
    })
  })

  it('refuses when every free-use bank account is taken', async () => {
    const chart = Array.from({ length: 29 }, (_, i) => ({ account_number: String(1931 + i), account_name: 'Bank' }))
    const { supabase } = createTableMockSupabase({ cash_accounts: { data: [A_SEK] }, chart_of_accounts: { data: chart } })
    await expect(ensureProviderBalanceAccount(supabase as never, 'company-1', OWNER_B, 'SEK', log)).rejects.toBeInstanceOf(
      NoFreeProviderBalanceNumberError,
    )
  })
})

describe('readOrPlanProviderBalance', () => {
  it('plans a further account\'s balance without writing', async () => {
    const { supabase, payloads } = createTableMockSupabase({
      cash_accounts: { data: [A_SEK] },
      chart_of_accounts: { data: [] },
    })
    expect(await readOrPlanProviderBalance(supabase as never, 'company-1', OWNER_B)).toEqual({
      account: null,
      ledger: '1931',
      name: 'Stripe-saldo Butik B',
    })
    expect(payloads('cash_accounts', 'insert')).toEqual([])
  })
})

describe('claimProviderBalanceAccounts', () => {
  it('names every balance that names no account after the company\'s one account', async () => {
    const sek = row({ id: 'sek', ledger_account: '1943', payment_provider: 'stripe' })
    const usd = row({ id: 'usd', ledger_account: '1935', payment_provider: 'stripe', currency: 'USD' })
    const bank = row({ id: 'bank', ledger_account: '1930', bank_connection_id: 'bank-1' })
    const { supabase, payloads, findCalls } = createTableMockSupabase({ cash_accounts: [{ data: [sek, usd, bank] }, { data: null }] })
    expect(await claimProviderBalanceAccounts(supabase as never, 'company-1', 'stripe', 'acct_a')).toBe(2)
    expect(payloads('cash_accounts', 'update')).toEqual([{ payment_provider: 'stripe', payment_provider_account: 'acct_a' }])
    expect(findCalls('cash_accounts', 'in')).toContainEqual(['id', ['sek', 'usd']])
    expect(findCalls('cash_accounts', 'is')).toEqual(
      expect.arrayContaining([['payment_provider_account', null], ['bank_connection_id', null]]),
    )
  })

  it('marks the unmarked 1686 balance the feed made', async () => {
    const plain = row({ id: 'plain', ledger_account: '1686' })
    const { supabase, findCalls } = createTableMockSupabase({
      cash_accounts: [{ data: [plain] }, { data: null }],
      stripe_connections: { data: [{ id: 'conn-a' }] },
    })
    expect(await claimProviderBalanceAccounts(supabase as never, 'company-1', 'stripe', 'acct_a')).toBe(1)
    expect(findCalls('cash_accounts', 'in')).toContainEqual(['id', ['plain']])
  })

  it('leaves a balance that names none in a currency the account already has one in', async () => {
    const leftover = row({ id: 'leftover', ledger_account: '1943', payment_provider: 'stripe' })
    const usd = row({ id: 'usd', ledger_account: '1935', payment_provider: 'stripe', currency: 'USD' })
    const { supabase, findCalls } = createTableMockSupabase({ cash_accounts: [{ data: [A_SEK, leftover, usd] }, { data: null }] })
    expect(await claimProviderBalanceAccounts(supabase as never, 'company-1', 'stripe', 'acct_a')).toBe(1)
    expect(findCalls('cash_accounts', 'in')).toContainEqual(['id', ['usd']])
  })

  it('writes nothing when every balance already names its account', async () => {
    const { supabase, payloads } = createTableMockSupabase({ cash_accounts: { data: [A_SEK] } })
    expect(await claimProviderBalanceAccounts(supabase as never, 'company-1', 'stripe', 'acct_a')).toBe(0)
    expect(payloads('cash_accounts', 'update')).toEqual([])
  })

  it('throws when the write fails, so the second account is not activated', async () => {
    const sek = row({ id: 'sek', ledger_account: '1943', payment_provider: 'stripe' })
    const { supabase } = createTableMockSupabase({
      cash_accounts: [{ data: [sek] }, { data: null, error: { code: '57014', message: 'timeout' } }],
    })
    await expect(claimProviderBalanceAccounts(supabase as never, 'company-1', 'stripe', 'acct_a')).rejects.toThrow('not claimed')
  })
})
