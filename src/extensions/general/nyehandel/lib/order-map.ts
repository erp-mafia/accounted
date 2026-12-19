import { todayIsoStockholm } from '@/lib/dates/iso'
import { formatOrgNumberDisplay, isLegalPersonOrgNumber } from '@/lib/invariants/org-number'
import { compactVatNumber } from '@/lib/invariants/vat-number'
import { multiplyDivideOre, roundOre, sumOre } from '@/lib/money'
import { parseVatNumber, validateVatFormat } from '@/lib/vat/vies-client'
import { WEBSHOP_ORDER_CANCELLED_STATUS } from '@/lib/webshop-orders/booking-status'
import { taxedCountryOf } from '@/lib/webshop-orders/country-routing'
import type { WebshopOrderUpsert } from '@/lib/webshop-orders/types'
import {
  storeLabelOf,
  type NyehandelAddress,
  type NyehandelConnection,
  type NyehandelOrder,
  type NyehandelPaymentMethod,
} from '../types'
import { orderPayment, recordedRefunds, type OrderPayment, type RecordedRefund } from './payment-state'
import { amountOf, splitOrderVat, splitRefundVat, type OrderVatSplit } from './vat-split'

/**
 * One Nyehandel order as webshop_orders rows: the order, and one negative row
 * per recorded refund. Pure: no clock, no database, no request.
 *
 * ⚠️ STORED-KEY FORMATS. The external ids are persisted to
 * webshop_orders.external_id. Changing a template orphans every stored row and
 * imports the whole feed again on the next sync. Locked by the frozen-format
 * test in order-map.test.ts; a change must ship with a backfill of the rows.
 *
 * The scope is the store's identifier, not the connection's id, so a store
 * that is disconnected and connected again keeps its rows.
 */
export function nyehandelOrderExternalId(storeScope: string, orderId: number): string {
  return `nyehandel_${storeScope}_order_${orderId}`
}

export function nyehandelRefundExternalId(storeScope: string, refundId: number): string {
  return `nyehandel_${storeScope}_refund_${refundId}`
}

/** Why a row was left out, or stored without its VAT split. For the log and the run's counts. */
export interface MappingProblem {
  code:
    /** The order's total, VAT, currency or date cannot be read: no row. */
    | 'order_unreadable'
    /** The order's parts do not make up its total: a row without a VAT split. */
    | 'order_vat_unclear'
    /** The refund's amount, currency or date cannot be read: no row. */
    | 'refund_unreadable'
    /** Which rates the refund was paid back at is unknown: a row without a VAT split. */
    | 'refund_vat_unclear'
  /** Whether the row is stored all the same. */
  stored: boolean
  refundId?: number
}

export interface MappedOrder {
  rows: WebshopOrderUpsert[]
  problems: MappingProblem[]
}

/**
 * The Swedish calendar day of a timestamp. The order date becomes the
 * verifikat's date, its VAT period and its exchange rate day, so a sale at
 * 00:30 on 1 November in Stockholm belongs to November. A time without an
 * offset is already the store's own (Europe/Stockholm). Null when unreadable.
 */
export function swedishDay(timestamp: string | null | undefined): string | null {
  const day = typeof timestamp === 'string' ? /^\d{4}-\d{2}-\d{2}/.exec(timestamp)?.[0] : undefined
  if (!timestamp || !day) return null
  const ms = Date.parse(timestamp)
  if (!Number.isFinite(ms)) return null
  return /(?:Z|[+-]\d{2}:?\d{2})$/.test(timestamp) ? todayIsoStockholm(new Date(ms)) : day
}

function text(value: unknown): string | null {
  return typeof value === 'string' ? value.trim() || null : null
}

function currencyCode(value: unknown): string | null {
  const code = text(value)?.toUpperCase()
  return code && /^[A-Z]{3}$/.test(code) ? code : null
}

function countryCode(value: unknown): string | null {
  const code = text(value)?.toUpperCase()
  return code && /^[A-Z]{2}$/.test(code) ? code : null
}

/**
 * What the order ships, from its lines' types: an order of digital lines only
 * ships nothing, one of physical lines only ships everything. A package may
 * hold either, so it counts as shipped but proves nothing; discounts and
 * deposits follow the goods.
 */
function shipmentOf(order: Pick<NyehandelOrder, 'items'>): { nothing: boolean; everything: boolean } {
  const types = (order.items ?? []).map((item) => item.type).filter((type) => type !== 'discount' && type !== 'pet')
  const only = (type: string) => types.length > 0 && types.every((entry) => entry === type)
  return { nothing: only('digital'), everything: only('physical') }
}

/**
 * The country the sale is taxed in (taxedCountryOf): where the goods go, or
 * the billing country of an order that ships nothing. The address of an order
 * without a delivery is a copy of the billing one, so it is not read as a
 * destination; neither is the address of a sale in the store (cash_register),
 * whose goods are handed over there.
 */
