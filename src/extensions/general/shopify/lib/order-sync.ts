import type { SupabaseClient } from '@supabase/supabase-js'
import { WEBSHOP_ORDER_CANCELLED_STATUS } from '@/lib/webshop-orders/booking-status'
import { taxedCountryOf } from '@/lib/webshop-orders/country-routing'
import { upsertWebshopOrders } from '@/lib/webshop-orders/ingest'
import type { WebshopOrderUpsert } from '@/lib/webshop-orders/types'
import { createLogger, type Logger } from '@/lib/logger'
import { roundOre as round } from '@/lib/money'
import { resolveWindowStartMs } from '@/lib/feed-sync/cursor-window'
import { todayIsoStockholm } from '@/lib/dates/iso'
import type { WebshopOrderLineItem, WebshopVatBreakdownLine } from '@/types'
import {
  createShopifySession,
  isRevokedCredentialsError,
  listOrderTransactions,
  listOrdersPage,
  listRefundParts,
} from './api-client'
import { credentialsOf } from './credentials'
import { syncShopifyPayouts, type ShopifyPayoutSyncSummary } from './payout-sync'
import type {
  ShopifyConnection,
  ShopifyOrder,
  ShopifyOrderTransaction,
  ShopifyRefund,
  ShopifyRefundPart,
  ShopifyTaxLine,
} from '../types'

const defaultLog = createLogger('shopify/order-sync')

/**
 * Shopify order sync: the store's paid orders and refunds as rich rows in
 * public.webshop_orders (the Orders page), replacing the earlier
 * transactions-inbox feed (which shipped but was never enabled for real
 * stores: prod holds zero Shopify feed rows, so no legacy cross-marking is
 * ever expected here).
 *
 * Row model: only PAID orders import (PAID / PARTIALLY_REFUNDED / REFUNDED;
 * a deliberate difference from the WooCommerce sync, which also imports
 * unpaid orders for the invoice flow). AUTHORIZED/PENDING orders re-surface
 * via updatedAt once payment captures. Each refund of a paid order is a
 * separate negative row parented to its order. Rows carry the booking
 * underlag the Admin API exposes: per-rate VAT, a line-item snapshot, the
 * gateway that took the money (orderTender; an order paid through several,
 * or whose gateway cannot be told, is held for booking by hand), and the
 * order's country (orderCountryOf). Customer fields
 * stay null (deliberate v1 decision): booking works, and "Skapa faktura"
 * starts without a prefilled customer. Nothing here books anything
 * (feed-only doctrine, same as the WooCommerce and Stripe feeds).
 *
 * The write path is upsertWebshopOrders() (lib/webshop-orders/ingest), which
 * owns FX enrichment, the frozen-row rules for booked orders and the
 * cross-mark against the retired transactions feed. Overlap re-polls are
 * real upserts now (growing refund totals, status flips), not dedup no-ops.
 *
 * Rows behind company_settings.bookkeeping_locked_through import too (the
 * page is an order overview, not just a booking queue; unlike the retired
 * inbox feed, an unbookable webshop_orders row is not permanent noise). The
 * booking route and the period-lock triggers refuse to BOOK them.
 *
 * Pagination: one fixed updated_at window per run, walked with Relay cursors
 * (sortKey UPDATED_AT ascending). Cursors are stable across same-second ties,
 * so there is no offset fallback (unlike the WooCommerce sync). The persisted
 * cursor is shopify_connections.last_order_synced_at: per page the max
 * updatedAt processed, and after a fully-listed window the run's start time
 * (a scanned-through watermark, so quiet and empty-first-run stores still
 * rotate to the back of the cron's oldest-first selection). Re-polled with a
 * 24h overlap; upsert-on-(company_id, external_id) makes overlaps idempotent.
 * It never advances past failed work: a page with upsert errors caps the
 * persisted cursor just below the page's first updatedAt, so the next run
 * re-lists exactly the orders whose rows are incomplete. The connect route
 * seeds the cursor with the connection moment, so the first run starts there;
 * older history is an explicit choice (POST /backfill moves the cursor back).
 */

/** transactions.import_source the retired feed used; kept for reference. */
export const SHOPIFY_IMPORT_SOURCE = 'shopify'
/** Cursor re-poll overlap; upsert-on-external_id makes overlaps idempotent. */
const CURSOR_OVERLAP_MS = 24 * 60 * 60 * 1000
/**
 * Safety cap on orders per run (matches the Stripe/WooCommerce feeds). The
 * real bound is the caller's deadline; hitting this cap is logged loudly
 * because a silent cap reads as "covered everything" when it did not. The
 * cursor resumes where a truncated run stopped.
 */
const MAX_ORDERS_PER_RUN = 10_000

/**
 * ⚠️ STORED-KEY FORMATS. These are persisted to webshop_orders.external_id
 * (and historically to transactions.external_id by the retired feed; the
 * cross-mark join depends on the schemes staying byte-identical). Changing a
 * template silently orphans every prior row and re-imports the whole feed on
 * the next sync. Locked by the frozen-format test in order-sync.test.ts; any
 * change MUST ship a coordinated backfill.
 *
 * The scope is the store's normalized myshopify.com domain, NOT the
 * connection id, so a disconnect/reconnect of the same store keeps every
 * previously imported row deduped. The ids are Shopify's numeric
 * legacyResourceIds, matching the shopify_order_{id} convention the MCP
 * agent path already uses (different prefix, so the two paths never collide
 * on the same rows by accident).
 */
export function shopifyShopScope(shopDomain: string): string {
  return shopDomain
}

