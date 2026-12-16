import { splitGrossVat } from '@/lib/bookkeeping/gross-split'
import { roundOre, sumOre } from '@/lib/money'
import type { WebshopOrderLineItem, WebshopVatBreakdownLine } from '@/types'
import type { NyehandelMoney, NyehandelOrder } from '../types'
import type { RecordedRefund } from './payment-state'

/**
 * Nyehandel sends every amount with up to four decimals and rounds none of
 * them to the öre: a line of 226,42 kr at 6 % is 213.6037 without VAT, and an
 * order the customer paid 503,42 kr for has total_incl_vat 503.4199. So the
 * parts are summed as sent, checked against the order's own figures as sent,
 * and only then rounded.
 *
 * Sums that agree therefore differ by the fourth decimal of each part at most.
 * Anything more is an order we do not understand, never rounding.
 */
function agrees(sum: number, stated: number, parts: number): boolean {
  return Math.abs(sum - stated) <= 0.005 + 0.0001 * parts
}

/** An amount as the API sends it; null when it is not a number. */
export function amountOf(money: NyehandelMoney | null | undefined): number | null {
  return typeof money?.amount === 'number' && Number.isFinite(money.amount) ? money.amount : null
}

/** An amount of the order's currency; null when it is not a number or is stated in another currency. */
function amountIn(money: NyehandelMoney | null | undefined, currency: string): number | null {
  // Nothing is nothing in any currency.
  if (amountOf(money) === 0) return 0
  const iso = typeof money?.currency_iso === 'string' ? money.currency_iso.trim().toUpperCase() : null
  return iso && iso !== currency ? null : amountOf(money)
}

function rateOf(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
}

/** One part of total_incl_vat at one rate, unrounded. */
interface OrderPart {
  name: string
  quantity: number
  rate: number
  net: number
  tax: number
}

const LINE_FALLBACK_NAMES: Record<string, string> = { discount: 'Rabatt', pet: 'Pant' }

/**
 * Everything inside total_incl_vat: the lines (an order discount is a line
 * with a negative total), the shipping fee per rate and the payment fee. A
 * line counts with its own total, never unit price times quantity, which is
 * not the same to the öre. Null when an amount or a rate cannot be read.
 */
function orderParts(order: NyehandelOrder): OrderPart[] | null {
  const currency = (order.currency_iso ?? '').trim().toUpperCase()
  const parts: OrderPart[] = []
  for (const item of order.items ?? []) {
    const net = amountIn(item.total, currency)
    const rate = rateOf(item.vat_rate)
    if (net === null || rate === null) return null
    const name = item.name || LINE_FALLBACK_NAMES[item.type] || item.sku || 'Artikel'
    parts.push({ name, quantity: typeof item.quantity === 'number' ? item.quantity : 1, rate, net, tax: (net * rate) / 100 })
  }
  for (const shipping of order.shipping_by_vat_rate ?? []) {
    const net = amountIn(shipping.price, currency)
    const tax = amountIn(shipping.vat, currency)
    const rate = rateOf(shipping.vat_rate)
    if (net === null || tax === null || rate === null) return null
    if (net !== 0 || tax !== 0) parts.push({ name: 'Frakt', quantity: 1, rate, net, tax })
  }
  const fee = order.payment_price ? amountIn(order.payment_price, currency) : 0
  if (fee === null) return null
  if (fee !== 0) {
    const rate = rateOf(order.payment_vat_rate)
    if (rate === null) return null
    parts.push({ name: 'Betalningsavgift', quantity: 1, rate, net: fee, tax: (fee * rate) / 100 })
  }
  return parts
}

/** A part as the line snapshot keeps it: net and VAT in whole öre that add up to the part's whole amount. */
function lineItemOf(part: OrderPart): WebshopOrderLineItem {
  const total = roundOre(part.net)
  const totalTax = roundOre(roundOre(part.net + part.tax) - total)
  return { name: part.name, quantity: part.quantity, total, total_tax: totalTax, vat_rate: part.rate }
}

