/**
 * Webshop orders (Shopify, WooCommerce, Nyehandel, Zettle, and stores whose own system
 * sends them over the API): the order and refund rows, sending a store's
 * rows, one order with the booking the dialog would prefill, booking one
 * order with the caller's own lines, booking a day and payment method as one
 * verifikat with the server's lines, and the OSS underlag the booked orders
 * add up to. Rules live in lib/webshop-orders/; the dashboard's booking route
 * calls the same bookWebshopOrder(), so a booking from an agent gets the
 * order link and the orderunderlag exactly like one from the Orders page.
 */
import { z } from 'zod'
import {
  BookWebshopOrderSchema,
  CreateInvoiceFromWebshopOrderSchema,
  OssUnderlagQuerySchema,
  WebshopPlatformSchema,
} from '@/lib/api/schemas'
import { scopeSatisfied } from '@/lib/auth/scope-catalog'
import { isoDateSchema } from '@/lib/invariants/zod'
import { WEBSHOP_IMPORT_MAX_ROWS, WebshopOrdersImportSchema, importWebshopOrders } from '@/lib/webshop-orders/api-import'
import { buildOrderBookingLines } from '@/lib/webshop-orders/booking-lines'
import { webshopOrderBookingStatus } from '@/lib/webshop-orders/booking-status'
import type { WebshopOrder } from '@/types'
import { defineOperation } from './types'
import { stagedTitle } from '@/lib/pending-operations/staged-title'

// Loaded on first use: the booking pulls in the engine and the PDF renderer,
// which the registry's importers do not otherwise need.
const service = () => import('@/lib/webshop-orders/service')
const ossUnderlag = () => import('@/lib/webshop-orders/oss-underlag')
const bookDay = () => import('@/lib/webshop-orders/book-day')
const createInvoice = () => import('@/lib/invoices/create-from-webshop-order')

const META = { request_id: 'req_…', api_version: '2026-05-12' }

const WEBSHOP_ORDER_ID = z
  .string()
  .uuid()
  .describe('The order row id, from gnubok_list_webshop_orders (GET /webshop-orders).')

const BOOKING_STATUSES = [
  'booked',
  'marked_booked',
  'voided',
  'invoiced',
  'hidden',
  'in_transactions',
  'cancelled',
  'unpaid',
  'to_book',
] as const

const VatBucket = z.object({ rate: z.number(), net: z.number(), tax: z.number() })
const LineItem = z.object({
  name: z.string(),
  quantity: z.number(),
  total: z.number(),
  total_tax: z.number(),
  vat_rate: z.number().nullable(),
})
const Warning = z.object({ code: z.string(), message_sv: z.string(), message_en: z.string() })
const SuggestedLine = z.object({
  account_number: z.string(),
  debit_amount: z.number(),
  credit_amount: z.number(),
  line_description: z.string().optional(),
  currency: z.string().optional(),
  amount_in_currency: z.number().optional(),
  exchange_rate: z.number().optional(),
})

const OrderSummary = z.object({
  webshop_order_id: z.string().uuid(),
  platform: WebshopPlatformSchema,
  store_scope: z.string(),
  store_label: z.string().nullable(),
  row_type: z.enum(['order', 'refund']),
  parent_webshop_order_id: z.string().uuid().nullable(),
  order_number: z.string(),
  platform_status: z.string(),
  is_paid: z.boolean(),
  order_date: z.string(),
  paid_date: z.string().nullable(),
  currency: z.string(),
  total: z.number(),
  total_tax: z.number(),
  total_sek: z.number().nullable(),
  exchange_rate: z.number().nullable(),
  vat_breakdown: z.array(VatBucket),
  customer_country: z.string().nullable(),
  customer_name: z.string().nullable(),
  customer_company: z.string().nullable(),
  payment_method: z.string().nullable(),
  payment_method_title: z.string().nullable(),
  refunded_total: z.number(),
  booking_status: z.enum(BOOKING_STATUSES),
  journal_entry_id: z.string().uuid().nullable(),
  invoice_id: z.string().uuid().nullable(),
  manually_booked_journal_entry_id: z.string().uuid().nullable(),
  remote_changed_after_freeze: z.boolean(),
})

/** `released`: a storno released the order from the verifikat it names (isWebshopBookingReleased). */
function orderOut(order: WebshopOrder, released: boolean): z.infer<typeof OrderSummary> {
  return {
    webshop_order_id: order.id,
    platform: order.platform,
    store_scope: order.store_scope,
    store_label: order.store_label,
    row_type: order.row_type,
    parent_webshop_order_id: order.parent_order_id,
    order_number: order.order_number,
    platform_status: order.status,
    is_paid: order.is_paid,
    order_date: order.order_date,
    paid_date: order.paid_date,
    currency: order.currency,
    total: order.total,
    total_tax: order.total_tax,
    total_sek: order.total_sek,
    exchange_rate: order.exchange_rate,
    vat_breakdown: order.vat_breakdown,
    customer_country: order.customer_country,
    customer_name: order.customer_name,
    customer_company: order.customer_company,
    payment_method: order.payment_method,
    payment_method_title: order.payment_method_title,
    refunded_total: order.refunded_total,
    booking_status: webshopOrderBookingStatus(order, { released }),
    journal_entry_id: order.journal_entry_id,
    invoice_id: order.invoice_id,
    manually_booked_journal_entry_id: order.manually_booked_journal_entry_id,
    remote_changed_after_freeze: order.remote_changed_after_freeze,
  }
}

const COUNTRY_PITFALL =
  'customer_country is ISO 3166-1 alpha-2, the country the sale is taxed in. Shopify, WooCommerce and Nyehandel store the shipping (destination) country, or the billing country when nothing on the order ships (Shopify: digital products, services; Nyehandel: digital lines only; WooCommerce: an order without a shipping line). It is null for a local pickup or when a Shopify store withholds addresses. A WooCommerce row synced before the sync read the shipping address holds the billing country until the order is fetched again. A row sent over the API (platform api) holds the taxed_country its sender stated.'

const EXAMPLE_ORDER = {
  webshop_order_id: '3f2a…',
  platform: 'shopify',
  store_scope: 'exempel.myshopify.com',
  store_label: 'Exempelbutiken',
  row_type: 'order' as const,
  parent_webshop_order_id: null,
  order_number: '#1042',
  platform_status: 'paid',
  is_paid: true,
  order_date: '2026-10-14',
  paid_date: '2026-10-14',
  currency: 'SEK',
  total: 1250,
  total_tax: 250,
  total_sek: 1250,
  exchange_rate: 1,
  vat_breakdown: [{ rate: 25, net: 1000, tax: 250 }],
  customer_country: 'DK',
  customer_name: null,
  customer_company: null,
  payment_method: 'shopify_payments',
  payment_method_title: 'shopify_payments',
  refunded_total: 0,
  booking_status: 'to_book',
  journal_entry_id: null,
  invoice_id: null,
  manually_booked_journal_entry_id: null,
  remote_changed_after_freeze: false,
}

// The example's suggestion, built by the dialog's own prefill so the docs
// cannot drift from what GET /webshop-orders/{orderId} answers.
const EXAMPLE_LINES = buildOrderBookingLines({ order: EXAMPLE_ORDER })

// ---------------------------------------------------------------------------
// List
// ---------------------------------------------------------------------------