export function shopifyOrderExternalId(shopScope: string, orderId: string): string {
  return `shopify_${shopScope}_order_${orderId}`
}

export function shopifyRefundExternalId(shopScope: string, refundId: string): string {
  return `shopify_${shopScope}_refund_${refundId}`
}

export interface ShopifySyncSummary {
  /** Orders listed from the store (all statuses in the window). */
  fetched: number
  /** Refund objects seen on qualifying orders in the window. */
  refundsFetched: number
  /** New webshop_orders rows inserted. */
  inserted: number
  /** Existing rows refreshed (status, refunds, FX). */
  updated: number
  /** Re-polled rows with nothing new. */
  unchanged: number
  /** Booked rows whose financials drifted remotely (flagged, not touched). */
  frozenFlagged: number
  /** Rows linked to a row the retired transactions feed already imported. */
  crossMarked: number
  errors: number
  /** Set when the caller's time budget ran out before all pages processed. */
  deadlineReached?: boolean
  /** Set when the store reported the credentials revoked (401/403). */
  revoked?: boolean
  /**
   * Set when the store withheld addresses from the app (protected customer
   * data not granted; shipping and billing share the grant), so this run's
   * rows carry no country. Orders and amounts still synced; the settings
   * panel tells the merchant which permission to grant. The name predates
   * the billing fallback and stays: the panel reads it over the wire.
   */
  shippingCountryWithheld?: boolean
  /**
   * Shopify Payments payouts read this run (payout-sync.ts): stored, left
   * out, and whether the app lacks the payout scopes. Absent when the run
   * never reached them (deadline, revoked).
   */
  payouts?: ShopifyPayoutSyncSummary
}

/**
 * Money fields arrive as decimal strings in major units for every currency
 * (GraphQL MoneyV2; zero-decimal currencies like JPY included, so never
 * divide by 100). Unparseable input returns null so callers can tell a
 * corrupt total (counted + logged) from a legitimate zero (silently skipped).
 */
function parseAmount(value: string): number | null {
  const parsed = Number.parseFloat(value)
  return Number.isFinite(parsed) ? round(parsed) : null
}

/** Whether a qualifying order's total cannot be read as money. */
export function orderAmountUnparseable(order: Pick<ShopifyOrder, 'totalPriceSet'>): boolean {
  return parseAmount(order.totalPriceSet.shopMoney.amount) === null
}

/**
 * The Swedish calendar day of a Shopify timestamp ("2026-10-31T23:30:00Z").
 * The order date becomes the verifikat date, its VAT period and its FX date:
 * a sale at 00:30 on 1 November in Stockholm belongs to November, not to the
 * UTC day before it (#58). An unparseable value keeps its own date part.
 */
function isoDateOf(timestamp: string): string {
  const ms = Date.parse(timestamp)
  return Number.isFinite(ms) ? todayIsoStockholm(new Date(ms)) : timestamp.split('T')[0]
}

/**
 * Financial statuses that mean the order has been paid (possibly later
 * refunded). AUTHORIZED/PENDING/PARTIALLY_PAID orders carry no settled
 * revenue yet and EXPIRED/VOIDED never will; they re-surface via updatedAt
 * once payment captures. REFUNDED stays IN: a fully refunded order was still
 * paid, and its refunds land as separate negative rows so the pair nets to
 * zero instead of the gross silently disappearing.
 */
const PAID_STATUSES = new Set(['PAID', 'PARTIALLY_REFUNDED', 'REFUNDED'])

/**
 * Whether an order belongs in the feed: it must have been paid and not be a
 * test-gateway order (dev stores, Bogus Gateway: never real revenue).
 */
export function orderQualifies(
  order: Pick<ShopifyOrder, 'test' | 'displayFinancialStatus'>,
): boolean {
  return !order.test && PAID_STATUSES.has(order.displayFinancialStatus ?? '')
}

/**
 * Tolerance (in the order's currency) for reconstruction drift. Derived nets
 * (tax / rate) can be a few öre off per rate, because Shopify rounds the tax
 * per line. Inside the tolerance the drift is never a fabricated 0%-sale:
 * with one rate it is that rate's net, with several it is left for the
 * booking's 3740 residual line. A larger gap means the data is telling us
 * something real.
 */
const VAT_REMAINDER_TOLERANCE = 0.5

/**
 * Per-rate VAT buckets reconstructed from the ORDER-LEVEL taxLines. Shopify
 * reports the tax charged per rate but no per-rate net, so the net is derived
 * arithmetically: net = tax / rate. The derivation is exact to within öre
 * rounding (Shopify computes each tax from its taxable net) and, unlike
 * summing line items, immune to cart-level discount allocations, line-item
 * pagination truncation and the taxesIncluded mode. An order with one rate
 * whose remainder is inside the tolerance takes its net as the total less
 * the tax charged, exactly, so the sale is not split between its sales
 * account and 3740 (a refund prorates that net). Whatever the buckets do
 * not cover (zero-rated goods, tips) becomes a 0%-bucket via the remainder
 * against the charged total. Returns [] when the tax data is unusable (a
 * charged tax without a reported rate, or buckets exceeding the total): the
 * booking dialog then falls back to ratio inference, same as the WooCommerce
 * hardened-store case.
 */
