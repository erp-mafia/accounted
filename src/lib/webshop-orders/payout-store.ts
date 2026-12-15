import type { SupabaseClient } from '@supabase/supabase-js'
import type { WebshopPayout, WebshopPayoutPlatform } from '@/types'

/**
 * What a provider's payout source hands the store (webshop_payouts): Kustom's
 * settlement report (kustom-settlement.ts), Shopify Payments' payouts (the
 * Shopify extension's payout sync), a payment feed's payouts
 * (payment-feeds/sync.ts). The parts are signed toward the payout and add up
 * to `amount` (payouts.ts).
 */
export type WebshopPayoutRecord = Pick<
  WebshopPayout,
  'platform' | 'store_scope' | 'external_id' | 'reference' | 'payout_date' | 'currency' | 'amount' | 'lines'
>

/**
 * ⚠️ STORED-KEY FORMAT. Persisted to webshop_payouts.external_id, the key a
 * payout is stored once by: `{platform}_{store scope}_payout_{key}`, where the
 * key is the provider's own payout reference. Kustom's settlement report and
 * a payment feed both build it here, so the same payout read from an uploaded
 * report and from the feed is one row. Changing it orphans every payout
 * stored before and stores each of them a second time.
 */
export function webshopPayoutExternalId(platform: WebshopPayoutPlatform, storeScope: string, key: string): string {
  return `${platform}_${storeScope}_payout_${key}`
}

/**
 * Store payouts once each: a payout already stored is found by its provider
 * key. One no bank row has claimed takes the source's figures again (a
 * corrected report, a payout that settled after it was first read); a claimed
 * or booked one keeps what it was booked by. Service role: payout rows have no
 * member write policy. Throws on a failed write, naming it.
 */
export async function storeWebshopPayouts(
  service: SupabaseClient,
  companyId: string,
  userId: string | null,
  records: readonly WebshopPayoutRecord[],
): Promise<void> {
  for (const record of records) {
    const { error: insertError } = await service
      .from('webshop_payouts')
      .upsert({ ...record, company_id: companyId, user_id: userId }, { onConflict: 'company_id,external_id', ignoreDuplicates: true })
    if (insertError) throw new Error(`payout ${record.external_id} not stored: ${insertError.message}`)
    const { error: refreshError } = await service
      .from('webshop_payouts')
      .update({
        reference: record.reference,
        payout_date: record.payout_date,
        currency: record.currency,
        amount: record.amount,
        lines: record.lines,
      })
      .eq('company_id', companyId)
      .eq('external_id', record.external_id)
      .is('transaction_id', null)
      .is('journal_entry_id', null)
    if (refreshError) throw new Error(`payout ${record.external_id} not refreshed: ${refreshError.message}`)
  }
}

/**
 * Take back stored payouts the source no longer gives as money to the bank
 * (failed, cancelled, a corrected report): left in place, one could be
 * proposed on a bank row of the same amount. Only a payout no bank row has
 * claimed and no verifikat books; a key that was never stored is no error.
 * Service role, as above. Throws on a failed delete.
 */
export async function withdrawWebshopPayouts(service: SupabaseClient, companyId: string, externalIds: readonly string[]): Promise<void> {
  if (externalIds.length === 0) return
  const { error } = await service
    .from('webshop_payouts')
    .delete()
    .eq('company_id', companyId)
    .in('external_id', externalIds)
    .is('transaction_id', null)
    .is('journal_entry_id', null)
  if (error) throw new Error(`payouts not withdrawn: ${error.message}`)
}