export const webshopOrdersList = defineOperation({
  id: 'webshop-orders.list',
  kind: 'read',
  scope: 'transactions:read',
  risk: 'low',
  reversible: false,
  docs: {
    summary: 'The order and refund rows synced from the company\'s webshops, newest first.',
    description:
      'Lists the rows the Shopify, WooCommerce, Nyehandel and Zettle syncs store, and the ones sent with PUT /webshop-orders (platform api): one per paid order and one per refund (a negative row under its order), with amounts, the VAT split per rate, the country, the payment method and where each row stands (booking_status: to_book, booked, marked_booked, voided, invoiced, hidden, in_transactions, cancelled, unpaid). Filter by booked or unbooked, platform, row type, order date and country. Paginated with limit and offset; total is the full count. Read-only.',
    useWhen: 'To find the orders to book, or to see which orders a period holds per country.',
    doNotUseFor: 'One order with its line items and suggested booking (GET /webshop-orders/{orderId}).',
    pitfalls: [
      COUNTRY_PITFALL,
      'booked=unbooked also returns unpaid, invoiced and cancelled rows. A to_book row can be booked. A cancelled row (the store cancelled the order, platform_status cancelled) with refunded_total 0 is left out of the day booking and books only one at a time, when the customer paid and kept no refund; otherwise a person voids it on the Orders page.',
      'voided: marked makulerad on the Orders page after the store cancelled the order. Nothing is booked, and booked=booked leaves it out.',
      'hidden: a person hid the open row on the Orders page (Dölj, for a test order or one that is never booked), or its store sets the payment method to Bokförs inte här (the orders are booked some other way, such as a till\'s daily report), which hides new rows as they arrive but never a refund of an order booked or invoiced here. Nothing is booked or marked; booked=unbooked and the day booking leave it out, and booking it is refused (WEBSHOP_ORDER_HIDDEN) until a person shows it again there.',
      'An order whose verifikat a storno reversed (no rättelse in its place) reads as never booked (booking_status to_book, or cancelled when the store cancelled it) and unbooked while journal_entry_id still names the reversed verifikat; booking it again moves journal_entry_id to the new verifikat, which lands in the reversed one\'s series and fiscal year.',
    ],
    example: { request: { booked: 'unbooked', country: 'DK' }, response: { data: { orders: [EXAMPLE_ORDER], total: 1 }, meta: META } },
  },
  input: z.object({
    booked: z.enum(['booked', 'unbooked']).optional().describe('booked: booked here or marked as booked outside; unbooked: neither booked nor marked, and not hidden. A voided or hidden row is in neither.'),
    platform: WebshopPlatformSchema.optional().describe('api: the rows sent with PUT /webshop-orders.'),
    row_type: z.enum(['order', 'refund']).optional(),
    from: isoDateSchema.optional().describe('First order date, inclusive.'),
    to: isoDateSchema.optional().describe('Last order date, inclusive.'),
    country: z
      .string()
      .regex(/^[A-Za-z]{2}$/, 'Landskoden ska vara två bokstäver (ISO 3166-1), t.ex. DK')
      .optional()
      .describe('ISO 3166-1 alpha-2 country, e.g. DK.'),
    limit: z.coerce.number().int().min(1).max(200).optional().describe('Rows per page, default 50.'),
    offset: z.coerce.number().int().min(0).optional(),
  }),
  output: z.object({ orders: z.array(OrderSummary), total: z.number() }),
  errorCodes: ['WEBSHOP_ORDER_READ_FAILED'],
  http: { method: 'GET', path: '/api/v1/companies/:companyId/webshop-orders' },
  mcp: {
    name: 'gnubok_list_webshop_orders',
    title: 'List Webshop Orders (Shopify, WooCommerce)',
    description:
      'Synced webshop order and refund rows (Shopify, WooCommerce, Nyehandel, Zettle): amounts, VAT per rate, country (destination where known), payment method and booking status. Filter by booked/unbooked, platform, date and country.',
    // The words an agent searched for synced shop orders and found nothing
    // (crm#1931) are here too: keywords are matched, never listed.
    keywords: [
      'webshop', 'webbutik', 'webbshop', 'nätbutik', 'e-handel', 'e-commerce', 'ecommerce', 'online store',
      'order', 'ordrar', 'butiksorder', 'ordernummer', 'order number', 'synkade ordrar',
      'shopify', 'woocommerce', 'nyehandel', 'zettle', 'kustom', 'oss', 'leveransland',
    ],
  },
  run: async (ctx, input) => {
    const outcome = await (await service()).listWebshopOrders(ctx, input)
    if (!outcome.ok || outcome.dryRun) return outcome
    const released = new Set(outcome.data.releasedEntryIds)
    return {
      ok: true,
      data: {
        orders: outcome.data.orders.map((order) =>
          orderOut(order, !!order.journal_entry_id && released.has(order.journal_entry_id)),
        ),
        total: outcome.data.total,
      },
    }
  },
})

// ---------------------------------------------------------------------------
// Get
// ---------------------------------------------------------------------------

export const webshopOrdersGet = defineOperation({
  id: 'webshop-orders.get',
  kind: 'read',
  scope: 'transactions:read',
  risk: 'low',
  reversible: false,
  docs: {
    summary: 'One webshop order row with its line items and the booking the Orders page would prefill.',
    description:
      'Everything GET /webshop-orders returns for the row plus its line items and suggestion: the entry date (paid date, else order date), the open fiscal period covering it, the description, the payment account from the store\'s payment-method mapping (1686 when unmapped), and balanced lines with revenue and VAT per rate: on the store\'s accounts for the order\'s destination country when the store has set them, otherwise on the Swedish accounts. warnings lists what the suggestion cannot know, e.g. a country outside Sweden that no store rule covers. A difference above öre rounding between the total and the VAT per rate is never put on 3740: with one VAT rate it is booked at that rate (e.g. shipping without its own tax line), otherwise it is left out, the lines do not balance and warnings has vat_breakdown_gap. Read-only.',
    useWhen: 'Before booking an order, to start from the dialog\'s lines and change the accounts that the country or VAT rate calls for.',
    doNotUseFor: 'Listing orders (GET /webshop-orders) or booking (POST /webshop-orders/{orderId}/book).',
    pitfalls: [
      COUNTRY_PITFALL,
      'For a Shopify, WooCommerce or Nyehandel order shipped outside Sweden the suggested lines use the store\'s accounts for that country and VAT rate when the store has set them (Settings > Sources, the store\'s panel), e.g. 3106/2670 for OSS; an order shipped to Sweden uses the store\'s own sales account for Sweden when it has set one. Otherwise they use Swedish accounts (3001-3004, 2611-2631): for an OSS, export or VOEC sale choose the accounts yourself. The account choice is the caller\'s.',
      'suggestion.lines is null while a non-SEK order has no exchange rate; booking resolves the rate once more and refuses with WEBSHOP_ORDER_FX_UNRESOLVED if it still cannot.',
    ],
    example: {
      response: {
        data: {
          ...EXAMPLE_ORDER,
          line_items: [{ name: 'Skidglasögon', quantity: 1, total: 1000, total_tax: 250, vat_rate: 25 }],
          suggestion: {
            entry_date: '2026-10-14',
            fiscal_period_id: 'a8f1…',
            description: 'Order #1042 (shopify_payments)',
            payment_account: EXAMPLE_LINES[0].account_number,
            payment_account_mapped: false,
            lines: EXAMPLE_LINES,
          },
          warnings: [{ code: 'country_outside_sweden', message_sv: 'Ordern har ett land utanför Sverige…', message_en: 'The order has a country outside Sweden…' }],
        },
        meta: META,
      },
    },
  },
  input: z.object({ webshop_order_id: WEBSHOP_ORDER_ID }),
  output: OrderSummary.extend({
    line_items: z.array(LineItem),
    suggestion: z.object({
      entry_date: z.string(),
      fiscal_period_id: z.string().uuid().nullable(),
      description: z.string(),
      payment_account: z.string(),
      payment_account_mapped: z.boolean(),
      lines: z.array(SuggestedLine).nullable(),
    }),
    warnings: z.array(Warning),
  }),
  errorCodes: ['WEBSHOP_ORDER_NOT_FOUND', 'WEBSHOP_ORDER_READ_FAILED'],
  http: {
    method: 'GET',
    path: '/api/v1/companies/:companyId/webshop-orders/:orderId',
    pathParams: { orderId: 'webshop_order_id' },
  },
  mcp: {
    name: 'gnubok_get_webshop_order',
    title: 'Get Webshop Order',
    description:
      'One webshop order: line items, VAT per rate, country (destination where known), and the booking the Orders page would prefill (date, period, lines on Swedish accounts) with warnings, e.g. a country outside Sweden, or vat_breakdown_gap for a gap no single VAT rate fits.',
    keywords: [
      'webshop', 'webbshop', 'order', 'orderrader', 'orderdetaljer', 'order details', 'orderunderlag', 'ordernummer',
      'shopify', 'woocommerce', 'kontering order', 'oss', 'voec', 'leveransland',
    ],
  },
  run: async (ctx, input) => {
    const outcome = await (await service()).getWebshopOrder(ctx, input)
    if (!outcome.ok || outcome.dryRun) return outcome
    const { order, released, suggestion, warnings } = outcome.data
    return {
      ok: true,
      data: {
        ...orderOut(order, released),
        line_items: order.line_items,
        suggestion: {
          ...suggestion,
          lines: suggestion.lines?.map((l) => ({
            account_number: l.account_number,
            debit_amount: l.debit_amount,
            credit_amount: l.credit_amount,
            ...(l.line_description ? { line_description: l.line_description } : {}),
            ...(l.currency ? { currency: l.currency } : {}),
            ...(l.amount_in_currency !== undefined ? { amount_in_currency: l.amount_in_currency } : {}),
            ...(l.exchange_rate !== undefined ? { exchange_rate: l.exchange_rate } : {}),
          })) ?? null,
        },
        warnings,
      },
    }
  },
})