function taxedCountry(order: NyehandelOrder, shipsNothing: boolean): string | null {
  const delivered = !shipsNothing && order.type !== 'cash_register'
  return taxedCountryOf({
    destination: delivered ? countryCode(order.shipping_address?.country) : null,
    billing: countryCode(order.billing_address?.country),
    withoutShipping: shipsNothing,
  })
}

/**
 * The buyer's organisation number, a legal person's only. A sole trader's is a
 * personal identity number, which the feed never stores.
 */
function companyOrgNumber(order: NyehandelOrder): string | null {
  const raw = text(order.customer?.organization_number)
  return isLegalPersonOrgNumber(raw) ? formatOrgNumberDisplay(raw) : null
}

/**
 * The buyer's EU VAT number from the billing address: only one with a member
 * state's prefix and format. A Swedish one holds the organisation number, so a
 * sole trader's is left out like it.
 */
function buyerVatNumber(order: NyehandelOrder): string | null {
  const raw = text(order.billing_address?.vat_number)
  const parsed = raw ? parseVatNumber(compactVatNumber(raw)) : null
  if (!parsed || !validateVatFormat(parsed.viesPrefix, parsed.vatNumber)) return null
  if (parsed.viesPrefix === 'SE' && !isLegalPersonOrgNumber(parsed.vatNumber.slice(0, 10))) return null
  return `${parsed.viesPrefix}${parsed.vatNumber}`
}

/** The row status of an order held for booking by hand, as the Zettle and Shopify feeds write it. */
const HELD_ORDER_STATUS = 'needs_review'

/**
 * LIMITATION: an order paid with a gift card, in part or in full, is not
 * bookable from the Orders page. The row model has one payment account per
 * order, while such a sale takes the gift card off the liability it created
 * (BAS 2421) and only the rest off the payment provider. The order is held
 * the way the Shopify feed holds a split payment and the Zettle feed a
 * voucher: is_paid false, status needs_review, no payment method, and a title
 * that says why. Its refunds are imported without a payment method, so a
 * person books them too. An order that SELLS a gift card cannot be told from
 * any other digital line without VAT, and is not held.
 */
const GIFTCARD_TITLES = {
  part: 'Delad betalning: bokför manuellt',
  whole: 'Betalt med presentkort/tillgodohavande: bokför manuellt',
} as const

interface OrderTender {
  held: boolean
  method: string | null
  title: string | null
}

/**
 * How the order was paid. The method is the payment method's gateway, which
 * keys the store's account per payment method; its name is the title. One
 * gateway can serve several methods ("offline" is every method the store set
 * up itself), and those then share one account.
 */
function tenderOf(
  order: NyehandelOrder,
  total: number,
  payment: OrderPayment,
  methods: ReadonlyMap<number, NyehandelPaymentMethod>,
): OrderTender {
  const giftcard = roundOre(amountOf(order.giftcard_payments_incl_vat) ?? 0)
  if (giftcard > 0 && !payment.noMoneyTaken) {
    if (giftcard >= total) return { held: true, method: null, title: GIFTCARD_TITLES.whole }
    if (payment.paid) return { held: true, method: null, title: GIFTCARD_TITLES.part }
  }
  const method = order.payment_method_id === null ? undefined : methods.get(order.payment_method_id)
  return { held: false, method: method?.gateway ?? null, title: method?.name ?? null }
}

/** What every row of the order shares. */
type SharedFields = Pick<
  WebshopOrderUpsert,
  | 'platform'
  | 'store_scope'
  | 'store_label'
  | 'connection_id'
  | 'order_number'
  | 'currency'
  | 'customer_name'
  | 'customer_company'
  | 'customer_email'
  | 'customer_orgnr'
  | 'customer_country'
  | 'customer_country_taxed'
  | 'ships_nothing'
  | 'ships_everything'
  | 'payment_method'
  | 'payment_method_title'
>

interface ReadOrder {
  order: NyehandelOrder
  shared: SharedFields
  total: number
  vat: number
  split: OrderVatSplit | null
}

