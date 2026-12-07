import type { SupabaseClient } from '@supabase/supabase-js'
import { isMissingColumnError } from '@/lib/pending-operations/agent-reason'
import {
  PROVIDER_BALANCE_DEFAULT_LEDGER,
  providerBalanceAccount,
  providerCurrencyBalanceAccounts,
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

/** Every cash account of the company as the rule reads it. Throws when the read fails. */
export async function readProviderBalanceRows(
  supabase: SupabaseClient,
  companyId: string,
): Promise<ProviderBalanceRow[]> {
  let result: { data: unknown; error: { code?: string; message: string } | null } = await supabase
    .from('cash_accounts')
    .select('id, ledger_account, bank_connection_id, payment_provider, currency')
    .eq('company_id', companyId)
  // payment_provider arrives with migration 20261204141500, which may apply
  // after the code that reads it deploys: until then no account is marked.
  if (isMissingColumnError(result.error)) {
    result = await supabase
      .from('cash_accounts')
      .select('id, ledger_account, bank_connection_id, currency')
      .eq('company_id', companyId)
  }
  if (result.error) throw new Error(`cash accounts unreadable: ${result.error.message}`)
  return (result.data ?? []) as ProviderBalanceRow[]
}

/**
 * The provider's balance account of the company in its own currency (SEK),
 * read; null when it has none yet. Throws when the read fails.
 */
export async function readProviderBalanceAccount(
  supabase: SupabaseClient,
  companyId: string,
  provider: PaymentProvider,
): Promise<ProviderBalanceRow | null> {
  return ownBalanceOf(supabase, companyId, provider, await readProviderBalanceRows(supabase, companyId))
}

/** The rule's answer for the provider's own currency, confirmed against its feed when unmarked. */
async function ownBalanceOf(
  supabase: SupabaseClient,
  companyId: string,
  provider: PaymentProvider,
  rows: readonly ProviderBalanceRow[],
): Promise<ProviderBalanceRow | null> {
  const account = providerBalanceAccount(rows, provider)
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

/**
 * Every ledger account the provider's balances book on: its own currency's
 * (providerBalanceLedger) first, then each other currency's. The backfill's
 * "the books already hold this day" reads them all. Throws when the read fails.
 */
export async function providerBalanceLedgers(
  supabase: SupabaseClient,
  companyId: string,
  provider: PaymentProvider,
): Promise<string[]> {
  const rows = await readProviderBalanceRows(supabase, companyId)
  const own = (await ownBalanceOf(supabase, companyId, provider, rows))?.ledger_account ?? PROVIDER_BALANCE_DEFAULT_LEDGER
  const others = providerCurrencyBalanceAccounts(rows, provider).map((row) => row.ledger_account)
  return [own, ...others.filter((ledger) => ledger !== own)]
}