// ---------------------------------------------------------------------------
// Import (orders and refunds sent by the store's own system)
// ---------------------------------------------------------------------------

const ImportRow = z.object({
  kind: z.enum(['order', 'refund']),
  index: z.number().int().describe('The row\'s position in orders or refunds, from 0.'),
  source_id: z.string().describe('Its order_id or refund_id, as sent.'),
  external_id: z.string().describe('The key the row is stored under: api_{store_key}_order_{order_id} or api_{store_key}_refund_{refund_id}.'),
  outcome: z.enum(['inserted', 'updated', 'unchanged', 'frozen', 'held_elsewhere']),
  webshop_order_id: z
    .string()
    .uuid()
    .nullable()
    .describe('The stored row, for GET /webshop-orders/{orderId} and booking. Null for a held row and for a row a dry run would insert.'),
  remote_changed_after_freeze: z
    .boolean()
    .optional()
    .describe('On a frozen row: true when the figures sent differ from the ones it was booked with.'),
  warnings: z
    .array(z.enum(['taxed_country_unknown', 'foreign_country_without_rules', 'payment_method_unmapped', 'fx_unresolved']))
    .optional()
    .describe('What is left to settle before the row is booked; each code is explained once in meta.warnings.'),
})

const IMPORT_EXAMPLE_REQUEST = {
  store_key: 'exempelbutiken',
  store_label: 'Exempelbutiken',
  source: 'egen-butik',
  orders: [
    {
      order_id: 'ord-1042',
      order_number: '#1042',
      order_date: '2026-12-01T09:12:00+01:00',
      paid: true,
      paid_date: '2026-12-01',
      currency: 'SEK',
      total: 1299,
      taxed_country: 'SE',
      payment_method: 'card',
      payment_method_title: 'Kortbetalning',
      lines: [
        { name: 'Skidglasögon', quantity: 1, net: 1000, tax: 250, vat_rate: 25 },
        { name: 'Frakt', net: 39.2, tax: 9.8, vat_rate: 25 },
      ],
    },
  ],
  refunds: [
    {
      refund_id: 'ref-7',
      order_id: 'ord-1042',
      refund_date: '2026-12-03',
      total: 1250,
      vat_breakdown: [{ rate: 25, net: 1000, tax: 250 }],
    },
  ],
}

export const webshopOrdersImport = defineOperation({
  id: 'webshop-orders.import',
  kind: 'write',
  scope: 'transactions:write',
  risk: 'low',
  // A stored row is not taken back over the API: it is booked, voided or hidden on the Orders page.
  reversible: false,
  docs: {
    summary: 'Send a store\'s orders and refunds, to be listed and booked like a connected store\'s.',
    description:
      `Stores up to ${WEBSHOP_IMPORT_MAX_ROWS} orders and refunds of one store (store_key) as rows of the Orders page, platform api: the rows GET /webshop-orders lists and POST /webshop-orders/{orderId}/book and /book-day book, with the store's payment-method mapping, its accounts per country and the OSS underlag, exactly as for a Shopify, WooCommerce or Nyehandel store. Nothing is booked here. A row is keyed by store_key and your order_id or refund_id, so sending it again updates the same row and an identical request changes nothing; no Idempotency-Key is needed. Each row answers with its outcome: inserted, updated, unchanged, frozen (the row is booked, invoiced or marked by hand: its figures stay, and remote_changed_after_freeze says whether yours differ) or held_elsewhere (the order is new here and a WooCommerce or Shopify row of the company already has it, by order number with or without a leading #, currency and total: not written, so the sale is not counted twice; an order that is already stored here is never held). The checks are all or nothing: one row that fails refuses the request with 400 WEBSHOP_ORDERS_IMPORT_INVALID and details.rows (kind, index, source_id, code, field), and nothing is written. Amounts are in the order's currency with at most two decimals; a currency other than SEK gets Riksbanken's rate for the paid day (else the order day), never a rate you state. Dry-runnable: the dry run answers the same rows and writes nothing.`,
    useWhen:
      'The orders live in your own system, or on a platform without a connection here: send them, then book them with POST /webshop-orders/book-day or per order.',
    doNotUseFor:
      'Booking (POST /webshop-orders/{orderId}/book, POST /webshop-orders/book-day), the payment provider\'s payouts and fees (book those from the bank row), or a store connected with Shopify, WooCommerce or Nyehandel, whose orders already arrive.',
    pitfalls: [
      'Dates are Swedish calendar days: send YYYY-MM-DD, or a timestamp with its UTC offset (2026-12-31T23:30:00Z is 1 January in Sweden). A timestamp without an offset is refused (date_without_offset): the wrong day can move a sale to another VAT period or year.',
      'taxed_country is required on every order: where the goods are sent, or where the buyer lives when nothing ships. An order taxed outside Sweden books on the store\'s accounts for that country once a person has chosen them in Accounted (Import and migration > Orders over the API); until then it is suggested on the Swedish accounts (warning foreign_country_without_rules). An order sent with taxed_country null is suggested on the Swedish accounts too (warning taxed_country_unknown).',
      'A payment method the store has no account for answers the warning payment_method_unmapped: a person chooses the account per payment method in Accounted (Import and migration > Orders over the API) before the orders are booked.',
      'VAT comes as vat_breakdown (rate, net, tax per rate) or as lines that each carry vat_rate; never both, and a rate is never inferred. Each tax must be its rate of its net within rounding (tax_rate_mismatch: one öre, half an öre more per unit of a line with a whole quantity, or 0.2 % of the net), VAT at rate 0 is refused (tax_without_rate), and total must be the sum of net and tax within 1.00 for an order in SEK and within 0.05 in any other currency (sum_mismatch). Shipping, fees and discounts are lines or buckets of their own; a discount is negative.',
      'A refund is a row of its own, under its order: total and VAT as positive amounts, dated the day the money went back. Its order must be in the same request or sent before (refund_parent_unknown). An order that answered held_elsewhere is not stored: send its refunds with order_number and currency, and each answers held_elsewhere as well (the connected store delivers it); without them the request is refused. A refund that states a currency other than its order\'s is refused (currency_mismatch).',
      'A store uses one way in. Once a WooCommerce, Shopify or Nyehandel integration is connected for a store, stop sending that store here: an order sent here first and imported by the integration afterwards is stored twice.',
      'An order with total 0 is refused (total_not_positive): it is no money event, so leave it out.',
      'A frozen row is never refused and never changed: it keeps the figures it was booked with. When yours differ, the row is flagged (remote_changed_after_freeze) on the Orders page and a person corrects the booking there.',
      'status cancelled with refunded_total 0 reads as cancelled with no money moved: it is left out of the day booking and can be voided on the Orders page. Send refunded_total when money was paid back.',
      'A non-SEK row stored before Riksbanken has a rate for its day cannot be booked (row warning fx_unresolved); send it again later.',
      'The write is not one transaction: 500 WEBSHOP_ORDERS_IMPORT_FAILED may leave some rows stored. Send the same request again; stored rows answer unchanged.',
      'order_id and refund_id are yours to choose and permanent: a changed id is a new row. store_key takes lower-case letters, digits, dot and hyphen, never an underscore. Unknown fields and control characters in any text are refused.',
    ],
    example: {
      request: IMPORT_EXAMPLE_REQUEST,
      response: {
        data: {
          store_key: 'exempelbutiken',
          inserted: 2,
          updated: 0,
          unchanged: 0,
          frozen: 0,
          held_elsewhere: 0,
          rows: [
            { kind: 'order', index: 0, source_id: 'ord-1042', external_id: 'api_exempelbutiken_order_ord-1042', outcome: 'inserted', webshop_order_id: '3f2a…' },
            { kind: 'refund', index: 0, source_id: 'ref-7', external_id: 'api_exempelbutiken_refund_ref-7', outcome: 'inserted', webshop_order_id: '7c1d…' },
          ],
        },
        meta: META,
      },
    },
  },
  input: WebshopOrdersImportSchema,
  output: z.object({
    store_key: z.string(),
    inserted: z.number().int(),
    updated: z.number().int(),
    unchanged: z.number().int(),
    frozen: z.number().int(),
    held_elsewhere: z.number().int(),
    rows: z.array(ImportRow),
  }),
  errorCodes: ['WEBSHOP_ORDERS_IMPORT_INVALID', 'WEBSHOP_ORDERS_IMPORT_FAILED'],
  http: {
    method: 'PUT',
    path: '/api/v1/companies/:companyId/webshop-orders',
    // Keyed by store_key and the row's own id: a repeat converges on the same rows.
    requireIdempotencyKey: false,
    idempotentWithoutKey: true,
  },
  run: (ctx, input, { dryRun }) => importWebshopOrders(ctx, input, { dryRun }),
})

