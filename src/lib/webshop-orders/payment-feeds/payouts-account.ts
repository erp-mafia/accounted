import type { SupabaseClient } from '@supabase/supabase-js'
import { isCashLedger } from '@/lib/bookkeeping/bank-leg'
import { isBalanceSheetAccount } from '@/lib/bookkeeping/result-account-ranges'
import { accountNumberSchema } from '@/lib/invariants/zod'

/**
 * The account a payment feed's payouts clear: where the company's sales
 * through the provider wait, as a claim on it, until the money reaches the
 * bank. A person names it per connection (settings.payouts_account) when the
 * sales are not booked on the default one; null leaves the default. A store
 * that maps its payment methods itself goes first (payout-proposals.ts).
 */

/**
 * Whether payouts can clear the account: a balance sheet account that is
 * not a cash ledger. The sales and their VAT are booked already, so a
 * payout is never income, and the bank account is the payout's other side.
 */
export function isPayoutsAccount(account: string): boolean {
  return accountNumberSchema.safeParse(account).success && isBalanceSheetAccount(account) && !isCashLedger(account)
}

/** The stored choice, or null when there is none that payouts can clear. */
export function storedPayoutsAccount(settings: unknown): string | null {
  const value = typeof settings === 'object' && settings !== null ? (settings as Record<string, unknown>).payouts_account : null
  return typeof value === 'string' && isPayoutsAccount(value) ? value : null
}

interface PayoutOwner {
  platform: string
  store_scope: string
}

const keyOf = (payout: PayoutOwner): string => `${payout.platform}:${payout.store_scope}`

/**
 * The account chosen for each payout's connection (its provider and
 * merchant), keyed by the returned function. A merchant connected again has
 * several rows; the newest one's choice counts, an ended one's included: its
 * payouts are still to book.
 */
export async function loadPayoutsAccounts(
  supabase: SupabaseClient,
  companyId: string,
  payouts: readonly PayoutOwner[],
): Promise<(payout: PayoutOwner) => string | null> {
  const merchants = [...new Set(payouts.map((p) => p.store_scope))]
  if (merchants.length === 0) return () => null
  const { data, error } = await supabase
    .from('payment_feed_connections')
    .select('provider, merchant_ref, settings, created_at')
    .eq('company_id', companyId)
    .in('merchant_ref', merchants)
    .order('created_at', { ascending: true })
  if (error) throw new Error(`payment feed connections read failed: ${error.message}`)
  const rows = (data ?? []) as Array<{ provider: string; merchant_ref: string; settings: unknown }>
  const chosen = new Map(rows.map((row) => [keyOf({ platform: row.provider, store_scope: row.merchant_ref }), storedPayoutsAccount(row.settings)]))
  return (payout) => chosen.get(keyOf(payout)) ?? null
}
