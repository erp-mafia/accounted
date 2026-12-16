import type { NyehandelOrder, NyehandelReturn } from '../types'

/** A return whose refund is recorded. */
export type RecordedRefund = NyehandelReturn & { refund_id: number }

/**
 * The order's returns that have a recorded refund: the ones that moved money.
 * The one place a refund is read from; a real refund left no transaction.
 */
export function recordedRefunds(order: Pick<NyehandelOrder, 'returns'>): RecordedRefund[] {
  return (order.returns ?? []).filter((entry): entry is RecordedRefund => typeof entry.refund_id === 'number')
}

/** Orders the store itself has not taken payment for yet. */
const NOT_PAID_STATUSES: ReadonlySet<string> = new Set(['open', 'awaiting-payment'])

/** The one status seen on a payment that went through (compared in lower case). */
const COMPLETED = 'completed'

export interface OrderPayment {
  /** The order's own state says that no money was taken, whatever is linked to it. */
  noMoneyTaken: boolean
  /** Whether a payment is linked to it. */
  paid: boolean
  /** When the first linked payment was recorded, as sent; null when unknown. */
  paidAt: string | null
}

/**
 * Whether an order is paid, and when: the ONE place that decides it.
 *
 * Nyehandel documents neither the transactions' statuses nor a paid date. What
 * a real store answered for a paid order is a transaction with type 'payment'
 * and status 'COMPLETED', so that, with a positive amount, is a payment, and
 * the day it was created is the day the order was paid, once the payments
 * (and gift cards) cover the order's total. Every other status is
 * "not paid". So is an approved order without a transaction: approving it
 * (approved_at, status approved or deliverable) takes no money.
 *
 * STILL ASSUMED, seen only on an offline payment so far:
 * - that a payment through a provider ends in COMPLETED too, and not before the
 *   provider has the money (an authorization may be another status, or not);
 * - an order that is open or awaiting payment is not paid, whatever is linked;
 * - a canceled order is not paid, unless a refund is recorded on it: money was
 *   then taken, and the order and its refund are booked together
 *   (lib/webshop-orders/booking-status.ts).
 * A wrong "not paid" shows as Ej betald and books nothing; a wrong "paid"
 * would let a sale be booked that never happened, so every doubt is "not".
 */
export function orderPayment(
  order: Pick<NyehandelOrder, 'status' | 'payment_transactions' | 'returns' | 'total_incl_vat' | 'giftcard_payments_incl_vat'>,
): OrderPayment {
  const noMoneyTaken =
    NOT_PAID_STATUSES.has(order.status) || (order.status === 'canceled' && recordedRefunds(order).length === 0)
  const payments = (order.payment_transactions ?? []).filter(
    ({ type, status, amount }) =>
      type?.toLowerCase() === 'payment' && status?.toLowerCase() === COMPLETED && amount?.amount > 0,
  )
  // Paid in full only: a payment of part of the order (a deposit) leaves it
  // unpaid. Gift cards are part of what the customer paid.
  const covered = payments.reduce((sum, entry) => sum + entry.amount.amount, 0) + (order.giftcard_payments_incl_vat?.amount ?? 0)
  const total = order.total_incl_vat?.amount
  const paidInFull = typeof total === 'number' && covered + 0.01 >= total
  const times = payments.map((entry) => entry.created_at).filter((at): at is string => typeof at === 'string')
  return {
    noMoneyTaken,
    paid: !noMoneyTaken && payments.length > 0 && paidInFull,
    paidAt: times.sort((a, b) => Date.parse(a) - Date.parse(b))[0] ?? null,
  }
}

/** Whether `at` is a time from `sinceMs` on. */
function isSince(at: string | null, sinceMs: number): boolean {
  return at !== null && Date.parse(at) >= sinceMs
}

/**
 * Whether money moved on the order without its updated_at saying so, from
 * `sinceMs` (the connection moment) on:
 * - a recorded refund, which never changes updated_at (seen on a real store);
 * - a payment that came in after the order last changed. Not seen, but a
 *   payment is a row beside the order just as a refund is, and an order whose
 *   payment nobody reads would say Ej betald for good.
 * Money that moved before the store was connected is already in the books from
 * the bank and stays out, like the orders from before it.
 */
export function hasLateEvent(
  order: Pick<NyehandelOrder, 'status' | 'payment_transactions' | 'returns' | 'updated_at' | 'total_incl_vat' | 'giftcard_payments_incl_vat'>,
  sinceMs: number,
): boolean {
  if (recordedRefunds(order).some((refund) => isSince(refund.refunded_at ?? refund.created_at, sinceMs))) return true
  const { paid, paidAt } = orderPayment(order)
  return paid && isSince(paidAt, sinceMs) && Date.parse(paidAt ?? '') > Date.parse(order.updated_at ?? '')
}