// ---------------------------------------------------------------------------
// Book
// ---------------------------------------------------------------------------

/** The same order from Kustom and from the shop's feed (lib/webshop-orders/same-order.ts), for every door that books or invoices an order. */
const SAME_ORDER_PITFALL =
  'A shop selling through Kustom Checkout gets each order twice, from its own feed (woocommerce, shopify, nyehandel, api) and from the Kustom settlement report (kustom), with the same order_number: it books from one of them only. Once a row of the order is posted from one (a verifikat, an invoice), the other\'s rows are refused (WEBSHOP_ORDER_BOOKED_FROM_OTHER_SOURCE): book a return only such a row has with your own verifikat. With nothing posted, the side whose row was first marked as booked decides the same way; while nothing of it is booked, the shop\'s row books it and the Kustom row is refused (WEBSHOP_ORDER_BOOKS_FROM_SHOP_FEED). Booked from both already: WEBSHOP_ORDER_BOOKED_FROM_BOTH_SOURCES until one is reversed.'

const { lines, voucher_series, notes, description, entry_date, fiscal_period_id } = BookWebshopOrderSchema.shape

export const webshopOrdersBook = defineOperation({
  id: 'webshop-orders.book',
  kind: 'write',
  scope: 'bookkeeping:write',
  risk: 'high',
  reversible: false,
  docs: {
    summary: 'Book one webshop order or refund with your own lines, linked to the order with its orderunderlag.',
    description:
      'Posts one verifikat for the order row through the bookkeeping engine (source_type webshop_order, linked to the order) with the lines you send, exactly as the Orders page books it: the order stops showing as unbooked, and the orderunderlag (line items, VAT, country, payment method) is archived on the verifikat. entry_date defaults to the paid date (else the order date), fiscal_period_id to the open period covering it, description to the Orders page\'s. With transaction_id, the bank row that paid the order is linked to the verifikat once it is posted, in the same call. Refused when the order is booked, invoiced, marked as booked, hidden, unpaid, already in the transactions feed, or booked from its other source (the Kustom settlement report and the shop\'s own feed). Dry-runnable.',
    useWhen: 'An order has booking_status to_book and you know its accounts, e.g. OSS or VOEC accounts picked from its country and VAT rate.',
    doNotUseFor: 'Orders that should become a customer invoice, booking a payout from the payment provider (book that against the clearing account from the bank row), or correcting a booked order (storno).',
    pitfalls: [
      'Send the complete line set; sum debit = sum credit > 0. Start from suggestion.lines of GET /webshop-orders/{orderId} and change the accounts.',
      'The account choice is yours: Accounted only checks balance, period, lock and that the accounts exist. Shopify\'s amounts and VAT are the source; the lines should add up to them.',
      COUNTRY_PITFALL,
      'A posted verifikat is permanent: undo it with storno (POST /journal-entries/{id}/reverse), never by editing.',
      'An order with booking_status cancelled books only when money moved and stayed: the store cancelled it, so ask the person before booking it as a sale. A voided one is refused (WEBSHOP_ORDER_VOIDED), and so is a refund of a voided order (WEBSHOP_ORDER_REFUND_PARENT_VOIDED).',
      SAME_ORDER_PITFALL,
      'transaction_id links the bank row that paid the order (a Swish payment on the bank account, a Stripe charge on 1686) to the verifikat in the same approval. Refused before anything is posted unless the row is unbooked and unlinked, its amount is the order total in its currency (negative for a refund) and the lines book exactly that amount on the row\'s account. A link refused after posting leaves the booking standing: transaction_link.linked is false with the refusal; link the row with POST /transactions/{id}/link-journal-entry.',
    ],
    example: {
      request: {
        lines: EXAMPLE_LINES.map(({ account_number, debit_amount, credit_amount }) => ({
          account_number,
          debit_amount,
          credit_amount,
        })),
      },
      response: {
        data: {
          webshop_order_id: '3f2a…',
          journal_entry_id: '9a0b…',
          voucher_series: 'A',
          voucher_number: 214,
          entry_date: '2026-10-14',
          underlag_archived: true,
        },
        meta: META,
      },
    },
  },
  input: z.object({
    webshop_order_id: WEBSHOP_ORDER_ID,
    lines: lines.describe('The verifikat lines, balanced. Start from suggestion.lines of gnubok_get_webshop_order.'),
    entry_date: entry_date.optional().describe('Defaults to the paid date, else the order date.'),
    fiscal_period_id: fiscal_period_id.optional().describe('Defaults to the open fiscal period covering entry_date.'),
    description: description.optional().describe('Defaults to "Order <number> (<payment method>)".'),
    voucher_series,
    notes,
    transaction_id: z
      .string()
      .uuid()
      .optional()
      .describe(
        'The bank row that paid the order (Swish on the bank account, a Stripe charge on 1686), linked to the verifikat once it is posted. Its amount must be the order total in its currency, booked by your lines on its account.',
      ),
    order_fingerprint: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .optional()
      .describe('Pinned at staging. Leave it out.'),
  }),
  output: z.object({
    webshop_order_id: z.string().uuid(),
    journal_entry_id: z.string().uuid(),
    voucher_series: z.string().nullable(),
    voucher_number: z.number().nullable(),
    entry_date: z.string(),
    underlag_archived: z.boolean(),
    transaction_link: z
      .object({
        transaction_id: z.string().uuid(),
        linked: z.boolean(),
        refusal: z.object({ code: z.string(), message_sv: z.string(), message_en: z.string() }).nullable(),
      })
      .optional()
      .describe('Present when transaction_id was given: whether the bank row was linked, else the link\'s refusal (the booking stands).'),
  }),
  errorCodes: [
    'WEBSHOP_ORDER_NOT_FOUND',
    'WEBSHOP_ORDER_ALREADY_BOOKED',
    'WEBSHOP_ORDER_ALREADY_INVOICED',
    'WEBSHOP_ORDER_MANUALLY_BOOKED',
    'WEBSHOP_ORDER_VOIDED',
    'WEBSHOP_ORDER_HIDDEN',
    'WEBSHOP_ORDER_REFUND_PARENT_INVOICED',
    'WEBSHOP_ORDER_REFUND_PARENT_VOIDED',
    'WEBSHOP_ORDER_NOT_PAID',
    'WEBSHOP_ORDER_LEGACY_TRANSACTION_OPEN',
    'WEBSHOP_ORDER_LEGACY_TRANSACTION_BOOKED',
    'WEBSHOP_ORDER_BOOKED_FROM_OTHER_SOURCE',
    'WEBSHOP_ORDER_BOOKED_FROM_BOTH_SOURCES',
    'WEBSHOP_ORDER_BOOKS_FROM_SHOP_FEED',
    'WEBSHOP_ORDER_FX_UNRESOLVED',
    'JOURNAL_ENTRY_NOT_BALANCED',
    'FISCAL_PERIOD_NOT_FOUND',
    'ENTRY_DATE_OUTSIDE_FISCAL_PERIOD',
    'PERIOD_LOCKED',
    'ACCOUNTS_NOT_IN_CHART',
    'WEBSHOP_ORDER_BOOKING_FAILED',
    'TX_CATEGORIZE_TX_NOT_FOUND',
    'LINK_TX_TX_ALREADY_LINKED',
    'BANK_ROW_IGNORED',
    'BANK_ROW_READ_FAILED',
    'BANK_BOOKING_CURRENCY_MISMATCH',
    'WEBSHOP_ORDER_TRANSACTION_AMOUNT_MISMATCH',
    'WEBSHOP_ORDER_TRANSACTION_ACCOUNT_MISMATCH',
    'WEBSHOP_ORDER_REBOOK_OTHER_SERIES_OR_YEAR',
    'WEBSHOP_ORDER_CHANGED',
    'WEBSHOP_ORDER_READ_FAILED',
  ],
  http: {
    method: 'POST',
    path: '/api/v1/companies/:companyId/webshop-orders/:orderId/book',
    pathParams: { orderId: 'webshop_order_id' },
  },
  mcp: {
    name: 'gnubok_book_webshop_order',
    title: 'Book Webshop Order',
    description:
      'Stage booking one webshop order or refund with your lines (e.g. OSS/VOEC accounts by country): linked to the order, orderunderlag archived, as on the Orders page. Lines: gnubok_get_webshop_order. transaction_id links its bank row too. Approval books it.',
    keywords: ['bokför order', 'bokför webshop', 'shopify', 'woocommerce', 'orderunderlag', 'oss', 'voec', 'e-handel', 'koppla bankrad'],
    stage: {
      pendingType: 'book_webshop_order',
      title: (_input, preview) =>
        typeof preview?.order_number === 'string' ? stagedTitle('book_webshop_order_number')`Bokför order ${preview.order_number}` : stagedTitle('book_webshop_order')`Bokför webbutiksorder`,
      // The approver saw this date, period and text, and these figures of the
      // order: the commit books them, or refuses an order a sync has changed.
      pinParams: (input, preview) => {
        const entry = preview.journal_entry as { entry_date?: string; fiscal_period_id?: string; description?: string } | undefined
        if (!entry) return input
        return {
          ...input,
          ...(typeof preview.order_fingerprint === 'string' ? { order_fingerprint: preview.order_fingerprint } : {}),
          ...(entry.entry_date ? { entry_date: entry.entry_date } : {}),
          ...(entry.fiscal_period_id ? { fiscal_period_id: entry.fiscal_period_id } : {}),
          ...(entry.description ? { description: entry.description } : {}),
        }
      },
      extras: (_input, preview) => {
        const entry = preview.journal_entry as { entry_date?: string } | undefined
        return entry?.entry_date ? { periodDate: entry.entry_date } : {}
      },
      // The fingerprint is the commit's, not something to read.
      preview: (_input, { order_fingerprint: _pinned, ...shown }) => shown,
    },
  },
  run: async (ctx, input, { dryRun }) => (await service()).bookWebshopOrderWithLines(ctx, input, { dryRun }),
})

