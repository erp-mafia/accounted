/**
 * Orders and refunds a merchant's own system sends over the API (operation
 * webshop-orders.import, PUT /api/v1/companies/{companyId}/webshop-orders):
 * the request, its checks, the mapping to the rows the store syncs write
 * (WebshopOrderUpsert) and the import itself.
 *
 * The rows land on the Orders page as platform 'api' through
 * upsertWebshopOrders(), the write the Shopify, WooCommerce and Zettle feeds
 * and the Kustom import use, so they are listed, booked per order or per day,
 * routed per country and counted in the OSS underlag like any store's rows.
 * Nothing is booked here: this file never reaches the bookkeeping engine.
 *
 * What the sender states and the syncs read from a platform:
 * - the country each sale is taxed in (taxed_country), on every order;
 * - the VAT per rate (vat_breakdown), or lines that each name their rate,
 *   from which the buckets are built. A rate is never inferred from amounts;
 * - the Swedish calendar day of the order, payment and refund: a day, or a
 *   timestamp with its UTC offset. A timestamp without one is refused, since
 *   the wrong day can move a sale across a VAT period or a year end.
 * The exchange rate is not the sender's to state: upsertWebshopOrders()
 * resolves it (Riksbanken), as for every other store.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { z } from 'zod'
import { netVat } from '@/lib/bookkeeping/gross-split'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { isSaneDateString } from '@/lib/invariants/iso-date'
import { compactVatNumber } from '@/lib/invariants/vat-number'
import { roundOre, sumOre } from '@/lib/money'
import type { OperationContext, OperationOutcome, OperationWarning } from '@/lib/operations/types'
import { chunk } from '@/lib/utils'
import { isAssignedCountryCode } from '@/lib/vat/country-codes'
import { parseVatNumber, validateVatFormat } from '@/lib/vat/vies-client'
import type {
  WebshopCountryAccountRule,
  WebshopOrderLineItem,
  WebshopPlatform,
  WebshopVatBreakdownLine,
} from '@/types'
import { MAX_RESIDUAL_SEK } from './booking-lines'
import { WEBSHOP_ORDER_CANCELLED_STATUS } from './booking-status'
import { routeOrderBuckets } from './country-routing'
import { upsertWebshopOrders } from './ingest'
import type { WebshopOrderRowOutcome, WebshopOrderUpsert } from './types'

/** The platform of every row this door writes. */
export const API_PLATFORM = 'api' satisfies WebshopPlatform

/** Orders and refunds one call may hold, together. */
export const WEBSHOP_IMPORT_MAX_ROWS = 500

/**
 * The platforms with an integration of their own. An order number one of
 * their rows already holds is not written from this door (held_elsewhere):
 * a store that sent its orders here and later connects its platform would
 * otherwise have every sale twice, and booking both doubles the revenue and
 * the VAT.
 */
export const STORE_INTEGRATION_PLATFORMS: readonly WebshopPlatform[] = ['woocommerce', 'shopify']

/** A store's key: lower-case letters, digits, dot, hyphen and underscore, at most 63 characters. */
const STORE_KEY_RE = /^[a-z0-9][a-z0-9._-]{0,62}$/

/** An order's or refund's id: letters, digits, dot, hyphen and underscore, at most 64 characters. */
const ROW_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/

/**
 * An order number is free text, and it is read back in a list filter (the
 * hold, readOrderNumbersHeldElsewhere) where a value with a comma or a
 * parenthesis is quoted: so never the quote itself, a backslash or a control
 * character.
 */