export function buildVatBreakdown(
  order: Pick<ShopifyOrder, 'totalPriceSet' | 'taxLines'>,
): WebshopVatBreakdownLine[] {
  const total = parseAmount(order.totalPriceSet.shopMoney.amount)
  if (total === null || total === 0) return []

  const buckets = new Map<number, { net: number; tax: number }>()
  for (const taxLine of order.taxLines ?? []) {
    const tax = parseAmount(taxLine.priceSet.shopMoney.amount)
    if (tax === null || tax === 0) continue
    // A charged tax whose rate Shopify does not report cannot be bucketed;
    // a partial breakdown would book too little moms, so refuse the whole
    // breakdown instead.
    if (typeof taxLine.ratePercentage !== 'number' || taxLine.ratePercentage <= 0) {
      return []
    }
    const rate = taxLine.ratePercentage
    const bucket = buckets.get(rate) ?? { net: 0, tax: 0 }
    bucket.net = round(bucket.net + tax / (rate / 100))
    bucket.tax = round(bucket.tax + tax)
    buckets.set(rate, bucket)
  }

  const breakdown = Array.from(buckets.entries())
    .map(([rate, { net, tax }]) => ({ rate, net, tax }))
    .sort((a, b) => b.rate - a.rate)
  const covered = round(breakdown.reduce((sum, b) => sum + b.net + b.tax, 0))
  const remainder = round(total - covered)
  if (remainder < -VAT_REMAINDER_TOLERANCE) return []
  if (remainder > VAT_REMAINDER_TOLERANCE) {
    breakdown.push({ rate: 0, net: remainder, tax: 0 })
  } else if (breakdown.length === 1) {
    breakdown[0].net = round(total - breakdown[0].tax)
  }
  return breakdown
}

/** What a refund paid back and what its order was charged, as magnitudes. */
function refundShareOf(
  order: Pick<ShopifyOrder, 'totalPriceSet'>,
  refund: Pick<ShopifyRefund, 'totalRefundedSet'>,
): { orderTotal: number; refundAmount: number } {
  return {
    orderTotal: Math.abs(parseAmount(order.totalPriceSet.shopMoney.amount) ?? 0),
    refundAmount: Math.abs(parseAmount(refund.totalRefundedSet.shopMoney.amount) ?? 0),
  }
}

/**
 * Whether only the refund's own lines tell its VAT split: a partial refund of
 * an order with several rates. With one rate, or the whole order paid back,
 * the order's own breakdown is the split.
 */
export function needsRefundParts(
  order: Pick<ShopifyOrder, 'totalPriceSet' | 'taxLines'>,
  refund: Pick<ShopifyRefund, 'totalRefundedSet'>,
): boolean {
  const { orderTotal, refundAmount } = refundShareOf(order, refund)
  return refundAmount !== 0 && refundAmount !== orderTotal && buildVatBreakdown(order).length > 1
}

/** How far a refund line's VAT may be from its rate and still be rounding (SEK). */
const REFUND_LINE_VAT_TOLERANCE = 0.02

/**
 * The refund's lines as per-rate VAT buckets, or null when they do not tell
 * the split:
 * - an amount that cannot be read, or a line whose order line has not one rate;
 * - VAT that is not the line's rate of its amount. Shopify does not document
 *   whether a refund line's subtotal includes its VAT; the rate tells which
 *   reading gives the VAT paid back. On a line of a few kronor both do: the
 *   order's own price mode is tried first, then the other one, and the lines
 *   have to make up what was paid back;
 * - lines that do not make up what was paid back: a return fee kept, duties,
 *   an amount set by hand, or no lines at all.
 */
function refundPartsBreakdown(
  parts: ShopifyRefundPart[],
  refundAmount: number,
  taxesIncluded: boolean,
): WebshopVatBreakdownLine[] | null {
  return (
    readRefundParts(parts, refundAmount, taxesIncluded) ??
    readRefundParts(parts, refundAmount, !taxesIncluded)
  )
}

/** One reading of the lines (refundPartsBreakdown); `vatInside` settles a line that fits both ways. */
function readRefundParts(
  parts: ShopifyRefundPart[],
  refundAmount: number,
  vatInside: boolean,
): WebshopVatBreakdownLine[] | null {
  const buckets = new Map<number, { net: number; tax: number }>()
  let covered = 0
  let lines = 0
  for (const part of parts) {
    const subtotal = parseAmount(part.subtotalSet.shopMoney.amount)
    const tax = parseAmount(part.taxSet.shopMoney.amount)
    if (subtotal === null || tax === null) return null
    if (subtotal === 0 && tax === 0) continue
    const rate = partRate(part.taxLines)
    if (rate === null) return null
    const lessVat = round(subtotal - tax)
    const net = (vatInside ? [lessVat, subtotal] : [subtotal, lessVat]).find(
      (candidate) => Math.abs((candidate * rate) / 100 - tax) <= REFUND_LINE_VAT_TOLERANCE,
    )
    if (net === undefined) return null
    const bucket = buckets.get(rate) ?? { net: 0, tax: 0 }
    bucket.net = round(bucket.net + net)
    bucket.tax = round(bucket.tax + tax)
    buckets.set(rate, bucket)
    covered = round(covered + net + tax)
    lines += 1
  }
  // Each line may be an öre off; what is left lands on the booking's 3740.
  if (Math.abs(covered - refundAmount) > 0.005 + 0.01 * lines) return null
  return Array.from(buckets.entries())
    .map(([rate, { net, tax }]) => ({ rate, net, tax }))
    .sort((a, b) => b.rate - a.rate)
}

/**
 * VAT buckets for one refund: the VAT of what the refund takes back. A
 * reduction of output VAT is the part of the VAT that belongs to the change
 * (ML 2023:200 7 kap. 43 §).
 *
 * An order with one rate, or the whole order paid back: the PARENT order's
 * breakdown by the refund/order ratio, which is exact. A partial refund of an
 * order with several rates (needsRefundParts): the refund's own lines, never a
 * share of every rate on the order. Where the lines do not tell the split the
 * breakdown is empty and a person chooses the rates. Magnitudes are returned
 * positive; row_type 'refund' carries the direction.
 *
 * When the breakdown is empty, the parent's TOTAL tax is still prorated into
 * totalTax: the refund row then carries the moms reversal into the booking
 * dialog, which leaves its rate to the person (a refund row has no lines to
 * split it by), instead of silently prefilling a 0%-refund whose reversal
 * never reaches 2611 (review finding, PR #1676).
 */