// ---------------------------------------------------------------------------
// Create an invoice from an order
// ---------------------------------------------------------------------------

const { customer_id: invoiceCustomerId, customer: invoiceNewCustomer, paid_at_issue: invoicePaidAtIssue, fill_customer_vat_number: invoiceFillVatNumber } =
  CreateInvoiceFromWebshopOrderSchema.shape

export const webshopOrdersCreateInvoice = defineOperation({
  id: 'webshop-orders.create-invoice',
  kind: 'write',
  // Not invoices:draft: the link also takes the order off the day booking.
  scope: 'invoices:write',
  risk: 'low',
  // Deleting the draft (DELETE /invoices/{id}) releases the order again.
  reversible: true,
  docs: {
    summary: 'Create a draft customer invoice from one webshop order, linked to the order.',
    description:
      'Creates an unnumbered draft kundfaktura from the order\'s lines, VAT rates and currency, exactly as Skapa faktura on the Orders page, and links it to the order: the order\'s booking_status becomes invoiced, so the order is never booked from the order itself (Bokför, POST /webshop-orders/book-day) and the sale is booked once, by the invoice. The customer is customer_id when given, else the company\'s customer with the order\'s email, else a new customer from the order\'s buyer (or from `customer`, for a store that sends no names), which needs customers:write as well. With paid_at_issue the draft is for a kontantfaktura: the order must be paid, and the invoice is dated the day it was paid. Nothing is booked or sent here. Dry-runnable: the dry run answers the draft it would create and writes nothing.',
    useWhen:
      'A webshop order should be invoiced rather than booked as a sale, e.g. a business customer who wants an invoice for an order paid by card. For a kontantfaktura: this with paid_at_issue=true, then POST /invoices/{id}/mark-sent with paid_at_issue, then POST /invoices/{id}/send-payment-confirmation to email it.',
    doNotUseFor:
      'Booking the order as a sale (POST /webshop-orders/{orderId}/book or book-day), refunds (credit the invoice instead), or an order that is already booked, invoiced, marked as booked or hidden.',
    pitfalls: [
      'Refused when the order is already invoiced (409 WEBSHOP_ORDER_ALREADY_INVOICED with details.invoice_id), booked, marked as booked, voided, hidden, a refund, or still in the transactions feed.',
      'A sync from the store that changes the order while the draft is made leaves no invoice behind: 409 CONFLICT (details.cause order_changed_by_sync); call again.',
      'paid_at_issue=true on an unpaid order is refused (WEBSHOP_ORDER_NOT_PAID).',
      'The draft has no number until it is sent or marked sent; review its lines and VAT before that. Deleting the draft releases the order.',
      'Issuing it paid with POST /invoices/{id}/mark-sent needs paid_at_issue.account_number: the account the customer paid to, usually the one the store books the order\'s payment method to (1686 for a card payment provider, 19xx for a bank account).',
      'A new customer gets the order\'s billing address when the store sent one; a scraped organisation number is never written to the customer card.',
      'Creating that customer is a customer write: a key without customers:write gets 403 INSUFFICIENT_SCOPE (details.required_scope customers:write), dry run too, unless customer_id is given or a customer already has the order\'s email.',
      'A VAT number the buyer gave at checkout goes on a customer this call creates once VIES confirms it. With fill_customer_vat_number=true (needs customers:write) an existing EU business customer without a number gets it too, when the order holds goods sent to another EU country without VAT from the store, the number is of the customer\'s country, the seller is VAT registered, the company name on the order is the customer\'s and the customer has no other draft, recurring invoice, open sales order or proposal awaiting approval; customer_vat_number_filled says whether it did. It stays on the customer if the draft is then refused or deleted. A number already on the customer is never changed.',
      SAME_ORDER_PITFALL,
    ],
    example: {
      request: { paid_at_issue: true },
      response: {
        data: {
          webshop_order_id: '3f2a…',
          invoice_id: '0e9c…',
          invoice_status: 'draft',
          customer_id: '7c1d…',
          customer_created: false,
          customer_vat_number_filled: false,
          invoice_date: '2026-10-14',
          due_date: '2026-11-13',
          currency: 'SEK',
          total: 1250,
        },
        meta: META,
      },
    },
  },
  input: z.object({
    webshop_order_id: WEBSHOP_ORDER_ID,
    customer_id: invoiceCustomerId.describe('The customer to invoice. Omitted: the customer with the order\'s email, else a new customer from the order\'s buyer (needs customers:write).'),
    customer: invoiceNewCustomer.describe('The buyer to create when no customer matches (name or company, email); needs customers:write. Ignored with customer_id.'),
    paid_at_issue: invoicePaidAtIssue.describe('A kontantfaktura: the order must be paid, and the draft is dated the day it was paid.'),
    fill_customer_vat_number: invoiceFillVatNumber.describe('true: the buyer\'s VAT number from the checkout also goes on a customer already in the register who has none, once VIES confirms it (needs customers:write). false: on no customer. Omitted: only on a customer this call creates.'),
  }),
  output: z.object({
    webshop_order_id: z.string().uuid(),
    invoice_id: z.string().uuid(),
    invoice_status: z.literal('draft'),
    customer_id: z.string().uuid(),
    customer_created: z.boolean().describe('True when the customer was created from the order\'s buyer.'),
    customer_vat_number_filled: z.boolean().describe('True when fill_customer_vat_number put the order\'s VAT number on a customer already in the register.'),
    invoice_date: z.string(),
    due_date: z.string(),
    currency: z.string(),
    total: z.number(),
  }),
  errorCodes: [
    'WEBSHOP_ORDER_NOT_FOUND',
    'WEBSHOP_ORDER_ALREADY_INVOICED',
    'WEBSHOP_ORDER_ALREADY_BOOKED',
    'WEBSHOP_ORDER_MANUALLY_BOOKED',
    'WEBSHOP_ORDER_VOIDED',
    'WEBSHOP_ORDER_HIDDEN',
    'WEBSHOP_ORDER_REFUND_NOT_CONVERTIBLE',
    'WEBSHOP_ORDER_NOT_PAID',
    'WEBSHOP_ORDER_LEGACY_TRANSACTION_BOOKED',
    'WEBSHOP_ORDER_LEGACY_TRANSACTION_OPEN',
    'WEBSHOP_ORDER_BOOKED_FROM_OTHER_SOURCE',
    'WEBSHOP_ORDER_BOOKED_FROM_BOTH_SOURCES',
    'WEBSHOP_ORDER_BOOKS_FROM_SHOP_FEED',
    'CUSTOMER_NOT_FOUND',
    'INSUFFICIENT_SCOPE',
    'CONFLICT',
    'WEBSHOP_ORDER_CREATE_INVOICE_MISSING_CUSTOMER',
    'WEBSHOP_ORDER_CREATE_INVOICE_CUSTOMER_FAILED',
    'INVOICE_CREATE_INSERT_FAILED',
    'INVOICE_CREATE_ITEMS_FAILED',
  ],
  http: {
    method: 'POST',
    path: '/api/v1/companies/:companyId/webshop-orders/:orderId/create-invoice',
    pathParams: { orderId: 'webshop_order_id' },
  },
  run: async (ctx, { webshop_order_id, ...input }, { dryRun }) => {
    // Creating the buyer's card, or filling in its VAT number, is a customer
    // write: only for a key that holds customers:write. No key scopes (a door
    // that passes none) writes no customer.
    const mayWriteCustomers = ctx.keyScopes !== undefined && scopeSatisfied(ctx.keyScopes, 'customers:write')
    const outcome = await (await createInvoice()).createInvoiceFromWebshopOrder(ctx, webshop_order_id, input, { dryRun, mayWriteCustomers })
    if (!outcome.ok || outcome.dryRun) return outcome
    const { invoice, customer, customerCreated, customerVatNumberFilled } = outcome.data
    return {
      ok: true,
      created: true,
      data: {
        webshop_order_id,
        invoice_id: invoice.id,
        invoice_status: 'draft' as const,
        customer_id: customer.id,
        customer_created: customerCreated,
        customer_vat_number_filled: customerVatNumberFilled,
        invoice_date: invoice.invoice_date,
        due_date: invoice.due_date,
        currency: invoice.currency,
        total: invoice.total,
      },
    }
  },
})

