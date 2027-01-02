import { needsResolution, signAgainOrders } from './payment-order-status'
import { paymentOrderProviderAvailable, type PaymentOrder, type PaymentsAvailability } from './payments-client'

export const PAYMENT_ORDER_ENTRY_PARAM = 'payment_order'
export function paymentOrderEntryHref(id: string): string {
  return `/payments?${new URLSearchParams({ [PAYMENT_ORDER_ENTRY_PARAM]: id })}`
}

type Entry =
  | { kind: 'approve' | 'sign'; orders: PaymentOrder[] }
  | { kind: 'follow' | 'restart' | 'second'; orders: PaymentOrder[]; batchId: string }
  | { kind: 'resolve'; order: PaymentOrder }

/** Resolve an invoice link against the company's current orders, never a new payment instruction. */
export function paymentOrderEntry(
  id: string, orders: PaymentOrder[], availability: PaymentsAvailability | null, northmill: boolean,
): Entry | null {
  const order = orders.find(item => item.id === id)
  if (!order) return null
  if (order.status === 'draft' && (order.provider === 'northmill' || paymentOrderProviderAvailable(order, availability, northmill))) return { kind: 'approve', orders: [order] }
  // Following an existing authorization is a read, even when new payments are unavailable.
  if (order.status === 'awaiting_signature' && order.batch_id) {
    return { kind: 'follow', orders: orders.filter(item => item.batch_id === order.batch_id), batchId: order.batch_id }
  }
  if (!paymentOrderProviderAvailable(order, availability, northmill)) return null
  if (needsResolution(order)) return { kind: 'resolve', order }
  if (order.status === 'approved') return { kind: 'sign', orders: [order] }
  if (order.sign_second && order.batch_id) {
    return { kind: 'second', orders: orders.filter(item => item.batch_id === order.batch_id && item.status === 'awaiting_second_signer'), batchId: order.batch_id }
  }
  if (order.sign_again && order.batch_id) return { kind: 'restart', orders: signAgainOrders(order, orders), batchId: order.batch_id }
  return null
}