function refundRow(
  read: ReadOrder,
  refund: RecordedRefund,
): { row: WebshopOrderUpsert | null; problem: MappingProblem | null } {
  const { order, shared, split } = read
  const money = refund.total_refund_incl_vat
  const amount = amountOf(money)
  const day = swedishDay(refund.refunded_at) ?? swedishDay(refund.created_at)
  const foreign = !!money?.currency_iso && currencyCode(money.currency_iso) !== shared.currency
  if (amount === null || amount < 0 || foreign || day === null) {
    return { row: null, problem: { code: 'refund_unreadable', stored: false, refundId: refund.refund_id } }
  }
  const total = roundOre(amount)
  // A return whose whole refund went to the return cost moved no money.
  if (total === 0) return { row: null, problem: null }

  const breakdown = splitRefundVat(order, refund, amount, split?.breakdown ?? [])
  // Without a split the refund still carries its share of the order's VAT, so
  // the person choosing the rates sees that there is VAT to take back (the
  // Shopify feed does the same).
  const tax = breakdown ? sumOre(breakdown.map((bucket) => bucket.tax)) : multiplyDivideOre(read.vat, total, read.total)
  return {
    row: {
      ...shared,
      row_type: 'refund',
      parent_external_id: nyehandelOrderExternalId(shared.store_scope, order.id),
      external_id: nyehandelRefundExternalId(shared.store_scope, refund.refund_id),
      platform_order_id: String(refund.refund_id),
      status: 'refund',
      is_paid: true,
      order_date: day,
      paid_date: day,
      total: -total,
      total_tax: tax === 0 ? 0 : -tax,
      vat_breakdown: breakdown ?? [],
      line_items: [],
      gateway_reference: null,
      refunded_total: 0,
    },
    problem: breakdown ? null : { code: 'refund_vat_unclear', stored: true, refundId: refund.refund_id },
  }
}

/**
 * The rows one order gives. Every status is imported, unpaid orders included,
 * as from WooCommerce: the Orders page shows the order's state. An order whose
 * total is zero holds nothing to book and gives none.
 *
 * Refunds follow an order that was paid (or is held for its gift card): a
 * refund of an order no payment is linked to would be a negative nobody can
 * explain. It is imported when the payment shows up.
 */
export function mapOrder(
  connection: Pick<NyehandelConnection, 'id' | 'store_identifier'>,
  order: NyehandelOrder,
  methods: ReadonlyMap<number, NyehandelPaymentMethod>,
): MappedOrder {
  const amount = amountOf(order.total_incl_vat)
  const vatAmount = amountOf(order.vat)
  const currency = currencyCode(order.currency_iso)
  const orderDate = swedishDay(order.created_at) ?? swedishDay(order.approved_at)
  if (amount === null || amount < 0 || vatAmount === null || currency === null || orderDate === null) {
    return { rows: [], problems: [{ code: 'order_unreadable', stored: false }] }
  }
  const total = roundOre(amount)
  if (total === 0) return { rows: [], problems: [] }
  const vat = roundOre(vatAmount)

  const problems: MappingProblem[] = []
  const split = splitOrderVat(order, { total: amount, vat: vatAmount })
  if (split === null) problems.push({ code: 'order_vat_unclear', stored: true })

  const payment = orderPayment(order)
  const tender = tenderOf(order, total, payment, methods)
  const refunds = recordedRefunds(order)
  const ships = shipmentOf(order)
  const billing: NyehandelAddress = order.billing_address ?? {}
  const storeScope = connection.store_identifier
  const shared: SharedFields = {
    platform: 'nyehandel',
    store_scope: storeScope,
    store_label: storeLabelOf(storeScope),
    connection_id: connection.id,
    order_number: text(order.number) ?? String(order.id),
    currency,
    customer_name: [text(billing.firstname), text(billing.lastname)].filter(Boolean).join(' ') || null,
    customer_company: text(billing.company_name),
    customer_email: text(order.customer?.email),
    customer_orgnr: companyOrgNumber(order),
    customer_country: taxedCountry(order, ships.nothing),
    customer_country_taxed: true,
    ships_nothing: ships.nothing,
    ships_everything: ships.everything,
    payment_method: tender.method,
    payment_method_title: tender.title,
  }

  const rows: WebshopOrderUpsert[] = [
    {
      ...shared,
      row_type: 'order',
      parent_external_id: null,
      external_id: nyehandelOrderExternalId(storeScope, order.id),
      platform_order_id: String(order.id),
      status:
        order.status === 'canceled' ? WEBSHOP_ORDER_CANCELLED_STATUS : tender.held ? HELD_ORDER_STATUS : order.status,
      is_paid: payment.paid && !tender.held,
      order_date: orderDate,
      paid_date: payment.paid ? swedishDay(payment.paidAt) : null,
      total,
      total_tax: vat,
      vat_breakdown: split?.breakdown ?? [],
      // The invoice made from an order bills these lines, so lines that do not
      // make up the order are left out with the split.
      line_items: split?.lineItems ?? [],
      customer_address_country: countryCode(billing.country),
      customer_address_line1: text(billing.address),
      customer_address_line2: [text(billing.co_address), text(billing.address2)].filter(Boolean).join(', ') || null,
      customer_postal_code: text(billing.postcode),
      customer_city: text(billing.city),
      customer_vat_number: buyerVatNumber(order),
      gateway_reference: text(order.payment_reference),
      refunded_total: sumOre(refunds.map((refund) => Math.max(amountOf(refund.total_refund_incl_vat) ?? 0, 0))),
    },
  ]

  if (payment.paid || tender.held) {
    for (const refund of refunds) {
      const { row, problem } = refundRow({ order, shared, total, vat, split }, refund)
      if (row) rows.push(row)
      if (problem) problems.push(problem)
    }
  }
  return { rows, problems }
}
