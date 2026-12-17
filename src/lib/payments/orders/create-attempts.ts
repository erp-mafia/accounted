import type { SupabaseClient } from '@supabase/supabase-js'
import type { PaymentOrderRow } from './types'

/**
 * Which create of each order this is: one more than the payments the bank
 * confirmed cancelled for it (every confirmed cancel is a provider_cancelled
 * event naming the payment). The number goes into the create's idempotency
 * key, so a replay of the first key never answers a cancelled payment. A
 * read that fails throws: the claim then waits for the stale-claim sweep,
 * which releases a claim whose create never started.
 */
export async function createAttempts(writer: SupabaseClient, companyId: string, orders: PaymentOrderRow[]): Promise<Map<string, number>> {
  const { data, error } = await writer
    .from('payment_order_events')
    .select('payment_order_id')
    .eq('company_id', companyId)
    .eq('event_type', 'provider_cancelled')
    .in('payment_order_id', orders.map((o) => o.id))
  if (error) throw error
  const cancelled = new Map<string, number>()
  for (const row of (data ?? []) as Array<{ payment_order_id: string | null }>) {
    if (row.payment_order_id) cancelled.set(row.payment_order_id, (cancelled.get(row.payment_order_id) ?? 0) + 1)
  }
  return new Map(orders.map((o) => [o.id, (cancelled.get(o.id) ?? 0) + 1]))
}