export function buildRefundVatBreakdown(
  order: Pick<ShopifyOrder, 'totalPriceSet' | 'taxLines' | 'taxesIncluded'>,
  refund: ShopifyRefund,
): { breakdown: WebshopVatBreakdownLine[]; totalTax: number } {
  const { orderTotal, refundAmount } = refundShareOf(order, refund)
  if (orderTotal === 0 || refundAmount === 0) {
    return { breakdown: [], totalTax: 0 }
  }
  const ratio = refundAmount / orderTotal
  const breakdown = needsRefundParts(order, refund)
    ? refundPartsBreakdown(refund.parts ?? [], refundAmount, order.taxesIncluded)
    : // Per-bucket rounding drift lands on the booking's 3740 residual line.
      buildVatBreakdown(order)
        .map(({ rate, net, tax }) => ({
          rate,
          net: round(net * ratio),
          tax: round(tax * ratio),
        }))
        .filter(({ net, tax }) => net !== 0 || tax !== 0)
  if (!breakdown || breakdown.length === 0) {
    const parentTax = partTax(order.taxLines ?? [])
    return { breakdown: [], totalTax: parentTax > 0 ? round(parentTax * ratio) : 0 }
  }
  return { breakdown, totalTax: round(breakdown.reduce((sum, b) => sum + b.tax, 0)) }
}

/** Sum of one part's tax lines. */
function partTax(taxLines: ShopifyTaxLine[]): number {
  return round(
    taxLines.reduce((sum, t) => sum + (parseAmount(t.priceSet.shopMoney.amount) ?? 0), 0),
  )
}

/** The part's single VAT rate, 0 when untaxed, null when mixed/unreported. */
function partRate(taxLines: ShopifyTaxLine[]): number | null {
  const rates = new Set<number>()
  for (const line of taxLines) {
    if ((parseAmount(line.priceSet.shopMoney.amount) ?? 0) === 0) continue
    if (typeof line.ratePercentage !== 'number') return null
    rates.add(line.ratePercentage)
  }
  if (rates.size === 0) return 0
  return rates.size === 1 ? Array.from(rates)[0] : null
}

/**
 * The stored line snapshot covers EVERYTHING inside order.total (product
 * lines + shipping) or nothing. The invoice conversion builds its rows from
 * this snapshot, so a diverging one would silently bill the customer the
 * wrong amount (the WooCommerce skeptic finding, one platform over). Two
 * things make Shopify's parts diverge: truncated line-item pages, and
 * cart-level discounts (discountedTotalSet only subtracts line-level
 * discounts). Both are caught by the öre-exact sum check below; a dropped
 * snapshot falls back to one aggregate order line at conversion time, which
 * is always total-correct. Line totals are stored NET (the invoice
 * conversion applies vat_rate on top), decomposed per the shop's
 * taxesIncluded mode.
 */
export function mapLineItems(order: ShopifyOrder): WebshopOrderLineItem[] {
  if (order.lineItems.pageInfo.hasNextPage || order.shippingLines.pageInfo.hasNextPage) {
    return []
  }

  const items: WebshopOrderLineItem[] = []
  for (const item of order.lineItems.nodes) {
    const base = parseAmount(item.discountedTotalSet.shopMoney.amount)
    if (base === null) return []
    const tax = partTax(item.taxLines)
    items.push({
      name: item.name,
      quantity: item.quantity,
      total: order.taxesIncluded ? round(base - tax) : base,
      total_tax: tax,
      vat_rate: partRate(item.taxLines),
    })
  }
  for (const line of order.shippingLines.nodes) {
    const base = parseAmount(line.discountedPriceSet.shopMoney.amount)
    if (base === null) return []
    const tax = partTax(line.taxLines)
    if (base === 0 && tax === 0) continue
    items.push({
      name: line.title || 'Frakt',
      quantity: 1,
      total: order.taxesIncluded ? round(base - tax) : base,
      total_tax: tax,
      vat_rate: partRate(line.taxLines),
    })
  }

  const total = parseAmount(order.totalPriceSet.shopMoney.amount) ?? 0
  const covered = round(items.reduce((sum, i) => sum + i.total + i.total_tax, 0))
  if (Math.abs(covered - total) > 0.005) return []
  return items
}

/** Sum of refund totals (positive) reported inline on the order. */
function refundedTotal(order: ShopifyOrder): number {
  let sum = 0
  for (const refund of order.refunds ?? []) {
    const amount = parseAmount(refund.totalRefundedSet.shopMoney.amount)
    if (amount !== null) sum = round(sum + Math.abs(amount))
  }
  return sum
}

/** ISO 3166-1 alpha-2 code of an address; Shopify's ZZ ("unknown region") and junk are none. */
function isoCountryOf(address: { countryCodeV2: string | null } | null | undefined): string | null {
  const code = address?.countryCodeV2?.trim().toUpperCase()
  if (!code || code === 'ZZ' || !/^[A-Z]{2}$/.test(code)) return null
  return code
}

/**
 * The order's destination country from its shipping address: where the goods
 * go decides how the sale is taxed (domestic, EU distance sale under OSS,
 * export). Null when the order ships nowhere (digital goods, local pickup) or
 * the store withholds the address.
 */
