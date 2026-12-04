import type { SupabaseClient } from '@supabase/supabase-js'
import { isMissingColumnError } from '@/lib/pending-operations/agent-reason'
import {
  PROVIDER_BALANCE_DEFAULT_LEDGER,
  providerBalanceAccount,
  type PaymentProvider,
  type ProviderBalanceRow,
} from '@/lib/cash-accounts/provider-balance'

/**
 * The provider-balance rule (lib/cash-accounts/provider-balance.ts) read from
 * the database. Server only: the rule itself is browser-safe, this is not.
 */

/**
 * Whether the company has (or had) the provider's feed: an unmarked account
 * on 1686 is its balance only where its feed created it. Stripe is the one
 * provider; its connections are the evidence.
 */
async function hasProviderFeed(supabase: SupabaseClient, companyId: string, provider: PaymentProvider): Promise<boolean> {
  if (provider !== 'stripe') return false
  const { data, error } = await supabase.from('stripe_connections').select('id').eq('company_id', companyId).limit(1)
  if (error) throw new Error(`stripe connections unreadable: ${error.message}`)
  return (data ?? []).length > 0
}

/** The provider's balance account of the company, read; null when it has none yet. Throws when the read fails. */
export async function readProviderBalanceAccount(
  supabase: SupabaseClient,
  companyId: string,
  provider: PaymentProvider,
): Promise<ProviderBalanceRow | null> {
  let result: { data: unknown; error: { code?: string; message: string } | null } = await supabase
    .from('cash_accounts')
    .select('id, ledger_account, bank_connection_id, payment_provider')
    .eq('company_id', companyId)
  // payment_provider arrives with migration 20261204141500, which may apply
  // after the code that reads it deploys: until then no account is marked.
  if (isMissingColumnError(result.error)) {
    result = await supabase
      .from('cash_accounts')
      .select('id, ledger_account, bank_connection_id')
      .eq('company_id', companyId)
  }
  if (result.error) throw new Error(`cash accounts unreadable: ${result.error.message}`)
  const account = providerBalanceAccount((result.data ?? []) as ProviderBalanceRow[], provider)
  if (!account || account.payment_provider === provider) return account
  return (await hasProviderFeed(supabase, companyId, provider)) ? account : null
}

/**
 * The provider's balance account and the ledger account the balance books
 * on: the account's, else 1686, where the feed creates the account. Throws
 * when the read fails: a caller that guessed 1686 would bind rows to a
 * second account.
 */
export async function readProviderBalance(
  supabase: SupabaseClient,
  companyId: string,
  provider: PaymentProvider,
): Promise<{ account: ProviderBalanceRow | null; ledger: string }> {
  const account = await readProviderBalanceAccount(supabase, companyId, provider)
  return { account, ledger: account?.ledger_account ?? PROVIDER_BALANCE_DEFAULT_LEDGER }
}

/** The ledger account the provider's balance books on (readProviderBalance). */
export async function providerBalanceLedger(
  supabase: SupabaseClient,
  companyId: string,
  provider: PaymentProvider,
): Promise<string> {
  return (await readProviderBalance(supabase, companyId, provider)).ledger
}
