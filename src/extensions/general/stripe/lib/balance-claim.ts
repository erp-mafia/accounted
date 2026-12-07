import type { SupabaseClient } from '@supabase/supabase-js'
import type { CoreEvent } from '@/lib/events/types'
import type { ExtensionContext } from '@/lib/extensions/types'
import { createLogger } from '@/lib/logger'
import { createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { claimProviderBalanceAccounts, readFirstProviderAccount } from '@/lib/cash-accounts/provider-balance-read'

const log = createLogger('ext:stripe:balance-claim')

/**
 * The balance accounts made while the company had one Stripe account name
 * none (lib/cash-accounts/provider-balance.ts). As soon as two accounts are
 * active, those are named after the company's first connected account, by
 * the rule the balance reader uses (readFirstProviderAccount: the earliest
 * that is active or has a balance that names it, so an account that left
 * keeps its history; the earliest active one when none qualifies)
 * (claimProviderBalanceAccounts), so no other account ever reads them as its
 * own and each makes its own instead.
 *
 * With `joining` (the account the Connect callback is about to activate):
 * runs before the activation, and claims when another account is active
 * already. Without it: runs after an activation, and claims when two or more
 * are active. The second covers two callbacks that ran at once, each before
 * the other's activation, so that neither saw the other: the later of the
 * two reads after both activations and claims (claimAfterConnect). Nothing
 * to do with one account active (it keeps the balance accounts, as
 * reconnecting always has), and nothing is written when every balance names
 * an account already. Runs on the service role. Throws when a read or the
 * write fails: before the activation, the activation then fails, and
 * connecting again retries it.
 */
export async function claimFirstAccountBalances(
  supabase: SupabaseClient,
  companyId: string,
  joining?: string,
): Promise<void> {
  const { data, error } = await supabase
    .from('stripe_connections')
    .select('stripe_account_id')
    .eq('company_id', companyId)
    .eq('status', 'active')
    .order('connected_at', { ascending: true })
  if (error) throw new Error(`stripe connections unreadable: ${error.message}`)
  const active = [...new Set(
    ((data ?? []) as Array<{ stripe_account_id: string | null }>)
      .map((row) => row.stripe_account_id)
      .filter((account): account is string => !!account && account !== joining),
  )]
  if (active.length === 0 || (!joining && active.length < 2)) return
  const first = (await readFirstProviderAccount(supabase, companyId, 'stripe')) ?? active[0]
  await claimProviderBalanceAccounts(supabase, companyId, 'stripe', first)
}

/**
 * stripe.connected handler: the claim after an activation
 * (claimFirstAccountBalances without `joining`). Best effort: a failure is
 * logged. Until a claim names them, only the company's first connected
 * account reads the balances that name none (provider-balance-read.ts
 * readsUnnamed), so a sync that runs before it, or a claim that failed,
 * never puts a further account's rows on them; the next connection's claim
 * names them.
 */
export async function claimAfterConnect(
  payload: Extract<CoreEvent, { type: 'stripe.connected' }>['payload'],
  ctx?: ExtensionContext,
): Promise<void> {
  try {
    await claimFirstAccountBalances(ctx?.supabase ?? createServiceClientNoCookies(), payload.companyId)
  } catch (err) {
    log.error('stripe balance accounts not claimed after a connection', {
      companyId: payload.companyId,
      connectionId: payload.connectionId,
      reason: err instanceof Error ? err.message : String(err),
    })
  }
}