export function shippingCountryOf(order: Pick<ShopifyOrder, 'shippingAddress'>): string | null {
  return isoCountryOf(order.shippingAddress)
}

/**
 * Whether the order's lines all answer requiresShipping with `ships`. A
 * truncated line page, an order without lines and a line without the flag
 * answer neither way.
 */
function everyLineAnswers(order: Pick<ShopifyOrder, 'lineItems'>, ships: boolean): boolean {
  const { pageInfo, nodes } = order.lineItems
  return (
    !pageInfo.hasNextPage &&
    nodes.length > 0 &&
    nodes.every((line) => line.requiresShipping === ships)
  )
}

/**
 * Whether nothing on the order is physical: every line is a variant that
 * needs no shipping (digital products, services). Stored as
 * webshop_orders.ships_nothing on the order and its refunds.
 */
function shipsNothing(order: Pick<ShopifyOrder, 'lineItems'>): boolean {
  return everyLineAnswers(order, false)
}

/**
 * Whether the order is goods only: every line is a variant that needs
 * shipping. Stored as webshop_orders.ships_everything on the order and its
 * refunds. An order that holds both kinds is neither this nor shipsNothing.
 */
function shipsEverything(order: Pick<ShopifyOrder, 'lineItems'>): boolean {
  return everyLineAnswers(order, true)
}

/**
 * The country stored as webshop_orders.customer_country: the country that
 * decides how the sale is taxed (taxedCountryOf). A goods order takes its
 * shipping (destination) country (crm#1032). An order with nothing to ship
 * (#98) takes the billing country. Never billing for an order with a
 * physical line: a local pickup (goods, no shipping address) stays null
 * rather than guessed.
 */
export function orderCountryOf(
  order: Pick<ShopifyOrder, 'shippingAddress' | 'billingAddress' | 'lineItems'>,
): string | null {
  return taxedCountryOf({
    destination: shippingCountryOf(order),
    billing: isoCountryOf(order.billingAddress),
    withoutShipping: shipsNothing(order),
  })
}

/**
 * Row status: 'cancelled' when the store cancelled the order (cancelledAt),
 * else the financial status lowercased (paid, partially_refunded, …). The
 * Orders page reads the cancelled status the same way for every platform.
 */
export function orderStatus(order: Pick<ShopifyOrder, 'cancelledAt' | 'displayFinancialStatus'>): string {
  if (order.cancelledAt) return WEBSHOP_ORDER_CANCELLED_STATUS
  return (order.displayFinancialStatus ?? 'paid').toLowerCase()
}

/**
 * Why a row is held for booking by hand rather than booked on one payment
 * account:
 * - split_tender: more than one gateway moved the money (a gift card plus a
 *   card); the whole amount on one gateway's account would be wrong for both.
 * - unknown_tender: the order lists several gateways and which one moved the
 *   money cannot be read (transactions unread, none successful, or a gateway
 *   the order does not list).
 * The Zettle feed and the Kustom import hold what they cannot book the same
 * way.
 */
export type ShopifyTenderHold = 'split_tender' | 'unknown_tender'

/** Stored as payment_method_title, which the Orders page shows as Betalsätt. */
const TENDER_HOLD_TITLES: Record<ShopifyTenderHold, string> = {
  split_tender: 'Delad betalning: bokför manuellt',
  unknown_tender: 'Oklart betalsätt: bokför manuellt',
}

/** The row status of a held order, as the Zettle feed and the Kustom import write it. */
const HELD_ORDER_STATUS = 'needs_review'

/** Transaction kinds that take the money (an authorization takes it only once captured). */
const MONEY_TAKING_KINDS = new Set(['SALE', 'CAPTURE'])
/** The transaction kind that pays money back. */
const REFUND_KINDS = new Set(['REFUND'])

export interface ShopifyTender {
  /** The gateway that moved the money, which keys the store's account map. */
  method: string | null
  hold: ShopifyTenderHold | null
}

function listedGateways(order: Pick<ShopifyOrder, 'paymentGatewayNames'>): string[] {
  return Array.from(new Set(order.paymentGatewayNames.filter((name) => name.length > 0)))
}

/**
 * Whether the sync reads the order's transactions: a paid order listing more
 * than one gateway. paymentGatewayNames lists every gateway used, failed
 * attempts included; with one listed, that one took the money and pays it
 * back.
 */
export function needsTenderTransactions(
  order: Pick<ShopifyOrder, 'test' | 'displayFinancialStatus' | 'paymentGatewayNames'>,
): boolean {
  return orderQualifies(order) && listedGateways(order).length > 1
}

/** The gateways of the order's successful transactions of these kinds. */
function successfulGateways(
  transactions: ShopifyOrderTransaction[],
  kinds: ReadonlySet<string>,
): Set<string | null> {
  return new Set(
    transactions.filter((t) => kinds.has(t.kind) && t.status === 'SUCCESS').map((t) => t.gateway),
  )
}

/** The one gateway that moved the money, or why there is none. */
function tenderOf(listed: string[], moved: Set<string | null>): ShopifyTender {
  if (moved.size > 1) return { method: null, hold: 'split_tender' }
  const [gateway] = Array.from(moved)
  // Never a name the order does not list: that would be a new map key.
  if (!gateway || !listed.includes(gateway)) return { method: null, hold: 'unknown_tender' }
  return { method: gateway, hold: null }
}

/**
 * The order's payment method: the gateway that took its money. One gateway
 * listed: that one. Several: the one gateway whose SALE or CAPTURE
 * succeeded, else held.
 */