const ORDER_NUMBER_RE = /^[^"\\\p{Cc}]+$/u

/**
 * Keys per read, and rows per write. A row's key is up to 138 characters
 * (api_, a 63-character store key, _refund_ and a 64-character id): three and
 * a half uuids, so the id-read slice sized for uuids (ID_READ_CHUNK, 100)
 * would put close to 14 KB in one URL, past what a gateway accepts. 50 keys
 * stay under 7 KB. A write reads its rows' keys and, for refunds, their
 * orders' as well, so it takes half as many rows.
 */
const KEYS_PER_READ = 50
const ROWS_PER_WRITE = KEYS_PER_READ / 2

/**
 * STORED-KEY FORMAT. These strings are the rows' external_id, the key a
 * second call finds a row by (unique per company). Changing either makes
 * every stored row unfindable: the next call would insert each order again.
 * Pinned by the frozen-format test in __tests__/api-import.test.ts.
 */
export function apiOrderExternalId(storeKey: string, orderId: string): string {
  return `api_${storeKey}_order_${orderId}`
}

export function apiRefundExternalId(storeKey: string, refundId: string): string {
  return `api_${storeKey}_refund_${refundId}`
}

// ---------------------------------------------------------------------------
// The request
// ---------------------------------------------------------------------------

/** No amount of an order reaches this; it only keeps a mistyped figure out of the numeric columns. */
const AMOUNT_LIMIT = 999_999_999

const amount = z.number().gte(-AMOUNT_LIMIT).lte(AMOUNT_LIMIT)
const text = (max: number) => z.string().trim().max(max)
const rowId = z.string().regex(ROW_ID_RE, 'letters, digits, dot, hyphen or underscore, at most 64 characters')

const VatBucketInput = z
  .object({
    rate: z.number().describe('The VAT rate in percent, e.g. 25, 12, 6, 0 or 19: at most two decimals. Any country\'s rate.'),
    net: amount.describe('The amount at this rate without VAT, in the order\'s currency. Negative for a discount bucket.'),
    tax: amount.describe('The VAT at this rate. 0 at rate 0.'),
  })
  .strict()

const LineInput = z
  .object({
    name: text(300).min(1).describe('What the line is: the product, "Frakt", a fee, a discount.'),
    quantity: z.number().positive().lte(AMOUNT_LIMIT).optional().describe('Default 1.'),
    net: amount.describe('The line without VAT, for the whole quantity. Negative for a discount line.'),
    tax: amount.describe('The line\'s VAT. 0 at rate 0.'),
    vat_rate: z.number().describe('The line\'s VAT rate in percent, at most two decimals. Required: a rate is never inferred.'),
  })
  .strict()

const VAT_FIELDS = {
  vat_breakdown: z
    .array(VatBucketInput)
    .min(1)
    .max(20)
    .optional()
    .describe('The VAT per rate. Send this or lines, never both.'),
  lines: z
    .array(LineInput)
    .min(1)
    .max(500)
    .optional()
    .describe(
      'The lines, each with its VAT rate; the VAT per rate is added up from them. Shipping, fees and discounts are lines of their own (a discount is a negative line). Send this or vat_breakdown, never both.',
    ),
}

const DATE_RULE =
  'A Swedish calendar day (YYYY-MM-DD) or a timestamp with its UTC offset (2026-12-31T23:30:00Z, 2026-12-31T23:30:00+01:00), which is read as the day it was in Sweden. A timestamp without an offset is refused.'

const optionalText = (max: number) => text(max).nullable().optional()

const CustomerInput = z
  .object({
    name: optionalText(200),
    company: optionalText(200),
    email: optionalText(254),
    org_number: optionalText(40).describe('The buyer\'s organisation number as the store has it. Never used for an invoice without a person confirming it.'),
    vat_number: optionalText(40).describe('The buyer\'s EU VAT number with its country prefix, e.g. DE123456789.'),
    address: z
      .object({
        line1: optionalText(200),
        line2: optionalText(200),
        postal_code: optionalText(40),
        city: optionalText(120),
        country: optionalText(2).describe('ISO 3166-1 alpha-2. The billing country: taxed_country says where the sale is taxed.'),
      })
      .strict()
      .optional()
      .describe('The billing address, for the customer an invoice made from the order creates.'),
  })
  .strict()

const OrderInput = z
  .object({
    order_id: rowId.describe(
      'Your id of the order: the key. Sending it again updates the same row. Letters, digits, dot, hyphen and underscore, at most 64 characters.',
    ),
    order_number: text(64)
      .min(1)
      .regex(ORDER_NUMBER_RE, 'order_number: no double quote, backslash or control character')
      .describe('The order number people see, at most 64 characters.'),
    order_date: z.string().describe(`When the order was placed. ${DATE_RULE}`),
    paid: z.boolean().describe('Whether the customer has paid. An unpaid order is listed and cannot be booked.'),
    paid_date: z.string().nullable().optional().describe(`When it was paid: required when paid, left out or null otherwise. ${DATE_RULE}`),
    currency: z.string().describe('ISO 4217, e.g. SEK or EUR.'),
    total: amount.describe('What the customer pays, with VAT and shipping. Above 0.'),
    taxed_country: z
      .string()
      .nullable()
      .describe(
        'The country the sale is taxed in, ISO 3166-1 alpha-2: where the goods are sent, or where the buyer lives for an order with nothing to ship. Required; null only when your system does not know it (send SE for a pickup in Sweden).',
      ),
    payment_method: text(64)
      .min(1)
      .describe('Your code for how it was paid, e.g. card, swish, invoice, at most 64 characters. The store maps each code to an account.'),
    ...VAT_FIELDS,
    status: z.enum(['cancelled']).optional().describe('cancelled: the store cancelled the order. Left out otherwise.'),
    ships_nothing: z.boolean().optional().describe('True when nothing on the order is shipped (digital products, services).'),
    payment_method_title: text(200).min(1).optional().describe('The payment method as people read it, e.g. Kortbetalning.'),
    gateway_reference: text(200).min(1).optional().describe('The payment provider\'s reference of the payment.'),
    customer: CustomerInput.optional(),
    refunded_total: amount.optional().describe('What has been refunded on the order so far, 0 or more. Default 0.'),
  })
  .strict()

const RefundInput = z
  .object({
    refund_id: rowId.describe('Your id of the refund: the key. Letters, digits, dot, hyphen and underscore, at most 64 characters.'),
    order_id: rowId.describe('The order_id of the order it refunds: in this request, or sent before.'),
    refund_date: z.string().describe(`When the money was paid back. ${DATE_RULE}`),
    total: amount.describe('What was paid back, with VAT, as a positive amount in the order\'s currency.'),
    ...VAT_FIELDS,
  })
  .strict()

export const WebshopOrdersImportSchema = z
  .object({
    store_key: z
      .string()
      .regex(STORE_KEY_RE, 'store_key: lower-case letters, digits, dot, hyphen or underscore, at most 63 characters')
      .describe('Your key for the store, the same on every call: it is part of each row\'s identity. One store per call.'),
    store_label: text(200).min(1).optional().describe('The store\'s name as people see it. Default: source, else the key.'),
    source: text(100).min(1).optional().describe('The system the orders come from, e.g. the platform\'s name. Informational.'),
    orders: z.array(OrderInput).max(WEBSHOP_IMPORT_MAX_ROWS).optional(),
    refunds: z.array(RefundInput).max(WEBSHOP_IMPORT_MAX_ROWS).optional(),
  })
  .strict()

export type WebshopOrdersImportInput = z.infer<typeof WebshopOrdersImportSchema>
type OrderIn = z.infer<typeof OrderInput>
type RefundIn = z.infer<typeof RefundInput>

// ---------------------------------------------------------------------------
// Checks
// ---------------------------------------------------------------------------

export type ImportProblemCode =
  | 'duplicate_id'
  | 'date_invalid'
  | 'date_without_offset'
  | 'paid_date_missing'
  | 'paid_date_on_unpaid'
  | 'amount_precision'
  | 'total_not_positive'
  | 'refunded_total_negative'
  | 'currency_invalid'
  | 'country_invalid'
  | 'vat_number_invalid'
  | 'vat_missing'
  | 'vat_ambiguous'
  | 'rate_invalid'
  | 'tax_without_rate'
  | 'tax_rate_mismatch'
  | 'sum_mismatch'
  | 'refund_parent_unknown'

/** One thing wrong with one row of the request. */
export interface ImportRowProblem {
  kind: 'order' | 'refund'
  /** The row's position in its list (orders or refunds), from 0. */
  index: number
  /** The row's order_id or refund_id. */
  source_id: string
  code: ImportProblemCode
  /** The field the problem is in, e.g. paid_date or lines[2].tax. */
  field?: string
}

/** At most two decimals: the amount is its own öre rounding. */
function isOreAmount(value: number): boolean {
  return Number.isFinite(value) && roundOre(value) === value
}

/** A VAT rate in percent: 0 to 100 with at most two decimals. */
function isRate(value: number): boolean {
  return isOreAmount(value) && value >= 0 && value <= 100
}

const TIMESTAMP_RE = /^(\d{4}-\d{2}-\d{2})T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(Z|[+-]\d{2}:?\d{2})?$/

export type ImportDay = { ok: true; day: string } | { ok: false; code: 'date_invalid' | 'date_without_offset' }

/**
 * The Swedish calendar day of a date the sender states: a day as written, or
 * the day a timestamp with an offset fell on in Sweden (23:30 UTC on 31
 * December is 1 January). A timestamp without an offset names no instant, so
 * no day can be read from it: refused, never guessed as UTC or Swedish time.
 */
export function swedishDayOfImportDate(value: string): ImportDay {
  const trimmed = value.trim()
  if (isSaneDateString(trimmed)) return { ok: true, day: trimmed }
  const match = TIMESTAMP_RE.exec(trimmed)
  if (!match || !isSaneDateString(match[1])) return { ok: false, code: 'date_invalid' }
  const offset = match[2]
  if (!offset) return { ok: false, code: 'date_without_offset' }
  // +0100 is written +01:00 for the parser.
  const zoned = /^[+-]\d{4}$/.test(offset) ? `${trimmed.slice(0, -2)}:${trimmed.slice(-2)}` : trimmed
  const ms = Date.parse(zoned)
  if (!Number.isFinite(ms)) return { ok: false, code: 'date_invalid' }
  const day = todayIsoStockholm(new Date(ms))
  return isSaneDateString(day) ? { ok: true, day } : { ok: false, code: 'date_invalid' }
}

/** An ISO 3166-1 alpha-2 code in upper case, or null when the text is none. */
function countryCodeOf(value: string): string | null {
  const code = value.trim().toUpperCase()
  return /^[A-Z]{2}$/.test(code) && isAssignedCountryCode(code) ? code : null
}

/** An EU VAT number as the syncs store it: compact, with the VIES prefix (Greece EL). Null when it has no member state's form. */
function viesVatNumberOf(value: string): string | null {
  const parsed = parseVatNumber(compactVatNumber(value))
  return parsed && validateVatFormat(parsed.viesPrefix, parsed.vatNumber) ? `${parsed.viesPrefix}${parsed.vatNumber}` : null
}

/**
 * How far a stated VAT may sit from its rate of the net and still be that
 * rate: two öre for each rounding behind the figure (a stated bucket is one,
 * a line is one per unit, for a store that rounds the VAT per unit), or 0.2 %
 * of the net when that is more, for a bucket added up from many rounded
 * lines. Half a percentage point of the net is always outside it, so a VAT
 * amount stated under another rate than its own is refused.
 */
const ROUNDING_PER_UNIT = 0.02
const ROUNDING_SHARE_OF_NET = 0.002

function vatFitsRate(net: number, tax: number, rate: number, units: number): boolean {
  const allowed = Math.max(roundOre(units * ROUNDING_PER_UNIT), roundOre(Math.abs(net) * ROUNDING_SHARE_OF_NET))
  return roundOre(Math.abs(tax - netVat(net, rate / 100))) <= allowed
}

interface VatReading {
  buckets: WebshopVatBreakdownLine[]
  lineItems: WebshopOrderLineItem[]
}

/**
 * Signed per-rate buckets, highest rate first, as the WooCommerce sync builds
 * them: every part of the order (product, shipping, fee, discount) adds its
 * net and VAT to its rate's bucket, a discount with a negative amount.
 */
function bucketsOf(parts: ReadonlyArray<{ rate: number; net: number; tax: number }>): WebshopVatBreakdownLine[] {
  const buckets = new Map<number, { net: number; tax: number }>()
  for (const part of parts) {
    const bucket = buckets.get(part.rate) ?? { net: 0, tax: 0 }
    bucket.net = roundOre(bucket.net + part.net)
    bucket.tax = roundOre(bucket.tax + part.tax)
    buckets.set(part.rate, bucket)
  }
  return Array.from(buckets.entries())
    .filter(([, { net, tax }]) => net !== 0 || tax !== 0)
    .map(([rate, { net, tax }]) => ({ rate, net, tax }))
    .sort((a, b) => b.rate - a.rate)
}

/**
 * The VAT of a row, from the buckets it states or from its lines. Null with
 * at least one problem reported when it cannot be read.
 */
function readVat(
  row: Pick<OrderIn, 'vat_breakdown' | 'lines'>,
  problem: (code: ImportProblemCode, field?: string) => void,
): VatReading | null {
  if (row.vat_breakdown && row.lines) {
    problem('vat_ambiguous')
    return null
  }
  const parts: Array<{ rate: number; net: number; tax: number; units: number; at: string }> = row.vat_breakdown
    ? row.vat_breakdown.map((bucket, i) => ({ ...bucket, units: 1, at: `vat_breakdown[${i}]` }))
    : (row.lines ?? []).map((line, i) => ({
        rate: line.vat_rate,
        net: line.net,
        tax: line.tax,
        units: Math.max(1, Math.ceil(line.quantity ?? 1)),
        at: `lines[${i}]`,
      }))
  if (parts.length === 0) {
    problem('vat_missing')
    return null
  }

  let readable = true
  for (const part of parts) {
    const rateField = row.vat_breakdown ? `${part.at}.rate` : `${part.at}.vat_rate`
    const amountsOk = isOreAmount(part.net) && isOreAmount(part.tax)
    if (!isOreAmount(part.net)) problem('amount_precision', `${part.at}.net`)
    if (!isOreAmount(part.tax)) problem('amount_precision', `${part.at}.tax`)
    if (!isRate(part.rate)) {
      problem('rate_invalid', rateField)
      readable = false
      continue
    }
    if (!amountsOk) {
      readable = false
      continue
    }
    if (part.rate === 0 && part.tax !== 0) {
      problem('tax_without_rate', `${part.at}.tax`)
      readable = false
    } else if (!vatFitsRate(part.net, part.tax, part.rate, part.units)) {
      problem('tax_rate_mismatch', `${part.at}.tax`)
      readable = false
    }
  }
  if (!readable) return null

  return {
    buckets: bucketsOf(parts),
    lineItems: (row.lines ?? []).map((line) => ({
      name: line.name,
      quantity: line.quantity ?? 1,
      total: line.net,
      total_tax: line.tax,
      vat_rate: line.vat_rate,
    })),
  }
}

/** The gross against its buckets, within the limit booking takes as öresavrundning (MAX_RESIDUAL_SEK). */
function sumsToTotal(total: number, buckets: readonly WebshopVatBreakdownLine[]): boolean {
  const covered = sumOre(buckets.flatMap((bucket) => [bucket.net, bucket.tax]))
  return roundOre(Math.abs(total - covered)) <= MAX_RESIDUAL_SEK
}

/** What the checks read out of an order, for the mapper. */
interface CheckedOrder {
  orderDate: string
  paidDate: string | null
  currency: string
  taxedCountry: string | null
  addressCountry: string | null
  vatNumber: string | null
  vat: VatReading
}

interface CheckedRefund {
  refundDate: string
  vat: VatReading
}

export interface CheckedImport {
  problems: ImportRowProblem[]
  /** By position in `orders` / `refunds`; undefined for a row with a problem. */
  orders: Array<CheckedOrder | undefined>
  refunds: Array<CheckedRefund | undefined>
}

/**
 * Check every row of a request on its own figures: ids, dates, amounts, VAT
 * and sums. Reads nothing: whether a refund's order is known is the import's
 * to ask (importWebshopOrders).
 */
export function checkImport(input: WebshopOrdersImportInput): CheckedImport {
  const problems: ImportRowProblem[] = []
  const orders: CheckedImport['orders'] = []
  const refunds: CheckedImport['refunds'] = []

  const seenOrders = new Set<string>()
  for (const [index, order] of (input.orders ?? []).entries()) {
    const before = problems.length
    const problem = (code: ImportProblemCode, field?: string) =>
      problems.push({ kind: 'order', index, source_id: order.order_id, code, ...(field ? { field } : {}) })

    if (seenOrders.has(order.order_id)) problem('duplicate_id', 'order_id')
    seenOrders.add(order.order_id)

    const orderDay = swedishDayOfImportDate(order.order_date)
    if (!orderDay.ok) problem(orderDay.code, 'order_date')

    let paidDate: string | null = null
    if (order.paid) {
      if (order.paid_date == null) {
        problem('paid_date_missing', 'paid_date')
      } else {
        const paidDay = swedishDayOfImportDate(order.paid_date)
        if (paidDay.ok) paidDate = paidDay.day
        else problem(paidDay.code, 'paid_date')
      }
    } else if (order.paid_date != null) {
      problem('paid_date_on_unpaid', 'paid_date')
    }

    const currency = order.currency.trim().toUpperCase()
    if (!/^[A-Z]{3}$/.test(currency)) problem('currency_invalid', 'currency')

    if (!isOreAmount(order.total)) problem('amount_precision', 'total')
    else if (!(order.total > 0)) problem('total_not_positive', 'total')

    if (order.refunded_total !== undefined) {
      if (!isOreAmount(order.refunded_total)) problem('amount_precision', 'refunded_total')
      else if (order.refunded_total < 0) problem('refunded_total_negative', 'refunded_total')
    }

    const taxedCountry = order.taxed_country === null ? null : countryCodeOf(order.taxed_country)
    if (order.taxed_country !== null && taxedCountry === null) problem('country_invalid', 'taxed_country')

    const statedAddressCountry = order.customer?.address?.country?.trim() || null
    const addressCountry = statedAddressCountry === null ? null : countryCodeOf(statedAddressCountry)
    if (statedAddressCountry !== null && addressCountry === null) problem('country_invalid', 'customer.address.country')

    const statedVatNumber = order.customer?.vat_number?.trim() || null
    const vatNumber = statedVatNumber === null ? null : viesVatNumberOf(statedVatNumber)
    if (statedVatNumber !== null && vatNumber === null) problem('vat_number_invalid', 'customer.vat_number')

    const vat = readVat(order, problem)
    if (vat && isOreAmount(order.total) && !sumsToTotal(order.total, vat.buckets)) problem('sum_mismatch', 'total')

    orders.push(
      problems.length === before && orderDay.ok && vat
        ? { orderDate: orderDay.day, paidDate, currency, taxedCountry, addressCountry, vatNumber, vat }
        : undefined,
    )
  }

  const seenRefunds = new Set<string>()
  for (const [index, refund] of (input.refunds ?? []).entries()) {
    const before = problems.length
    const problem = (code: ImportProblemCode, field?: string) =>
      problems.push({ kind: 'refund', index, source_id: refund.refund_id, code, ...(field ? { field } : {}) })

    if (seenRefunds.has(refund.refund_id)) problem('duplicate_id', 'refund_id')
    seenRefunds.add(refund.refund_id)

    const refundDay = swedishDayOfImportDate(refund.refund_date)
    if (!refundDay.ok) problem(refundDay.code, 'refund_date')

    if (!isOreAmount(refund.total)) problem('amount_precision', 'total')
    else if (!(refund.total > 0)) problem('total_not_positive', 'total')

    const vat = readVat(refund, problem)
    if (vat && isOreAmount(refund.total) && !sumsToTotal(refund.total, vat.buckets)) problem('sum_mismatch', 'total')

    refunds.push(problems.length === before && refundDay.ok && vat ? { refundDate: refundDay.day, vat } : undefined)
  }

  return { problems, orders, refunds }
}

// ---------------------------------------------------------------------------
// The mapping
// ---------------------------------------------------------------------------

/** What a refund row takes from the order it refunds, as the store syncs do. */
export interface RefundParent {
  order_number: string
  currency: string
  customer_country: string | null
  customer_country_taxed: boolean
  ships_nothing: boolean
  payment_method: string | null
  payment_method_title: string | null
  customer_name: string | null
  customer_company: string | null
  customer_email: string | null
  customer_orgnr: string | null
}

/** One row of the request beside the row it is stored as. */
export interface MappedImportRow {
  kind: 'order' | 'refund'
  index: number
  /** The row's order_id or refund_id. */
  source_id: string
  row: WebshopOrderUpsert
}

const blankAsNull = (value: string | null | undefined): string | null => value?.trim() || null

function mapOrder(input: WebshopOrdersImportInput, order: OrderIn, checked: CheckedOrder): WebshopOrderUpsert {
  const address = order.customer?.address
  return {
    platform: API_PLATFORM,
    store_scope: input.store_key,
    store_label: input.store_label ?? input.source ?? null,
    connection_id: null,
    row_type: 'order',
    parent_external_id: null,
    external_id: apiOrderExternalId(input.store_key, order.order_id),
    platform_order_id: order.order_id,
    order_number: order.order_number,
    status: order.status === 'cancelled' ? WEBSHOP_ORDER_CANCELLED_STATUS : order.paid ? 'paid' : 'unpaid',
    is_paid: order.paid,
    order_date: checked.orderDate,
    paid_date: checked.paidDate,
    currency: checked.currency,
    total: order.total,
    total_tax: sumOre(checked.vat.buckets.map((bucket) => bucket.tax)),
    vat_breakdown: checked.vat.buckets,
    line_items: checked.vat.lineItems,
    customer_name: blankAsNull(order.customer?.name),
    customer_company: blankAsNull(order.customer?.company),
    customer_email: blankAsNull(order.customer?.email),
    customer_orgnr: blankAsNull(order.customer?.org_number),
    // The sender states the country the sale is taxed in; no address is read for it.
    customer_country: checked.taxedCountry,
    customer_country_taxed: true,
    customer_address_country: checked.addressCountry,
    customer_address_line1: blankAsNull(address?.line1),
    customer_address_line2: blankAsNull(address?.line2),
    customer_postal_code: blankAsNull(address?.postal_code),
    customer_city: blankAsNull(address?.city),
    customer_vat_number: checked.vatNumber,
    ships_nothing: order.ships_nothing === true,
    payment_method: order.payment_method,
    payment_method_title: order.payment_method_title ?? null,
    gateway_reference: order.gateway_reference ?? null,
    refunded_total: order.refunded_total ?? 0,
  }
}

/**
 * A refund as its negative row: the total and the VAT negative like the
 * money, the buckets as the amounts refunded, which booking reverses
 * (buildOrderBooking), dated the day the money went back. It takes its
 * order's number, currency, country, payment method and buyer, and no lines.
 */
function mapRefund(
  input: WebshopOrdersImportInput,
  refund: RefundIn,
  checked: CheckedRefund,
  parent: RefundParent,
): WebshopOrderUpsert {
  return {
    platform: API_PLATFORM,
    store_scope: input.store_key,
    store_label: input.store_label ?? input.source ?? null,
    connection_id: null,
    row_type: 'refund',
    parent_external_id: apiOrderExternalId(input.store_key, refund.order_id),
    external_id: apiRefundExternalId(input.store_key, refund.refund_id),
    platform_order_id: refund.refund_id,
    order_number: parent.order_number,
    status: 'refund',
    is_paid: true,
    order_date: checked.refundDate,
    paid_date: checked.refundDate,
    currency: parent.currency.toUpperCase(),
    total: -refund.total,
    total_tax: -sumOre(checked.vat.buckets.map((bucket) => bucket.tax)),
    vat_breakdown: checked.vat.buckets,
    line_items: [],
    customer_name: parent.customer_name,
    customer_company: parent.customer_company,
    customer_email: parent.customer_email,
    customer_orgnr: parent.customer_orgnr,
    customer_country: parent.customer_country,
    customer_country_taxed: parent.customer_country_taxed,
    ships_nothing: parent.ships_nothing,
    payment_method: parent.payment_method,
    payment_method_title: parent.payment_method_title,
    gateway_reference: null,
    refunded_total: 0,
  }
}

/**
 * The rows a checked request is stored as. `storedParents` holds the orders
 * of earlier calls that this request's refunds name, by order_id; an order in
 * the request itself wins over its stored copy. A refund whose order is in
 * neither is reported (refund_parent_unknown) and gets no row.
 */
export function mapImport(
  input: WebshopOrdersImportInput,
  checked: CheckedImport,
  storedParents: ReadonlyMap<string, RefundParent>,
): { rows: MappedImportRow[]; problems: ImportRowProblem[] } {
  const rows: MappedImportRow[] = []
  const problems: ImportRowProblem[] = []
  const sentParents = new Map<string, RefundParent>()

  for (const [index, order] of (input.orders ?? []).entries()) {
    const read = checked.orders[index]
    if (!read) continue
    const row = mapOrder(input, order, read)
    rows.push({ kind: 'order', index, source_id: order.order_id, row })
    sentParents.set(order.order_id, {
      order_number: row.order_number,
      currency: row.currency,
      customer_country: row.customer_country,
      customer_country_taxed: row.customer_country_taxed === true,
      ships_nothing: row.ships_nothing === true,
      payment_method: row.payment_method,
      payment_method_title: row.payment_method_title,
      customer_name: row.customer_name,
      customer_company: row.customer_company,
      customer_email: row.customer_email,
      customer_orgnr: row.customer_orgnr,
    })
  }

  const sentOrderIds = new Set((input.orders ?? []).map((order) => order.order_id))
  for (const [index, refund] of (input.refunds ?? []).entries()) {
    const parent = sentParents.get(refund.order_id) ?? storedParents.get(refund.order_id)
    if (!parent) {
      // An order of this request that failed its own checks is reported there.
      if (!sentOrderIds.has(refund.order_id)) {
        problems.push({ kind: 'refund', index, source_id: refund.refund_id, code: 'refund_parent_unknown', field: 'order_id' })
      }
      continue
    }
    const read = checked.refunds[index]
    if (!read) continue
    rows.push({ kind: 'refund', index, source_id: refund.refund_id, row: mapRefund(input, refund, read, parent) })
  }

  return { rows, problems }
}

// ---------------------------------------------------------------------------
// The import
// ---------------------------------------------------------------------------

export type WebshopOrdersImportOutcome = 'inserted' | 'updated' | 'unchanged' | 'frozen' | 'held_elsewhere'

export type WebshopOrdersImportRowWarning = 'foreign_country_without_rules' | 'fx_unresolved'

export interface WebshopOrdersImportRow {
  kind: 'order' | 'refund'
  index: number
  /** The row's order_id or refund_id, as sent. */
  source_id: string
  external_id: string
  outcome: WebshopOrdersImportOutcome
  /** The stored row; null for a held row and for a row a dry run would insert. */
  webshop_order_id: string | null
  /** frozen rows: whether the figures sent differ from the ones the row was booked with. */
  remote_changed_after_freeze?: boolean
  warnings?: WebshopOrdersImportRowWarning[]
}

export interface WebshopOrdersImportResult {
  store_key: string
  inserted: number
  updated: number
  unchanged: number
  frozen: number
  held_elsewhere: number
  rows: WebshopOrdersImportRow[]
}

const WARNING_TEXT: Record<WebshopOrdersImportRowWarning, { sv: string; en: string }> = {
  foreign_country_without_rules: {
    sv: 'Minst en order beskattas i ett land utanför Sverige som butiken inte har valt konton för. En sådan order föreslås på de svenska kontona: välj butikens konton per land under Import och flytt > Ordrar via API innan ordrarna bokförs.',
    en: 'At least one order is taxed in a country outside Sweden that the store has chosen no accounts for. Such an order is suggested on the Swedish accounts: choose the store\'s accounts per country under Import and migration > Orders over the API before the orders are booked.',
  },
  fx_unresolved: {
    sv: 'Minst en order saknar växelkurs för sin valuta och dag och kan inte bokföras förrän kursen finns. Skicka ordern igen senare, så hämtas kursen på nytt.',
    en: 'At least one order has no exchange rate for its currency and day and cannot be booked until there is one. Send the order again later and the rate is fetched again.',
  },
}

/** Row problems one answer lists; the rest are counted (details.more). */
const MAX_PROBLEMS_LISTED = 100

type Failure = Extract<OperationOutcome<never>, { ok: false }>

function invalidRows(problems: ImportRowProblem[]): Failure {
  const sorted = [...problems].sort((a, b) => (a.kind === b.kind ? a.index - b.index : a.kind === 'order' ? -1 : 1))
  return {
    ok: false,
    code: 'WEBSHOP_ORDERS_IMPORT_INVALID',
    details: {
      rows: sorted.slice(0, MAX_PROBLEMS_LISTED),
      ...(sorted.length > MAX_PROBLEMS_LISTED ? { more: sorted.length - MAX_PROBLEMS_LISTED } : {}),
    },
  }
}

type ReadFailure = { ok: false; error: { message: string } }

/** The store's orders of earlier calls among `orderIds`, by order_id. */
async function readStoredParents(
  supabase: SupabaseClient,
  companyId: string,
  storeKey: string,
  orderIds: readonly string[],
): Promise<{ ok: true; parents: Map<string, RefundParent> } | ReadFailure> {
  const parents = new Map<string, RefundParent>()
  const externalIds = orderIds.map((orderId) => apiOrderExternalId(storeKey, orderId))
  for (const slice of chunk(externalIds, KEYS_PER_READ)) {
    const { data, error } = await supabase
      .from('webshop_orders')
      .select(
        'platform_order_id, order_number, currency, customer_country, customer_country_taxed, ships_nothing, payment_method, payment_method_title, customer_name, customer_company, customer_email, customer_orgnr',
      )
      .eq('company_id', companyId)
      .eq('platform', API_PLATFORM)
      .eq('store_scope', storeKey)
      .eq('row_type', 'order')
      .in('external_id', slice)
    if (error) return { ok: false, error }
    for (const { platform_order_id, ...parent } of (data ?? []) as Array<RefundParent & { platform_order_id: string }>) {
      parents.set(platform_order_id, {
        ...parent,
        customer_country_taxed: parent.customer_country_taxed === true,
        ships_nothing: parent.ships_nothing === true,
      })
    }
  }
  return { ok: true, parents }
}

/** The order numbers among `orderNumbers` that a row of a platform with its own integration holds. */
async function readOrderNumbersHeldElsewhere(
  supabase: SupabaseClient,
  companyId: string,
  orderNumbers: readonly string[],
): Promise<{ ok: true; held: Set<string> } | ReadFailure> {
  const held = new Set<string>()
  for (const slice of chunk(orderNumbers, KEYS_PER_READ)) {
    const { data, error } = await supabase
      .from('webshop_orders')
      .select('order_number')
      .eq('company_id', companyId)
      .in('platform', [...STORE_INTEGRATION_PLATFORMS])
      .in('order_number', slice)
    if (error) return { ok: false, error }
    for (const row of (data ?? []) as Array<{ order_number: string }>) held.add(row.order_number)
  }
  return { ok: true, held }
}

/**
 * upsertWebshopOrders() over the rows, ROWS_PER_WRITE at a time: every order
 * before any refund, so a refund finds the order it was sent with. Stops at
 * the first slice that fails; the rows of the slices before it are stored.
 */
async function writeRows(
  supabase: SupabaseClient,
  companyId: string,
  userId: string,
  rows: readonly WebshopOrderUpsert[],
  dryRun: boolean,
): Promise<{ rows: WebshopOrderRowOutcome[]; errors: number; firstError?: { message: string; code?: string | null } }> {
  const answered: WebshopOrderRowOutcome[] = []
  const ordered = [...rows.filter((row) => row.row_type === 'order'), ...rows.filter((row) => row.row_type === 'refund')]
  for (const slice of chunk(ordered, ROWS_PER_WRITE)) {
    const written = await upsertWebshopOrders(supabase, companyId, userId, slice, { dryRun })
    answered.push(...(written.rows ?? []))
    if (written.errors > 0) return { rows: answered, errors: written.errors, firstError: written.firstError }
  }
  return { rows: answered, errors: 0 }
}

/** Whether booking would put a bucket of this row on the Swedish accounts although it is taxed abroad. */
function bookedSwedishAbroad(row: WebshopOrderUpsert, rules: readonly WebshopCountryAccountRule[]): boolean {
  const routing = routeOrderBuckets(row, row.vat_breakdown, rules)
  return routing.country !== null && routing.unroutedRates.length > 0
}

/**
 * Store a request's orders and refunds as rows of the Orders page, or with
 * `dryRun` say what storing them would do. All or nothing on the checks: one
 * row with a problem refuses the request (WEBSHOP_ORDERS_IMPORT_INVALID,
 * details.rows: kind, index, source_id, code, field) before anything is
 * written. Then, per row:
 *
 * - an order number a WooCommerce or Shopify row of the company already holds
 *   is not written (held_elsewhere), and neither are its refunds;
 * - a row that is booked, invoiced or marked by hand keeps its figures
 *   (frozen) and is flagged when the ones sent differ;
 * - every other row is inserted, updated or found unchanged by its key, so
 *   the same request sent again changes nothing.
 *
 * The write is upsertWebshopOrders(), a few rows at a time and not one
 * transaction: a failed write answers WEBSHOP_ORDERS_IMPORT_FAILED with some
 * rows stored, and the same request sent again stores the rest.
 */
export async function importWebshopOrders(
  ctx: Pick<OperationContext, 'supabase' | 'companyId' | 'userId' | 'log'>,
  input: WebshopOrdersImportInput,
  { dryRun }: { dryRun: boolean },
): Promise<OperationOutcome<WebshopOrdersImportResult>> {
  const { supabase, companyId, userId, log } = ctx
  const orders = input.orders ?? []
  const refunds = input.refunds ?? []
  const received = orders.length + refunds.length
  if (received === 0) {
    return { ok: false, code: 'WEBSHOP_ORDERS_IMPORT_INVALID', details: { problem: 'no_rows', rows: [] } }
  }
  if (received > WEBSHOP_IMPORT_MAX_ROWS) {
    return {
      ok: false,
      code: 'WEBSHOP_ORDERS_IMPORT_INVALID',
      details: { problem: 'too_many_rows', max_rows: WEBSHOP_IMPORT_MAX_ROWS, received, rows: [] },
    }
  }

  const failed = (step: string, error: unknown): Failure => {
    log.error('webshop orders import failed', { step, store_key: input.store_key, error })
    return { ok: false, code: 'WEBSHOP_ORDERS_IMPORT_FAILED' }
  }

  const checked = checkImport(input)

  // The orders of earlier calls that this request's refunds name.
  const sentOrderIds = new Set(orders.map((order) => order.order_id))
  const earlierOrderIds = Array.from(
    new Set(refunds.map((refund) => refund.order_id).filter((orderId) => !sentOrderIds.has(orderId))),
  )
  const stored = await readStoredParents(supabase, companyId, input.store_key, earlierOrderIds)
  if (!stored.ok) return failed('read_parents', stored.error)

  const mapped = mapImport(input, checked, stored.parents)
  const problems = [...checked.problems, ...mapped.problems]
  if (problems.length > 0) return invalidRows(problems)

  const elsewhere = await readOrderNumbersHeldElsewhere(
    supabase,
    companyId,
    Array.from(new Set(mapped.rows.map(({ row }) => row.order_number))),
  )
  if (!elsewhere.ok) return failed('read_held', elsewhere.error)
  const toWrite = mapped.rows.filter(({ row }) => !elsewhere.held.has(row.order_number))

  // The store's country rules, for the warning about orders taxed abroad.
  const { data: settings, error: settingsError } = await supabase
    .from('webshop_store_settings')
    .select('country_account_rules')
    .eq('company_id', companyId)
    .eq('platform', API_PLATFORM)
    .eq('store_scope', input.store_key)
    .maybeSingle()
  if (settingsError) return failed('read_settings', settingsError)
  const rules = (settings as { country_account_rules: WebshopCountryAccountRule[] | null } | null)?.country_account_rules ?? []

  const written = await writeRows(supabase, companyId, userId, toWrite.map(({ row }) => row), dryRun)
  if (written.errors > 0) return failed('write', written.firstError)
  const writtenByExternalId = new Map<string, WebshopOrderRowOutcome>(written.rows.map((row) => [row.external_id, row]))

  const result: WebshopOrdersImportResult = {
    store_key: input.store_key,
    inserted: 0,
    updated: 0,
    unchanged: 0,
    frozen: 0,
    held_elsewhere: 0,
    rows: [],
  }
  const warned = new Set<WebshopOrdersImportRowWarning>()
  for (const { kind, index, source_id, row } of mapped.rows) {
    if (elsewhere.held.has(row.order_number)) {
      result.held_elsewhere += 1
      result.rows.push({ kind, index, source_id, external_id: row.external_id, outcome: 'held_elsewhere', webshop_order_id: null })
      continue
    }
    const answer = writtenByExternalId.get(row.external_id)
    // Every row handed to the write is answered unless the write failed, which returned above.
    if (!answer) return failed('write_answer', { message: `no answer for ${row.external_id}` })
    result[answer.outcome] += 1
    const warnings: WebshopOrdersImportRowWarning[] = []
    // A frozen row is booked already: nothing about booking it is left to say.
    if (answer.outcome !== 'frozen') {
      if (bookedSwedishAbroad(row, rules)) warnings.push('foreign_country_without_rules')
      if (answer.fx_unresolved === true) warnings.push('fx_unresolved')
    }
    for (const warning of warnings) warned.add(warning)
    result.rows.push({
      kind,
      index,
      source_id,
      external_id: row.external_id,
      outcome: answer.outcome,
      webshop_order_id: answer.id,
      ...(answer.outcome === 'frozen' ? { remote_changed_after_freeze: answer.remote_changed_after_freeze === true } : {}),
      ...(warnings.length > 0 ? { warnings } : {}),
    })
  }

  if (dryRun) return { ok: true, dryRun: true, preview: { ...result } }

  log.info('webshop orders imported', {
    store_key: input.store_key,
    source: input.source ?? null,
    inserted: result.inserted,
    updated: result.updated,
    unchanged: result.unchanged,
    frozen: result.frozen,
    held_elsewhere: result.held_elsewhere,
  })
  const warnings: OperationWarning[] = Array.from(warned, (code) => ({
    code,
    message_sv: WARNING_TEXT[code].sv,
    message_en: WARNING_TEXT[code].en,
  }))
  return { ok: true, data: result, ...(warnings.length > 0 ? { warnings } : {}) }
}