/**
 * The bucket that takes what rounding leaves over: the largest one that
 * carries VAT, or the largest of all when none does; of two equal, the higher
 * rate. The same order always gets the same split.
 */
function carrierOf(buckets: WebshopVatBreakdownLine[]): WebshopVatBreakdownLine {
  const taxed = buckets.filter((bucket) => bucket.rate > 0)
  return (taxed.length > 0 ? taxed : buckets).reduce((best, bucket) => {
    const size = Math.abs(roundOre(bucket.net + bucket.tax)) - Math.abs(roundOre(best.net + best.tax))
    return size > 0 || (size === 0 && bucket.rate > best.rate) ? bucket : best
  })
}

export interface OrderVatSplit {
  breakdown: WebshopVatBreakdownLine[]
  lineItems: WebshopOrderLineItem[]
}

/**
 * The order's VAT per rate, and its parts as the line snapshot. The buckets
 * add up to the order to the öre: their VAT to the order's VAT, net and VAT to
 * what the customer paid. An öre that rounding each bucket leaves over goes to
 * one bucket (carrierOf).
 *
 * Null when the parts do not make up the order (agrees). The split is then
 * unknown and a person chooses the rates: it is never forced to fit.
 */
export function splitOrderVat(order: NyehandelOrder, stated: { total: number; vat: number }): OrderVatSplit | null {
  const parts = orderParts(order)
  if (parts === null || parts.length === 0) return null
  const sums = new Map<number, { net: number; tax: number }>()
  let net = 0
  let tax = 0
  for (const part of parts) {
    const sum = sums.get(part.rate) ?? { net: 0, tax: 0 }
    sums.set(part.rate, { net: sum.net + part.net, tax: sum.tax + part.tax })
    net += part.net
    tax += part.tax
  }
  if (!agrees(tax, stated.vat, parts.length) || !agrees(net + tax, stated.total, parts.length)) return null

  const breakdown = [...sums.entries()]
    .map(([rate, sum]) => ({ rate, net: roundOre(sum.net), tax: roundOre(sum.tax) }))
    .filter((bucket) => bucket.net !== 0 || bucket.tax !== 0)
    .sort((a, b) => b.rate - a.rate)
  if (breakdown.length === 0) return null
  // VAT stated on a part at 0 % is figures we do not understand.
  if (breakdown.some((bucket) => bucket.rate === 0 && bucket.tax !== 0)) return null
  const total = roundOre(stated.total)
  const vat = roundOre(stated.vat)
  const taxLeft = roundOre(vat - sumOre(breakdown.map((bucket) => bucket.tax)))
  const netLeft = roundOre(total - vat - sumOre(breakdown.map((bucket) => bucket.net)))
  const carrier = carrierOf(breakdown)
  // VAT never lands on a 0 % bucket.
  if (taxLeft !== 0 && carrier.rate === 0) return null
  carrier.tax = roundOre(carrier.tax + taxLeft)
  carrier.net = roundOre(carrier.net + netLeft)
  return { breakdown, lineItems: linesAddingUp(parts.map(lineItemOf), total, vat) }
}

/**
 * The lines with what rounding each one leaves over put on the largest, so an
 * invoice made from the order bills its total to the öre.
 */
function linesAddingUp(lines: WebshopOrderLineItem[], total: number, vat: number): WebshopOrderLineItem[] {
  if (lines.length === 0) return lines
  const taxLeft = roundOre(vat - sumOre(lines.map((line) => line.total_tax)))
  const netLeft = roundOre(total - vat - sumOre(lines.map((line) => line.total)))
  if (taxLeft === 0 && netLeft === 0) return lines
  const largest = lines.reduce((best, line) =>
    Math.abs(line.total + line.total_tax) > Math.abs(best.total + best.total_tax) ? line : best,
  )
  return lines.map((line) =>
    line === largest ? { ...line, total: roundOre(line.total + netLeft), total_tax: roundOre(line.total_tax + taxLeft) } : line,
  )
}