export function orderTender(order: Pick<ShopifyOrder, 'paymentGatewayNames' | 'transactions'>): ShopifyTender {
  const listed = listedGateways(order)
  if (listed.length <= 1) return { method: listed[0] ?? null, hold: null }
  if (!order.transactions) return { method: null, hold: 'unknown_tender' }
  return tenderOf(listed, successfulGateways(order.transactions, MONEY_TAKING_KINDS))
}

/**
 * A refund's payment method: the gateway the order's money went back
 * through. Where the order lists several gateways, its successful REFUND
 * transactions say which (a refund of a gift card plus card order may go back
 * to the card only, or to store credit); none read yet, the money goes back
 * the way it came (orderTender). The order's refunds going back through
 * different gateways holds them all: a transaction names no refund.
 */
export function refundTender(order: Pick<ShopifyOrder, 'paymentGatewayNames' | 'transactions'>): ShopifyTender {
  const listed = listedGateways(order)
  if (listed.length <= 1 || !order.transactions) return orderTender(order)
  const back = successfulGateways(order.transactions, REFUND_KINDS)
  return back.size === 0 ? orderTender(order) : tenderOf(listed, back)
}

/** Map one paid order to its webshop_orders upsert row. */
export function mapOrderToWebshopRow(
  connection: Pick<ShopifyConnection, 'id' | 'shop_name'>,
  shopScope: string,
  order: ShopifyOrder,
): WebshopOrderUpsert[] {
  if (!orderQualifies(order)) return []
  const total = parseAmount(order.totalPriceSet.shopMoney.amount)
  // Zero-total orders (100% discount) carry no bookable money event;
  // importing them would strand an unbookable "Att bokföra" row (the engine
  // refuses zero-sum entries).
  if (total === null || total === 0) return []
  const tender = orderTender(order)
  return [
    {
      platform: 'shopify',
      store_scope: shopScope,
      store_label: connection.shop_name,
      connection_id: connection.id,
      row_type: 'order',
      parent_external_id: null,
      external_id: shopifyOrderExternalId(shopScope, order.legacyResourceId),
      platform_order_id: order.legacyResourceId,
      order_number: order.name,
      // is_paid false is what every booking door refuses for an order row;
      // the title says why.
      status: tender.hold ? HELD_ORDER_STATUS : orderStatus(order),
      is_paid: tender.hold === null,
      order_date: isoDateOf(order.createdAt),
      paid_date: isoDateOf(order.processedAt),
      currency: order.totalPriceSet.shopMoney.currencyCode.toUpperCase(),
      total,
      total_tax: partTax(order.taxLines),
      vat_breakdown: buildVatBreakdown(order),
      line_items: mapLineItems(order),
      // Deliberately null (v1): the feed reads no customer identity (names,
      // emails, street addresses; all protected customer data in Shopify).
      // The Orders page shows no customer and "Skapa faktura" starts
      // without a prefilled one.
      customer_name: null,
      customer_company: null,
      customer_email: null,
      customer_orgnr: null,
      // The one address fact read: for Shopify this column holds the
      // SHIPPING (destination) country (crm#1032), or the billing country
      // for an order with nothing to ship (#98). Null for a local pickup or
      // when the store withholds addresses from the app.
      customer_country: orderCountryOf(order),
      ships_nothing: shipsNothing(order),
      ships_everything: shipsEverything(order),
      payment_method: tender.method,
      payment_method_title: tender.hold ? TENDER_HOLD_TITLES[tender.hold] : tender.method,
      gateway_reference: null,
      refunded_total: refundedTotal(order),
    },
  ]
}

/**
 * Map one refund of a paid order to its negative upsert row, on the gateway
 * the money went back through (refundTender). A held refund keeps its VAT
 * split (the OSS underlag reads it) and carries no payment method: the day
 * booking reads one method's rows and cannot pick it, and the Betalsätt
 * column says it is booked by hand. A refund row books whatever is_paid says,
 * so is_paid cannot hold it.
 */
export function mapRefundToWebshopRow(
  connection: Pick<ShopifyConnection, 'id' | 'shop_name'>,
  shopScope: string,
  order: ShopifyOrder,
  refund: ShopifyRefund,
): WebshopOrderUpsert[] {
  const amount = parseAmount(refund.totalRefundedSet.shopMoney.amount)
  if (amount === null || amount === 0) return []
  const { breakdown, totalTax } = buildRefundVatBreakdown(order, refund)
  const tender = refundTender(order)
  return [
    {
      platform: 'shopify',
      store_scope: shopScope,
      store_label: connection.shop_name,
      connection_id: connection.id,
      row_type: 'refund',
      parent_external_id: shopifyOrderExternalId(shopScope, order.legacyResourceId),
      external_id: shopifyRefundExternalId(shopScope, refund.legacyResourceId),
      platform_order_id: refund.legacyResourceId,
      order_number: order.name,
      status: 'refund',
      is_paid: true,
      order_date: isoDateOf(refund.createdAt),
      paid_date: isoDateOf(refund.createdAt),
      currency: refund.totalRefundedSet.shopMoney.currencyCode.toUpperCase(),
      total: -Math.abs(amount),
      total_tax: -totalTax,
      vat_breakdown: breakdown,
      line_items: [],
      customer_name: null,
      customer_company: null,
      customer_email: null,
      customer_orgnr: null,
      // A refund reverses its order's sale, so it takes the order's
      // country and goods-or-services reading (the Refund object carries no
      // address of its own).
      customer_country: orderCountryOf(order),
      ships_nothing: shipsNothing(order),
      ships_everything: shipsEverything(order),
      payment_method: tender.method,
      payment_method_title: tender.hold ? TENDER_HOLD_TITLES[tender.hold] : tender.method,
      gateway_reference: null,
      refunded_total: 0,
    },
  ]
}