// ---------------------------------------------------------------------------
// Book a day
// ---------------------------------------------------------------------------

const DayOrder = z.object({
  webshop_order_id: z.string().uuid(),
  order_number: z.string(),
  row_type: z.enum(['order', 'refund']),
  total_sek: z.number(),
})

const SkippedOrder = DayOrder.omit({ total_sek: true }).extend({
  code: z.string(),
  message_sv: z.string(),
  message_en: z.string(),
  details: z.record(z.string(), z.unknown()).optional(),
})

export const webshopOrdersBookDay = defineOperation({
  id: 'webshop-orders.book-day',
  kind: 'write',
  scope: 'bookkeeping:write',
  risk: 'high',
  reversible: false,
  docs: {
    summary: 'Book a store\'s orders and refunds of one day and one payment method as one verifikat, with a day summary as underlag.',
    description:
      'Posts one verifikat (source_type webshop_order, dated the day) for every unbooked, paid order and refund of the store whose paid date (else order date) is the day and whose payment method is the one given. The lines are the server\'s, never the caller\'s: each order\'s lines are derived exactly as the Orders page\'s bulk booking derives them (the store\'s payment-method mapping and country rules), then summed per account and side, so sales and refunds are separate lines. Every order is linked to the verifikat and stops showing as unbooked, and a dagssammanställning listing each order (number, date, country, amount, VAT) is archived on it. An order that cannot be booked without review (no VAT split, a country no store rule covers, an unknown destination, a non-Swedish rate on the Swedish accounts, an invoice-flow payment method, one the store sets to Bokförs inte här, a rounding gap over 1 kr, cancelled in the store with nothing refunded, the same order booked from its other source: the Kustom settlement report or the shop\'s own feed) is left out, listed in skipped with the reason, and stays unbooked. Dry-runnable.',
    useWhen: 'The company books its webshop sales per day and payment method (e.g. one verifikat for Shopify Payments and one for PayPal), not per order.',
    doNotUseFor: 'Payouts and fees from the payment provider (book those against the clearing account from the bank row), one order (POST /webshop-orders/{orderId}/book), or correcting a booked day (storno, then book the orders again).',
    pitfalls: [
      'Pass order_ids and lines_sha256 from the dry run as expected_order_ids and expected_lines_sha256: an order booked or changed since answers 409 WEBSHOP_DAY_CHANGED instead of booking figures you did not review.',
      'payment_method is the order\'s payment_method from GET /webshop-orders, e.g. shopify_payments or paypal. Orders without one cannot be booked per day.',
      'Orders that sync after the day is booked stay unbooked: booking the day again posts a second verifikat for them.',
      'skipped orders stay in Att bokföra: book them one by one with POST /webshop-orders/{orderId}/book. Not one skipped with WEBSHOP_ORDER_NOT_BOOKED_HERE_METHOD before the user has said that the sale is not already booked: the store books that payment method some other way.',
      'Hidden orders are neither booked nor listed in skipped. A day where every order is hidden answers WEBSHOP_DAY_EMPTY, or WEBSHOP_DAY_CHANGED when expected_order_ids are passed.',
      'A posted verifikat is permanent: undo it with storno (POST /journal-entries/{id}/reverse), never by editing.',
    ],
    example: {
      request: { platform: 'shopify', store_scope: 'exempel.myshopify.com', date: '2026-10-14', payment_method: 'shopify_payments' },
      response: {
        data: {
          journal_entry_id: '9a0b…',
          voucher_series: 'L',
          voucher_number: 41,
          entry_date: '2026-10-14',
          booked: [
            { webshop_order_id: '3f2a…', order_number: '#1042', row_type: 'order', total_sek: 1250 },
            { webshop_order_id: '7c1d…', order_number: '#1043', row_type: 'order', total_sek: 499 },
          ],
          skipped: [],
          underlag_document_id: '5d2c…',
        },
        meta: META,
      },
    },
  },
  input: z.object({
    platform: WebshopPlatformSchema,
    store_scope: z.string().min(1).describe('The store, store_scope from GET /webshop-orders, e.g. exempel.myshopify.com.'),
    date: isoDateSchema.describe('The day: the orders\' paid date, else their order date.'),
    payment_method: z.string().min(1).describe('The orders\' payment_method from GET /webshop-orders, e.g. shopify_payments or paypal.'),
    expected_order_ids: z
      .array(z.string().uuid())
      .min(1)
      .max(500)
      .optional()
      .describe('The order rows you reviewed (order_ids from the dry run). Refused if any of them was booked or no longer books.'),
    expected_lines_sha256: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .optional()
      .describe('lines_sha256 from the dry run. Refused if the verifikat lines differ, e.g. an order changed in the store since.'),
  }),
  output: z.object({
    journal_entry_id: z.string().uuid(),
    voucher_series: z.string().nullable(),
    voucher_number: z.number().nullable(),
    entry_date: z.string(),
    booked: z.array(DayOrder),
    skipped: z.array(SkippedOrder),
    underlag_document_id: z.string().uuid().nullable(),
  }),
  errorCodes: [
    'WEBSHOP_DAY_EMPTY',
    'WEBSHOP_DAY_NOTHING_BOOKABLE',
    'WEBSHOP_DAY_CHANGED',
    'WEBSHOP_DAY_TOO_MANY_ROWS',
    'WEBSHOP_ORDER_READ_FAILED',
    'FISCAL_PERIOD_NOT_FOUND',
    'PERIOD_LOCKED',
    'ACCOUNTS_NOT_IN_CHART',
    'WEBSHOP_DAY_BOOKING_FAILED',
    'WEBSHOP_ORDER_REBOOK_OTHER_SERIES_OR_YEAR',
  ],
  http: { method: 'POST', path: '/api/v1/companies/:companyId/webshop-orders/book-day' },
  mcp: {
    name: 'gnubok_book_webshop_day',
    title: 'Book Webshop Day (one verifikat per day and payment method)',
    description:
      'Stage booking a store\'s unbooked orders and refunds of one day and payment method (shopify_payments, paypal) as ONE verifikat: server-derived lines summed per account, every order linked, day summary as underlag. Orders needing review are skipped. Approval books it.',
    keywords: ['bokför dag', 'dagsverifikat', 'samlingsverifikat', 'sammandrag', 'dagsförsäljning', 'shopify', 'woocommerce', 'webshop', 'e-handel', 'paypal'],
    stage: {
      pendingType: 'book_webshop_day',
      title: (input) => stagedTitle('book_webshop_day')`Bokför webbutiksdag ${String(input.date ?? '')} (${String(input.payment_method ?? '')})`,
      // The approver saw these orders and these lines: the commit books exactly them.
      pinParams: (input, preview) => ({
        ...input,
        ...(Array.isArray(preview.order_ids) && preview.order_ids.length > 0 ? { expected_order_ids: preview.order_ids } : {}),
        ...(typeof preview.lines_sha256 === 'string' ? { expected_lines_sha256: preview.lines_sha256 } : {}),
      }),
      extras: (input) => (typeof input.date === 'string' ? { periodDate: input.date } : {}),
    },
  },
  run: async (ctx, input, { dryRun }) => (await bookDay()).bookWebshopDay(ctx, input, { dryRun }),
})