/** The refunded shipping fee over the rates it was charged at, by their share of it; null when none is known. */
function shippingShares(order: NyehandelOrder, refunded: number): Array<[number, number]> | null {
  const charged: Array<[number, number]> = []
  for (const entry of order.shipping_by_vat_rate ?? []) {
    const rate = rateOf(entry.vat_rate)
    const price = amountOf(entry.price)
    const tax = amountOf(entry.vat)
    // One unreadable part makes the split of the whole refund unknown.
    if (rate === null || price === null || tax === null) return null
    if (price + tax > 0) charged.push([rate, price + tax])
  }
  const whole = charged.reduce((sum, [, gross]) => sum + gross, 0)
  return charged.length === 0 ? null : charged.map(([rate, gross]) => [rate, (refunded * gross) / whole])
}

/** What the refund paid back, VAT included and unrounded, part by part with its rate; null when a rate is not known. */
function refundShares(order: NyehandelOrder, refund: RecordedRefund): Array<[number, number]> | null {
  const rateOfLine = new Map((order.items ?? []).map((item) => [item.id, rateOf(item.vat_rate)]))
  const shares: Array<[number, number]> = []
  for (const line of refund.refund_items ?? []) {
    const amount = amountOf(line.refunded_incl_vat)
    if (amount === null) return null
    if (amount === 0) continue
    const rate = rateOfLine.get(line.order_item_id) ?? null
    if (rate === null) return null
    shares.push([rate, amount])
  }
  const shipping = amountOf(refund.shipping_refund_incl_vat) ?? 0
  if (shipping !== 0) {
    const split = shippingShares(order, shipping)
    if (split === null) return null
    shares.push(...split)
  }
  const fee = amountOf(refund.payment_fee_refund_incl_vat) ?? 0
  if (fee !== 0) {
    const rate = rateOf(order.payment_vat_rate)
    if (rate === null) return null
    shares.push([rate, fee])
  }
  return shares
}

function bucketOf(rate: number, gross: number): WebshopVatBreakdownLine {
  const { net, vat } = splitGrossVat(gross, rate / 100)
  return { rate, net, tax: vat }
}

/**
 * A refund's VAT per rate, as magnitudes (the row's type carries the
 * direction). What each order line, the shipping and the payment fee got back
 * includes VAT and is already after the return cost, so nothing more is
 * deducted; each part goes back at the rate it was sold at. The buckets add up
 * to the refund to the öre; what rounding leaves over goes to the largest.
 *
 * Where that cannot be read (a line the store has since replaced, an older
 * refund without its lines), an order sold at one rate is refunded at that
 * rate. With several rates the split is unknown: null, for a person to choose.
 */
export function splitRefundVat(
  order: NyehandelOrder,
  refund: RecordedRefund,
  stated: number,
  orderBreakdown: readonly WebshopVatBreakdownLine[],
): WebshopVatBreakdownLine[] | null {
  const total = roundOre(stated)
  const shares = refundShares(order, refund)
  if (shares !== null && agrees(shares.reduce((sum, [, gross]) => sum + gross, 0), stated, shares.length)) {
    const byRate = new Map<number, number>()
    for (const [rate, gross] of shares) byRate.set(rate, (byRate.get(rate) ?? 0) + gross)
    const buckets = [...byRate.entries()]
      .map(([rate, gross]) => ({ rate, gross: roundOre(gross) }))
      .sort((a, b) => b.gross - a.gross || b.rate - a.rate)
    if (buckets.length > 0) {
      buckets[0].gross = roundOre(buckets[0].gross + (total - sumOre(buckets.map((bucket) => bucket.gross))))
      return buckets
        .filter((bucket) => bucket.gross !== 0)
        .sort((a, b) => b.rate - a.rate)
        .map((bucket) => bucketOf(bucket.rate, bucket.gross))
    }
  }
  return orderBreakdown.length === 1 ? [bucketOf(orderBreakdown[0].rate, total)] : null
}
