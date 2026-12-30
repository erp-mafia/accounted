import type {
  WebshopOrderLineItem,
  WebshopOrderRowType,
  WebshopPlatform,
  WebshopVatBreakdownLine,
} from '@/types'

/**
 * Row shape the platform syncs (woocommerce/shopify/nyehandel extensions), the Kustom
 * settlement import and the API import (./api-import.ts) hand to
 * upsertWebshopOrders(). Everything the sender knows about one bookable money
 * event; the service owns FX enrichment, legacy cross-marking and the
 * frozen-row rules, so none of those fields appear here.
 */
export interface WebshopOrderUpsert {
  platform: WebshopPlatform
  store_scope: string
  store_label: string | null
  connection_id: string | null
  row_type: WebshopOrderRowType
  /**
   * external_id of the parent order for refund rows; resolved to
   * parent_order_id by the service (the parent may be in the same batch or
   * already in the table from an earlier run). Null on order rows.
   */
  parent_external_id: string | null
  external_id: string
  platform_order_id: string
  order_number: string
  status: string
  is_paid: boolean
  order_date: string
  paid_date: string | null
  currency: string
  total: number
  total_tax: number
  vat_breakdown: WebshopVatBreakdownLine[]
  line_items: WebshopOrderLineItem[]
  customer_name: string | null
  customer_company: string | null
  customer_email: string | null
  customer_orgnr: string | null
  /**
   * Shopify, WooCommerce and Nyehandel: the country the sale is taxed in
   * (taxedCountryOf), the shipping (destination) country or the billing
   * country of an order with nothing shipped. An api row: the taxed country
   * its sender stated.
   */
  customer_country: string | null
  /**
   * WooCommerce: customer_country is the taxed country, read with the
   * shipping address (rows synced before hold the billing country).
   * Nyehandel rows: always true. Api rows too, the sender states the taxed
   * country. Omitted by the
   * other platforms, stored as false.
   */
  customer_country_taxed?: boolean
  /**
   * The billing address the store sent: WooCommerce, Nyehandel and api order rows.
   * Omitted by the other platforms and by refund rows, stored as null.
   */
  customer_address_country?: string | null
  customer_address_line1?: string | null
  customer_address_line2?: string | null
  customer_postal_code?: string | null
  customer_city?: string | null
  /**
   * The buyer's EU VAT number from the store's checkout: WooCommerce, Nyehandel and api
   * order rows. Omitted by the other platforms and by refund rows, stored as
   * null.
   */
  customer_vat_number?: string | null
  /**
   * Shopify, WooCommerce, Nyehandel and api: no line of the order needs shipping
   * (digital products, services); a refund row takes its order's. Omitted by
   * the other platforms, stored as false.
   */
  ships_nothing?: boolean
  /**
   * Shopify and Nyehandel: every line of the order needs shipping (goods only); a refund row
   * takes its order's. Omitted by the other platforms, stored as false.
   */
  ships_everything?: boolean
  payment_method: string | null
  payment_method_title: string | null
  gateway_reference: string | null
  refunded_total: number
}

export interface WebshopOrderRemovalResult {
  /** Rows deleted (unfrozen order rows; unfrozen refund children cascade). */
  removed: number
  errors: number
  /** First error encountered, surfaced for the sync summary/logs. */
  firstError?: { message: string; code?: string | null }
}

/**
 * What upsertWebshopOrders() did with one incoming row:
 * - inserted: no row had its external_id; it was stored.
 * - updated: an open row took the incoming values.
 * - unchanged: an open row already held them.
 * - frozen: the row is booked, invoiced or marked by hand, so its figures
 *   stay as they are; only its status, refund total and store label follow.
 */
export type WebshopOrderRowOutcomeKind = 'inserted' | 'updated' | 'unchanged' | 'frozen'

export interface WebshopOrderRowOutcome {
  external_id: string
  /** The stored row; null for a row a dry run would insert. */
  id: string | null
  outcome: WebshopOrderRowOutcomeKind
  /**
   * frozen rows: the row's remote_changed_after_freeze after this call, true
   * when the incoming figures differ from the frozen ones now or did on an
   * earlier call.
   */
  remote_changed_after_freeze?: boolean
  /**
   * The row is stored without a SEK amount (no exchange rate for its
   * currency and day yet), so booking it is refused until a later call
   * resolves the rate. Left out on a dry run, which fetches no rate, and on
   * frozen rows.
   */
  fx_unresolved?: boolean
}

export interface WebshopOrderUpsertOptions {
  /**
   * Decide every row and write nothing: no insert, no update and no exchange
   * rate fetched. The counters and `rows` say what a write would do.
   */
  dryRun?: boolean
}

export interface WebshopOrderUpsertResult {
  inserted: number
  updated: number
  /** Existing rows whose incoming payload carried no change. */
  unchanged: number
  /** Booked/invoiced rows whose financials drifted remotely; flagged, not updated. */
  frozenFlagged: number
  /** Rows linked to an already-imported legacy transactions feed row. */
  crossMarked: number
  errors: number
  /** First error encountered, surfaced for the sync summary/logs. */
  firstError?: { message: string; code?: string | null }
  /**
   * One entry per incoming row that was decided, matched to it by
   * external_id (the order of the entries is not the order of the rows). A
   * row whose read or write failed has none: it is counted in `errors`.
   * upsertWebshopOrders() always answers it; optional so a caller that only
   * counts (the store syncs) builds and mocks the result as before.
   */
  rows?: WebshopOrderRowOutcome[]
}