// ---------------------------------------------------------------------------
// OSS underlag
// ---------------------------------------------------------------------------

const QuarterRef = z.object({ year: z.number(), quarter: z.number(), label: z.string() })

const OssWarning = Warning.extend({ order_numbers: z.array(z.string()) })

const OssVoucher = z.object({
  journal_entry_id: z.string().uuid(),
  voucher_series: z.string().nullable(),
  voucher_number: z.number(),
  entry_date: z.string(),
  description: z.string(),
  net_sek: z.number(),
  vat_sek: z.number(),
})

export const webshopOrdersOssUnderlag = defineOperation({
  id: 'webshop-orders.oss-underlag',
  kind: 'read',
  scope: 'reports:read',
  risk: 'low',
  reversible: false,
  docs: {
    summary: 'Underlag for the OSS declaration (unionsordningen): a quarter\'s sales to consumers in other EU countries, per country and VAT rate, in euro.',
    description:
      'Adds up what is booked on the OSS accounts (VAT code oss, the OSS output VAT account, accounts a store\'s country rule names for OSS, and 26xx accounts that name an OSS country) in a calendar quarter: per country, goods or services, and VAT rate the sales without VAT and the VAT, in euro at the ECB rate for the last day of the quarter (the next publication day when the ECB published none) and in kronor as booked. From Q1 2027 a webshop order counts in the quarter it was paid when it is booked later, as the books stood on the last day to declare, and undecided_orders lists those placed, paid or booked in different quarters, or not paid. A verifikat that books a webshop order takes country and rate from the order, and goods or services from what the order\'s store states (supply: services when it says that nothing on the order ships, goods when it says that every line does, null when it does not say or the order holds both). One that books no order takes country and rate from its accounts, when the sales account names both (accounts.oss-countries), with supply null: the VAT follows the sales it is booked with. Refunds of an earlier quarter\'s orders, and stornos and rättelser of an earlier quarter\'s verifikat, are corrections of that quarter (country, quarter, VAT). unaccounted lists the verifikat with neither an order nor a country on their accounts: they count in ledger_vat_sek but in no row or total. accounts lists the OSS accounts that name a country, those a verifikat waits for (blocks_vouchers) and what their names suggest. warnings names what is missing or needs a look. Read-only; nothing is filed.',
    useWhen: 'Before filing the quarterly OSS declaration in Skatteverket\'s e-tjänst, or to check what the OSS accounts hold per country.',
    doNotUseFor: 'The Swedish momsdeklaration (OSS sales are outside it), EU sales taxed in Sweden below the distance-selling threshold, or invoices (they carry Swedish VAT only).',
    pitfalls: [
      'Only booked orders count: book the quarter\'s orders first (warnings unbooked_orders, which also names an order with a split payment, a gift card or an unclear payment method: that one is booked as a verifikat of its own, and a person then marks the order as booked on the Orders page and chooses the verifikat there, or the underlag misses it). Through Q4 2026 an order counts in the quarter of the verifikat that books it. From Q1 2027 it counts in the quarter it was paid when that is earlier and not before 2027 (ML 22 kap. 32 a-32 d §§). A quarter answers as the books stood on its last day to declare: what is posted after that, also with an earlier date, is a correction of it (order_count) in the next return. warnings booked_in_later_quarter names the orders booked or reversed in another quarter than the one they count in, or after its last day, and ledger_vat_sek then differs from the totals. The day the return was filed is not known: have the person compare those orders with the return they filed. An order without an exchange rate or a VAT split, or on a verifikat dated before 2027, is named there but not corrected. One on a verifikat changed inside itself (correct-metadata, strike-lines) after its quarter was due is named too: a changed amount is not corrected, and one whose date moved can count twice. A refund counts on the verifikat\'s date. So does a verifikat that books no order, also when it is posted after the last day to declare that quarter: the person adds that correction to the next return, and checks that such a sale was delivered or paid in the quarter. Orders hidden on the Orders page are named on their own (warnings hidden_orders): they may be booked some other way, and whether they belong in the declaration is for a person to check.',
      'undecided_orders (warnings delivery_day_unknown) are orders whose quarter depends on a day of delivery that no store sends: goods delivered before the payment belong to the quarter of the delivery, and older rules apply to goods delivered before 2027. counted says whether rows holds the order. Never assume the day: ask the person when each was delivered. One that belongs to another quarter than the one it counts in is taken off the one and added to the other by hand. If the quarter is already declared, the change is a correction of it in the next return. The paid date is the store\'s: for Shopify, and for some payment methods in other stores, it is the day the purchase was approved, not the day the money was drawn, so a shop that draws the money when it ships checks the orders at the end of a quarter too.',
      'Euro amounts are null until the ECB has published the rate for the last day of the quarter (warnings rate_unavailable); the kronor amounts are final.',
      'The VAT is declared with two decimals, never rounded. A nil_return quarter still needs a declaration.',
      'nil_return is true only when nothing is left outside the underlag: no unaccounted verifikat, no warning about a missing order, no VAT on the OSS accounts. Empty rows with nil_return false is NOT a nil return: a sale booked as a manual voucher on an account that names no country has nothing to take its country from (warnings vouchers_without_order), so the account is given its country or the sale is declared by hand from the sales records.',
      'A correction uses the ECB rate of the quarter it corrects, so a full refund takes back exactly what was declared.',
      'refund_vouchers are refunds booked as verifikat of their own, placed by their accounts: they are taken off the quarter they are booked in, on the row with supply null for their country and rate (warnings refund_vouchers_netted). When the sale is on the goods or services row, take the refund off there instead. One that belongs to an earlier quarter is declared as a correction of that quarter instead.',
      'rate_mismatch on a row (warnings vat_rate_mismatch): the VAT its verifikat book is not the row\'s rate of their sales. A wrong rate on the account, a wrong VAT amount, or VAT booked on an account that names no OSS country.',
      'The declaration lists goods and services separately (ML 22 kap. 37 §). supply is what the order\'s store states: a Shopify or Nyehandel order says goods when every line of it ships and services when none does, an order sent over the API says services when ships_nothing is true and never says goods. So a service set up as a physical product in Shopify says goods: check the store\'s products before filing.',
      'supply null on a row (warnings supply_not_stated): its orders or verifikat do not say which. A WooCommerce order, an order sent over the API without ships_nothing true, an order that holds both, a Shopify order fetched before its answer was stored and a verifikat placed by its accounts say neither. Split the row from the sales records, never by assumption, and take a negative one off the goods or services row it is for, at the same VAT rate. The warning names the orders in order_numbers when they are at most 100; a verifikat placed by its accounts has no order number there.',
    ],
    example: {
      request: { year: 2026, quarter: 3 },
      response: {
        data: {
          period: { year: 2026, quarter: 3, start: '2026-07-01', end: '2026-09-30', label: 'Q3 2026', deadline: '2026-10-31' },
          rows: [{ country: 'DE', supply: 'goods', vat_rate: 19, net_eur: 88.25, vat_eur: 16.77, net_sek: 1000, vat_sek: 190, order_count: 1, voucher_count: 0, rate_mismatch: false }],
          corrections: [],
          totals: { net_eur: 88.25, vat_eur: 16.77, corrections_vat_eur: 0, net_sek: 1000, vat_sek: 190, corrections_vat_sek: 0 },
          rates: [{ currency: 'SEK', for_date: '2026-09-30', rate: 11.331, rate_date: '2026-09-30', unavailable: false }],
          ledger_vat_sek: 190,
          unaccounted: [],
          refund_vouchers: [],
          undecided_orders: [],
          accounts: [],
          warnings: [],
          nil_return: false,
        },
        meta: META,
      },
    },
  },
  input: OssUnderlagQuerySchema,
  output: z.object({
    period: QuarterRef.extend({ start: z.string(), end: z.string(), deadline: z.string() }),
    rows: z.array(
      z.object({
        country: z.string(),
        supply: z.enum(['goods', 'services']).nullable(),
        vat_rate: z.number(),
        net_eur: z.number().nullable(),
        vat_eur: z.number().nullable(),
        net_sek: z.number(),
        vat_sek: z.number(),
        order_count: z.number(),
        voucher_count: z.number(),
        rate_mismatch: z.boolean(),
      }),
    ),
    corrections: z.array(
      z.object({
        country: z.string(),
        period: QuarterRef,
        vat_eur: z.number().nullable(),
        vat_sek: z.number(),
        refund_count: z.number(),
        order_count: z.number().optional().describe('Orders of that quarter booked, or reversed, after its last day to declare. Left out when there are none.'),
        voucher_count: z.number(),
      }),
    ),
    totals: z.object({
      net_eur: z.number().nullable(),
      vat_eur: z.number().nullable(),
      corrections_vat_eur: z.number().nullable(),
      net_sek: z.number(),
      vat_sek: z.number(),
      corrections_vat_sek: z.number(),
    }),
    rates: z.array(
      z.object({
        currency: z.string(),
        for_date: z.string(),
        rate: z.number().nullable(),
        rate_date: z.string().nullable(),
        unavailable: z.boolean(),
      }),
    ),
    ledger_vat_sek: z.number(),
    unaccounted: z.array(OssVoucher),
    refund_vouchers: z.array(OssVoucher),
    undecided_orders: z
      .array(
        z.object({
          webshop_order_id: z.string().uuid(),
          order_number: z.string(),
          country: z.string(),
          supply: z.enum(['goods', 'services']).nullable(),
          vat_rate: z.number(),
          order_date: z.string(),
          paid_date: z.string().nullable(),
          counted: z.boolean().describe('Whether rows holds the order.'),
          net_eur: z.number().nullable(),
          vat_eur: z.number().nullable(),
        }),
      )
      .describe('From Q1 2027: orders whose quarter depends on the day of delivery, one per VAT rate, at this quarter\'s ECB rate. A person decides.'),
    accounts: z.array(
      z.object({
        account_number: z.string(),
        account_name: z.string(),
        kind: z.enum(['sales', 'vat']),
        country: z.string().nullable(),
        vat_rate: z.number().nullable(),
        suggested_country: z.string().nullable(),
        suggested_vat_rate: z.number().nullable(),
        blocks_vouchers: z.boolean(),
      }),
    ),
    warnings: z.array(OssWarning),
    nil_return: z.boolean(),
  }),
  errorCodes: ['OSS_UNDERLAG_FAILED'],
  http: { method: 'GET', path: '/api/v1/companies/:companyId/webshop-orders/oss-underlag' },
  mcp: {
    name: 'gnubok_get_oss_underlag',
    title: 'OSS Underlag (One Stop Shop, Unionsordningen)',
    description:
      "Underlag for the quarterly OSS declaration: sales to consumers in other EU countries per country and VAT rate, in euro at the ECB rate, corrections of earlier quarters, OSS vouchers it does not cover, orders whose quarter a person decides, accounts that need a country. Read-only.",
    keywords: ['oss', 'one stop shop', 'unionsordningen', 'oss-deklaration', 'distansförsäljning', 'eu-moms', 'utländsk moms', 'shopify', 'e-handel', 'konto per land'],
  },
  run: async (ctx, input) => (await ossUnderlag()).getOssUnderlag(ctx, input),
})
