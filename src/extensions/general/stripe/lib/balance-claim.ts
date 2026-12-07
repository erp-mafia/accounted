import type { SupabaseClient } from '@supabase/supabase-js'
import { claimProviderBalanceAccounts } from '@/lib/cash-accounts/provider-balance-read'

/**
 * Before a Stripe account becomes active in a company beside another one,
 * the balance accounts made while the company had one Stripe account are
 * named after that account (claimProviderBalanceAccounts), so the new account
 * never reads them as its own and makes its own instead. Nothing to do when
 * no other account is active (the new one is then the company's only, and
 * keeps the balance accounts, as reconnecting always has), or when several
 * are (theirs were named when the second came). Runs on the service role in
 * the Connect callback, before the activation. Throws when a read or the
 * write fails: the activation then fails, and connecting again retries it.
 */
export async function claimFirstAccountBalances(
  supabase: SupabaseClient,
  companyId: string,
  newAccount: string,
): Promise<void> {
  const { data, error } = await supabase
    .from('stripe_connections')
    .select('stripe_account_id')
    .eq('company_id', companyId)
    .eq('status', 'active')
  if (error) throw new Error(`stripe connections unreadable: ${error.message}`)
  const others = new Set(
    ((data ?? []) as Array<{ stripe_account_id: string | null }>)
      .map((row) => row.stripe_account_id)
      .filter((account): account is string => !!account && account !== newAccount),
  )
  if (others.size !== 1) return
  await claimProviderBalanceAccounts(supabase, companyId, 'stripe', [...others][0])
}
