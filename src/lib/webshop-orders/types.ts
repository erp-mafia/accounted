import type {
  WebshopOrderLineItem,
  WebshopOrderRowType,
  WebshopPlatform,
  WebshopVatBreakdownLine,
} from '@/types'

/**
 * Row shape the platform syncs (woocommerce/shopify extensions) hand to
 * upsertWebshopOrders(). Everything the sync knows about one bookable money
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
   * Shopify and WooCommerce: the country the sale is taxed in
   * (taxedCountryOf), the shipping (destination) country or the billing
   * country of an order with nothing shipped.
   */
  customer_country: string | null
  /**
   * WooCommerce: customer_country is the taxed country, read with the
   * shipping address (rows synced before hold the billing country). Omitted
   * by the other platforms, stored as false.
   */
  customer_country_taxed?: boolean
  /**
   * The billing address the store sent: WooCommerce order rows. Omitted by
   * the other platforms and by refund rows, stored as null.
   */
  customer_address_country?: string | null
  customer_address_line1?: string | null
  customer_address_line2?: string | null
  customer_postal_code?: string | null
  customer_city?: string | null
  /**
   * The buyer's EU VAT number from the store's checkout: WooCommerce order
   * rows. Omitted by the other platforms and by refund rows, stored as null.
   */
  customer_vat_number?: string | null
  /**
   * Shopify: no line of the order needs shipping (digital products,
   * services); a refund row takes its order's. Omitted by the other
   * platforms, stored as false.
   */
  ships_nothing?: boolean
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
}
