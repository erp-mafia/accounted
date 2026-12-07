import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/cash-accounts/provider-balance-read', () => ({
  claimProviderBalanceAccounts: vi.fn(),
  readFirstProviderAccount: vi.fn(),
}))

import { claimProviderBalanceAccounts, readFirstProviderAccount } from '@/lib/cash-accounts/provider-balance-read'
import { claimAfterConnect, claimFirstAccountBalances } from '../lib/balance-claim'
import { createTableMockSupabase } from '@/tests/helpers'

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(claimProviderBalanceAccounts).mockResolvedValue(1)
  // No first account by the reader's rule: the earliest active one.
  vi.mocked(readFirstProviderAccount).mockResolvedValue(null)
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

  it('names them after the earliest active account when several are active already', async () => {
    // Named when the second came, the claim writes nothing; left over from two connections at once, it names them now.
    const { supabase, findCalls } = active('acct_a', 'acct_b')
    await claimFirstAccountBalances(supabase as never, 'company-1', 'acct_c')
    expect(claimProviderBalanceAccounts).toHaveBeenCalledWith(supabase, 'company-1', 'stripe', 'acct_a')
    expect(findCalls('stripe_connections', 'order')).toEqual([['connected_at', { ascending: true }]])
  })

  it('names them after the company\'s first account by the balance reader\'s rule, also one that left with its own balance', async () => {
    // acct_a left with a balance that names it; acct_b is active, acct_a comes back: the old balances stay acct_a's.
    vi.mocked(readFirstProviderAccount).mockResolvedValueOnce('acct_a')
    const { supabase } = active('acct_b')
    await claimFirstAccountBalances(supabase as never, 'company-1', 'acct_a')
    expect(readFirstProviderAccount).toHaveBeenCalledWith(supabase, 'company-1', 'stripe')
    expect(claimProviderBalanceAccounts).toHaveBeenCalledWith(supabase, 'company-1', 'stripe', 'acct_a')
  })

  it('after an activation, names them once two accounts are active, never for one', async () => {
    // Two callbacks at once: each saw no other before its activation, the later one sees both after.
    const both = active('acct_a', 'acct_b')
    await claimFirstAccountBalances(both.supabase as never, 'company-1')
    expect(claimProviderBalanceAccounts).toHaveBeenCalledWith(both.supabase, 'company-1', 'stripe', 'acct_a')

    vi.mocked(claimProviderBalanceAccounts).mockClear()
    await claimFirstAccountBalances(active('acct_a').supabase as never, 'company-1')
    expect(claimProviderBalanceAccounts).not.toHaveBeenCalled()
  })

  it('stripe.connected: claims after the activation and only logs a failure', async () => {
    const both = active('acct_a', 'acct_b')
    const payload = { connectionId: 'conn-1', stripeAccountId: 'acct_b', livemode: true, userId: 'user-1', companyId: 'company-1' }
    await claimAfterConnect(payload, { supabase: both.supabase } as never)
    expect(claimProviderBalanceAccounts).toHaveBeenCalledWith(both.supabase, 'company-1', 'stripe', 'acct_a')

    vi.mocked(claimProviderBalanceAccounts).mockRejectedValueOnce(new Error('stripe balance accounts not claimed: timeout'))
    await expect(claimAfterConnect(payload, { supabase: active('acct_a', 'acct_b').supabase } as never)).resolves.toBeUndefined()
  })

  it('throws when the connections cannot be read, and when the claim fails', async () => {
    const unreadable = createTableMockSupabase({ stripe_connections: { data: null, error: { message: 'timeout' } } })
    await expect(claimFirstAccountBalances(unreadable.supabase as never, 'company-1', 'acct_b')).rejects.toThrow('unreadable')

    vi.mocked(claimProviderBalanceAccounts).mockRejectedValueOnce(new Error('stripe balance accounts not claimed: timeout'))
    await expect(claimFirstAccountBalances(active('acct_a').supabase as never, 'company-1', 'acct_b')).rejects.toThrow('not claimed')
  })
})
