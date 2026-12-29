import type { WebshopOrder } from '@/types'

/**
 * Which day puts a booked order in a quarter of the OSS return.
 *
 * From 1 January 2027 a sale belongs to the quarter in which the goods are
 * delivered or the service is supplied, or, for what is paid before that, in
 * which the payment is received (ML 22 kap. 32 a, 32 b and 32 d §§, SFS
 * 2026:1918, for Swedish VAT; art. 63 and 65 of Directive 2006/112/EC for the
 * VAT of the other member states, whose art. 66.2 b, added by Directive (EU)
 * 2025/516, lets none of them use other times for OSS sales). When the books
 * record the sale does not matter. A sale whose chargeable event came before
 * that day keeps the older rules (SFS 2026:1918, transitional provision 2).
 *
 * No store sends the day of delivery. The payment is the last day it can be,
 * so a verifikat dated after the payment never moves the sale later. A
 * delivery before the payment can still make it an earlier quarter: the
 * underlag lists the orders where that can be so (undecided_orders).
 *
 * For a platform that counts as the seller (ML 5 kap. 6 §) the day is when
 * the payment is accepted (22 kap. 32 c §), also the payment's.
 */
export const OSS_PAYMENT_DAY_FROM = '2027-01-01'

/** Whether a quarter is declared by the rule above. `quarterStart` is its first day. */
export function ossCountsByPaymentDay(quarterStart: string): boolean {
  return quarterStart >= OSS_PAYMENT_DAY_FROM
}

/** The verifikat's day, or the payment's when that came first and the rule had begun. */
export function ossSaleDay(order: Pick<WebshopOrder, 'paid_date'>, entryDate: string): string {
  const paid = order.paid_date
  return paid && paid >= OSS_PAYMENT_DAY_FROM && paid < entryDate ? paid : entryDate
}
