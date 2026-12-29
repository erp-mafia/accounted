import type { WebshopOrder } from '@/types'
import { isCancelledWithoutRefund } from './booking-status'

/**
 * Everything an order's verifikat lines are derived from and its booking
 * guards read, but for the marks the claim itself filters on. A booking reads
 * the row, and only later claims it, which freezes its financial fields
 * (enforce_webshop_order_financial_freeze). A store sync may change the row in
 * between, so every booking door compares the row it read with the row it
 * claimed, and lets go on a difference instead of posting figures the row no
 * longer holds: one order at a time (book-order.ts, the bulk sweep included)
 * and a day (book-day.ts).
 *
 * Lines made before the booking began name the row they were made from with
 * it (order_fingerprint): the Orders page's dialog and a staged booking. A
 * change to the list below therefore refuses the bookings staged before it.
 */
export type DerivationRow = Pick<
  WebshopOrder,
  | 'id'
  | 'order_number'
  | 'row_type'
  | 'parent_order_id'
  | 'legacy_transaction_id'
  | 'currency'
  | 'total'
  | 'total_tax'
  | 'total_sek'
  | 'exchange_rate'
  | 'vat_breakdown'
  | 'paid_date'
  | 'order_date'
  | 'payment_method'
  | 'is_paid'
  | 'customer_country'
  | 'customer_country_taxed'
  | 'ships_nothing'
  | 'status'
  | 'refunded_total'
>

export function derivationFingerprint(row: DerivationRow): string {
  const num = (v: unknown) => (v === null || v === undefined ? null : Number(v))
  return JSON.stringify([
    // The same-order guard looks the sale up in the other source by it
    // (./same-order.ts), and the verifikat's text names it.
    row.order_number,
    row.row_type,
    // The order a refund takes back, and the row of the transactions feed
    // that holds the same money: the guards read both, and a sync can link
    // either later.
    row.parent_order_id ?? null,
    row.legacy_transaction_id ?? null,
    row.currency,
    num(row.total),
    num(row.total_tax),
    num(row.total_sek),
    num(row.exchange_rate),
    (row.vat_breakdown ?? []).map((b) => [num(b.rate), num(b.net), num(b.tax)]),
    row.paid_date,
    row.order_date,
    row.payment_method,
    row.is_paid,
    row.customer_country,
    row.customer_country_taxed ?? false,
    row.ships_nothing ?? false,
    // The store's cancel is a guard input, not a line input: only whether
    // it refuses the order counts, so a status that moves on does not.
    isCancelledWithoutRefund(row),
  ])
}
