import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/cash-accounts/provider-balance-read', () => ({ claimProviderBalanceAccounts: vi.fn() }))

import { claimProviderBalanceAccounts } from '@/lib/cash-accounts/provider-balance-read'
import { claimFirstAccountBalances } from '../lib/balance-claim'
import { createTableMockSupabase } from '@/tests/helpers'

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(claimProviderBalanceAccounts).mockResolvedValue(1)
})

function active(...accounts: Array<string | null>) {
  return createTableMockSupabase({
    stripe_connections: { data: accounts.map((stripe_account_id, i) => ({ stripe_account_id, id: `conn-${i}` })) },
  })
}

describe('claimFirstAccountBalances', () => {
  it('names the balances after the one account already active before a second joins it', async () => {
    const { supabase, findCalls } = active('acct_a')
    await claimFirstAccountBalances(supabase as never, 'company-1', 'acct_b')
    expect(claimProviderBalanceAccounts).toHaveBeenCalledWith(supabase, 'company-1', 'stripe', 'acct_a')
    expect(findCalls('stripe_connections', 'eq')).toEqual(
      expect.arrayContaining([['company_id', 'company-1'], ['status', 'active']]),
    )
  })

  it('leaves them for the company\'s first account, and for a reconnect of the same account', async () => {
    await claimFirstAccountBalances(active().supabase as never, 'company-1', 'acct_a')
    await claimFirstAccountBalances(active('acct_a').supabase as never, 'company-1', 'acct_a')
    expect(claimProviderBalanceAccounts).not.toHaveBeenCalled()
  })

  it('leaves them when several accounts are already active: they were named when the second came', async () => {
    await claimFirstAccountBalances(active('acct_a', 'acct_b').supabase as never, 'company-1', 'acct_c')
    expect(claimProviderBalanceAccounts).not.toHaveBeenCalled()
  })

  it('throws when the connections cannot be read, and when the claim fails', async () => {
    const unreadable = createTableMockSupabase({ stripe_connections: { data: null, error: { message: 'timeout' } } })
    await expect(claimFirstAccountBalances(unreadable.supabase as never, 'company-1', 'acct_b')).rejects.toThrow('unreadable')

    vi.mocked(claimProviderBalanceAccounts).mockRejectedValueOnce(new Error('stripe balance accounts not claimed: timeout'))
    await expect(claimFirstAccountBalances(active('acct_a').supabase as never, 'company-1', 'acct_b')).rejects.toThrow('not claimed')
  })
})