/** Upsert rows for one page of orders: order rows plus inline refund rows. */
function buildPageRows(
  connection: ShopifyConnection,
  shopScope: string,
  orders: ShopifyOrder[],
  summary: ShopifySyncSummary,
  log: Logger,
): WebshopOrderUpsert[] {
  const rows: WebshopOrderUpsert[] = []

  for (const order of orders) {
    // A corrupt total is counted and logged, never silently identical to a
    // zero-total order. Deliberately NOT held via the cursor: a permanently
    // corrupt total would stall the whole feed forever, where a skipped row
    // plus a loud error can be followed up.
    if (orderQualifies(order) && orderAmountUnparseable(order)) {
      summary.errors += 1
      log.warn('unparseable order total; row skipped', {
        orderId: order.legacyResourceId,
        total: order.totalPriceSet.shopMoney.amount,
      })
    }
    rows.push(...mapOrderToWebshopRow(connection, shopScope, order))
    // Refunds only exist in the feed for qualifying (paid) orders: a refund
    // row without its parent would be an unexplainable negative. They come
    // inline on the order.
    if (!orderQualifies(order)) continue
    for (const refund of order.refunds) {
      summary.refundsFetched += 1
      if (parseAmount(refund.totalRefundedSet.shopMoney.amount) === null) {
        summary.errors += 1
        log.warn('unparseable refund amount; row skipped', {
          orderId: order.legacyResourceId,
          refundId: refund.legacyResourceId,
          amount: refund.totalRefundedSet.shopMoney.amount,
        })
      }
      rows.push(...mapRefundToWebshopRow(connection, shopScope, order, refund))
    }
  }
  return rows
}

/**
 * Window start (ISO, UTC) for the updated_at filter. The cursor is the start
 * date: cursor minus the 24h overlap, clamped so the overlap never reaches
 * behind the point this connection is responsible for (the connection
 * moment, or an explicit backfill cursor when that is earlier). A null
 * cursor falls back to the connection's own start, never to a fixed number
 * of days (see lib/feed-sync/cursor-window).
 */
export function resolveWindowStartIso(connection: ShopifyConnection): string {
  return new Date(
    resolveWindowStartMs(
      {
        cursor: connection.last_order_synced_at,
        connectedAt: connection.connected_at,
        createdAt: connection.created_at,
      },
      CURSOR_OVERLAP_MS,
    ),
  ).toISOString()
}

