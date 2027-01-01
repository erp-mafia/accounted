import type { SupabaseClient } from '@supabase/supabase-js'
import { PAYMENT_LET_GO_EVENTS, type PaymentOrderRow } from './types'

/**
 * Which create of each order this is: one more than the payments made for it
 * that are over (PAYMENT_LET_GO_EVENTS: a cancel the bank confirmed, or a
 * payment left there unsigned). The number goes into the create's idempotency
 * key, so a replay of the first key never answers an earlier payment. A
 * read that fails throws: the claim then waits for the stale-claim sweep,
 * which releases a claim whose create never started.
 */
export async function createAttempts(writer: SupabaseClient, companyId: string, orders: PaymentOrderRow[]): Promise<Map<string, number>> {
  const { data, error } = await writer
    .from('payment_order_events')
    .select('payment_order_id')
    .eq('company_id', companyId)
    .in('event_type', [...PAYMENT_LET_GO_EVENTS])
    .in('payment_order_id', orders.map((o) => o.id))
  if (error) throw error
  const over = new Map<string, number>()
  for (const row of (data ?? []) as Array<{ payment_order_id: string | null }>) {
    if (row.payment_order_id) over.set(row.payment_order_id, (over.get(row.payment_order_id) ?? 0) + 1)
  }
  return new Map(orders.map((o) => [o.id, (over.get(o.id) ?? 0) + 1]))
}