export async function syncShopifyOrders(
  supabase: SupabaseClient,
  connection: ShopifyConnection,
  log: Logger = defaultLog,
  /**
   * Absolute deadline (epoch ms) from the caller's time budget. Enforced
   * between pages: the cursor advances only over fully-processed pages, so
   * the next run resumes exactly where this one stopped.
   */
  deadlineMs?: number,
): Promise<ShopifySyncSummary> {
  const summary: ShopifySyncSummary = {
    fetched: 0,
    refundsFetched: 0,
    inserted: 0,
    updated: 0,
    unchanged: 0,
    frozenFlagged: 0,
    crossMarked: 0,
    errors: 0,
  }
  if (
    connection.status !== 'active' ||
    !connection.client_id_encrypted ||
    !connection.client_secret_encrypted
  ) {
    return summary
  }

  const shopScope = shopifyShopScope(connection.shop_domain)

  const runStartMs = Date.now()
  const updatedAtMin = resolveWindowStartIso(connection)
  let after: string | null = null
  let prevCursorMs = connection.last_order_synced_at
    ? Date.parse(connection.last_order_synced_at)
    : 0
  // Earliest incomplete work this run; the persisted cursor never passes it.
  let failureFloorMs = Number.POSITIVE_INFINITY
  // True once the whole window was listed to its end (empty page or last page).
  let windowExhausted = false
  // Once the store withholds addresses it does so for every order (an
  // app-level grant), so the rest of the run stops asking.
  let includeAddresses = true

  try {
    // Token exchange happens up front (the token lives ~24h, far longer than
    // any run); a dead client secret surfaces here as a revoked-classified
    // error before any paging starts.
    const session = await createShopifySession(credentialsOf(connection))

    for (;;) {
      if (deadlineMs !== undefined && Date.now() >= deadlineMs) {
        summary.deadlineReached = true
        log.info('time budget exhausted; stopping order sync', {
          connectionId: connection.id,
          processed: summary.inserted + summary.updated + summary.unchanged,
        })
        break
      }

      const page = await listOrdersPage(session, {
        updatedAtMin,
        after,
        includeAddresses,
      })
      if (page.addressesWithheld) {
        // Not an error: amounts and VAT do not depend on it, and the rows
        // simply carry no country. The panel tells the merchant which
        // Shopify permission to grant.
        summary.shippingCountryWithheld = true
        includeAddresses = false
        log.warn('store withholds addresses; order country left empty', {
          connectionId: connection.id,
        })
      }
      if (page.orders.length === 0) {
        windowExhausted = true
        break
      }
      summary.fetched += page.orders.length

      // Which gateway took the money is read only where the order lists
      // several (orderTender). An order whose transactions were not read is
      // held; a failed request fails the page like any other.
      const tenderIds = page.orders.filter(needsTenderTransactions).map((o) => o.legacyResourceId)
      const transactions =
        tenderIds.length > 0 ? await listOrderTransactions(session, tenderIds) : null
      const unread = tenderIds.filter((id) => !transactions?.has(id))
      if (unread.length > 0) {
        log.warn('order transactions not read; orders held for booking by hand', {
          connectionId: connection.id,
          orderIds: unread,
        })
      }
      // Which lines a refund takes back is read only where the order's own
      // split does not tell its VAT (needsRefundParts).
      const refundIds = page.orders
        .filter(orderQualifies)
        .flatMap((order) => order.refunds.filter((refund) => needsRefundParts(order, refund)))
        .map((refund) => refund.legacyResourceId)
      const refundParts =
        refundIds.length > 0
          ? await listRefundParts(session, refundIds)
          : new Map<string, ShopifyRefundPart[]>()
      const refundsUnread = refundIds.filter((id) => !refundParts.has(id))
      if (refundsUnread.length > 0) {
        log.warn('refund lines not read; refunds stored without a VAT split', {
          connectionId: connection.id,
          refundIds: refundsUnread,
        })
      }
      const orders = page.orders.map((order) => {
        const read = transactions?.get(order.legacyResourceId)
        return {
          ...order,
          ...(read ? { transactions: read } : {}),
          refunds: order.refunds.map((refund) => {
            const parts = refundParts.get(refund.legacyResourceId)
            return parts ? { ...refund, parts } : refund
          }),
        }
      })

      const rows = buildPageRows(connection, shopScope, orders, summary, log)

      const firstMs = Date.parse(page.orders[0].updatedAt)
      const lastMs = Date.parse(page.orders[page.orders.length - 1].updatedAt)

      if (rows.length > 0) {
        const result = await upsertWebshopOrders(
          supabase,
          connection.company_id,
          connection.user_id,
          rows,
        )
        summary.inserted += result.inserted
        summary.updated += result.updated
        summary.unchanged += result.unchanged
        summary.frozenFlagged += result.frozenFlagged
        summary.crossMarked += result.crossMarked
        summary.errors += result.errors
        if (result.errors > 0) {
          // Failed upserts are dropped inside the service; hold the cursor
          // below this page so the next run re-lists and retries it rather
          // than turning a transient DB error into permanently missing rows.
          failureFloorMs = Math.min(failureFloorMs, firstMs - 1000)
        }
      }

      // Persist the cursor after each page: monotonic (never regresses below
      // the pre-run cursor) and capped by the failure floor. error_message is
      // cleared on progress so a resolved incident stops showing in the panel.
      const candidateMs = Math.min(lastMs, failureFloorMs)
      if (candidateMs > prevCursorMs) {
        const cursorIso = new Date(candidateMs).toISOString()
        await supabase
          .from('shopify_connections')
          .update({ last_order_synced_at: cursorIso, error_message: null })
          .eq('id', connection.id)
        connection.last_order_synced_at = cursorIso
        prevCursorMs = candidateMs
      }

      if (!page.hasNextPage) {
        windowExhausted = true
        break
      }
      after = page.endCursor

      if (summary.fetched >= MAX_ORDERS_PER_RUN) {
        log.warn('order cap reached; remaining orders resume next run', {
          connectionId: connection.id,
          cap: MAX_ORDERS_PER_RUN,
        })
        break
      }
    }

    // Watermark advance: a fully-listed window means "scanned through run
    // start", even when it produced no rows. Without this, an empty first run
    // keeps a NULL cursor forever, and the cron's oldest-first selection
    // (nullsFirst) lets quiet stores permanently take the front of every
    // night's run. Capped by the failure floor like every
    // other cursor write; the 24h overlap re-poll still covers updates that
    // landed while the run was in flight.
    if (windowExhausted) {
      const watermarkMs = Math.min(runStartMs, failureFloorMs)
      if (watermarkMs > prevCursorMs) {
        const cursorIso = new Date(watermarkMs).toISOString()
        await supabase
          .from('shopify_connections')
          .update({ last_order_synced_at: cursorIso, error_message: null })
          .eq('id', connection.id)
        connection.last_order_synced_at = cursorIso
        prevCursorMs = watermarkMs
      }
    }

    // The store's Shopify Payments payouts, for their bank rows' proposals.
    // Best effort and apart from the order feed: a missing payout scope, or a
    // payout that could not be read or stored, never fails or revokes it.
    // They keep the run's deadline too, checked before each of their requests.
    if (!summary.deadlineReached) {
      try {
        summary.payouts = await syncShopifyPayouts(
          supabase,
          session,
          { companyId: connection.company_id, userId: connection.user_id, shopScope, connectionId: connection.id, deadlineMs },
          log,
        )
      } catch (payoutError) {
        log.warn('shopify payouts not read this run; the order feed stands', {
          connectionId: connection.id,
          error: payoutError instanceof Error ? payoutError.message : String(payoutError),
        })
      }
    }
  } catch (err) {
    if (isRevokedCredentialsError(err)) {
      // The app was deleted or its secret rotated in the Dev Dashboard: flip
      // the connection so the UI offers a reconnect instead of the cron
      // retrying forever.
      summary.revoked = true
      await supabase
        .from('shopify_connections')
        .update({
          status: 'revoked',
          error_message: 'Butiken avvisade appens uppgifter. Anslut butiken igen.',
          // The store already rejected these; keeping decryptable dead
          // credentials would be pure data retention (same as /disconnect).
          client_id_encrypted: null,
          client_secret_encrypted: null,
          disconnected_at: new Date().toISOString(),
        })
        .eq('id', connection.id)
        .eq('status', 'active')
      log.warn('credentials revoked upstream; connection flipped to revoked', {
        connectionId: connection.id,
      })
      return summary
    }
    throw err
  }

  log.info('shopify order sync done', {
    connectionId: connection.id,
    ...summary,
  })
  return summary
}
