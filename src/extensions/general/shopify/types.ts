/**
 * How far back an explicit backfill (POST /backfill) may reach. Our own floor,
 * same as Zettle's: far enough to cover the years anyone still books, short
 * enough that a mistyped year cannot ask for an unbounded scan. Note that
 * Shopify itself only returns orders older than 60 days to apps holding the
 * read_all_orders scope; a backfill past that on a read_orders-only app comes
 * back empty, not as an error. Lives here so the client panel can bound its
 * date picker without importing the server-side sync module.
 */
export const MAX_BACKFILL_YEARS = 3

/** Row shape of public.shopify_connections. */
export interface ShopifyConnection {
  id: string
  company_id: string
  user_id: string
  /** Normalized myshopify.com domain, lowercased, no scheme/path. */
  shop_domain: string
  shop_name: string | null
  /**
   * Dev Dashboard custom-app credentials (client credentials grant). Shopify
   * discontinued revealable admin API tokens for new custom apps on
   * 2026-01-01; the merchant pastes the app's client id/secret instead and
   * the server exchanges them for a short-lived (24h) access token per run.
   */
  client_id_encrypted: string | null
  client_secret_encrypted: string | null
  status: 'pending' | 'active' | 'revoked' | 'error'
  /** ISO 4217 shop currency read at connect time. */
  currency: string | null
  /** Opt-in: nightly order-feed cron (the manual sync button ignores it). */
  transaction_sync_enabled: boolean
  /** Order-polling cursor (max updatedAt processed). */
  last_order_synced_at: string | null
  error_message: string | null
  connected_at: string | null
  disconnected_at: string | null
  created_at: string
  updated_at: string
}

/** One connection as GET /api/extensions/ext/shopify/status lists it. */
export type ShopifyConnectionStatus = Pick<
  ShopifyConnection,
  | 'id'
  | 'status'
  | 'shop_domain'
  | 'shop_name'
  | 'currency'
  | 'error_message'
  | 'connected_at'
  | 'transaction_sync_enabled'
  | 'last_order_synced_at'
>

/**
 * GraphQL MoneyBag, shop-currency side only. Amounts are decimal strings in
 * major units for every currency (also zero-decimal ones like JPY), so
 * parseFloat is correct universally: never divide by 100.
 */
export interface ShopifyMoneyBag {
  shopMoney: { amount: string; currencyCode: string }
}

/**
 * One payment transaction of an order (OrderTransaction): an attempt, an
 * authorization, a capture, a refund. Kind and status are Shopify's enum
 * values (SALE, CAPTURE, ...; SUCCESS, FAILURE, ...).
 */
export interface ShopifyOrderTransaction {
  kind: string
  status: string
  /** The gateway handle, as paymentGatewayNames lists it; null when Shopify has none. */
  gateway: string | null
}

/** One tax charged on the order or on one of its parts. */
export interface ShopifyTaxLine {
  /** Rate as a percent (25.0); null on legacy rows where Shopify omits it. */
  ratePercentage: number | null
  /** Tax amount charged at this rate. */
  priceSet: ShopifyMoneyBag
}

/** One line a refund takes back: a product line or a shipping line of the order. */
export interface ShopifyRefundPart {
  /** What the line paid back. Shopify does not say whether the VAT is in it. */
  subtotalSet: ShopifyMoneyBag
  /** The VAT in what the line paid back. */
  taxSet: ShopifyMoneyBag
  /** The taxes of the order line it returns, for the line's rate. */
  taxLines: ShopifyTaxLine[]
}

/** Minimal refund shape; Shopify returns refunds inline on the order. */
export interface ShopifyRefund {
  legacyResourceId: string
  createdAt: string
  totalRefundedSet: ShopifyMoneyBag
  /**
   * The lines the refund takes back, read in a follow-up request only for a
   * partial refund of an order with several VAT rates (needsRefundParts);
   * empty when no line was returned. Absent otherwise, and when the lines
   * could not be read whole.
   */
  parts?: ShopifyRefundPart[]
}

/** One product line of an order. */
export interface ShopifyLineItem {
  name: string
  quantity: number
  /**
   * Line total after line-level discounts (cart-level discount allocations
   * are NOT subtracted). Includes tax iff the order's taxesIncluded is true.
   */
  discountedTotalSet: ShopifyMoneyBag
  taxLines: ShopifyTaxLine[]
  /**
   * The variant's "physical product" flag: false for digital products and
   * services. Optional so a row without it reads as "may ship".
   */
  requiresShipping?: boolean
}

/** One shipping line of an order. */
export interface ShopifyShippingLine {
  title: string | null
  /** Shipping price after discounts; includes tax iff taxesIncluded. */
  discountedPriceSet: ShopifyMoneyBag
  taxLines: ShopifyTaxLine[]
}

/**
 * Minimal GraphQL Admin API order shape consumed by the feed. All timestamps
 * are ISO 8601 UTC with a Z suffix.
 */
export interface ShopifyOrder {
  /** Numeric order id as a string; stable join key for external_id. */
  legacyResourceId: string
  /** Display name incl. the # prefix (e.g. "#1042"); plugins can renumber. */
  name: string
  /** Test-gateway order (dev stores, Bogus Gateway); never real revenue. */
  test: boolean
  /** When the order was created in Shopify; the row's order_date. */
  createdAt: string
  /** When payment was captured; the row's paid_date. */
  processedAt: string
  updatedAt: string
  displayFinancialStatus: string | null
  /**
   * When the order was cancelled in Shopify; null when it was not. A
   * cancelled order's row gets the status 'cancelled' (the Orders page shows
   * it as Avbruten), whatever its financial status.
   */
  cancelledAt: string | null
  /**
   * Every gateway used on the order, failed attempts included, so it does
   * not say which one took the money when it lists more than one. The
   * payment method (the store's account map key) is one of these names.
   */
  paymentGatewayNames: string[]
  /**
   * The order's transactions, read in a follow-up request only for a paid
   * order listing more than one gateway (orderTender); absent otherwise, and
   * when the list could not be read whole.
   */
  transactions?: ShopifyOrderTransaction[]
  /**
   * Whether the store's prices include tax (typical Swedish B2C store).
   * Governs how line/shipping totals decompose into net + tax.
   */
  taxesIncluded: boolean
  /** Grand total actually charged (gross, incl. tax and shipping). */
  totalPriceSet: ShopifyMoneyBag
  /** Per-rate tax charged on the whole order; the vat_breakdown source. */
  taxLines: ShopifyTaxLine[]
  /**
   * Destination only: the shipping address's country code, nothing else from
   * the address. Null when the order ships nowhere (digital goods, local
   * pickup) or the store withholds addresses from the app (protected
   * customer data); absent when the run stopped asking after such a refusal.
   */
  shippingAddress?: { countryCodeV2: string | null } | null
  /**
   * The billing address's country code, nothing else from the address. Read
   * only for an order with nothing to ship (#98); null/absent exactly as
   * shippingAddress (same protected field, same grant).
   */
  billingAddress?: { countryCodeV2: string | null } | null
  /** First page of line items; hasNextPage means the snapshot is incomplete. */
  lineItems: { pageInfo: { hasNextPage: boolean }; nodes: ShopifyLineItem[] }
  shippingLines: { pageInfo: { hasNextPage: boolean }; nodes: ShopifyShippingLine[] }
  refunds: ShopifyRefund[]
}

/** Shop metadata read at connect time. */
export interface ShopifyShopInfo {
  name: string | null
  /** ISO 4217 shop currency. */
  currency: string | null
}

/** A MoneyV2 the payout queries read. */
export interface ShopifyMoney {
  amount: string
  currencyCode?: string
}

/**
 * A Shopify Payments payout (ShopifyPaymentsPayout) with its summary per
 * transaction type: gross and fee for charges, refunds, adjustments,
 * reserved funds, retried payouts and advances. Read with
 * read_shopify_payments_payouts (and read_shopify_payments_accounts for the
 * account it hangs on); payout-sync.ts turns it into a payout record.
 */
export interface ShopifyPayout {
  legacyResourceId: string
  issuedAt: string
  /** SCHEDULED, IN_TRANSIT, PAID, FAILED, CANCELED. */
  status: string
  /** DEPOSIT into the bank account, or WITHDRAWAL back to Shopify Payments. */
  transactionType: string
  net: Required<ShopifyMoney>
  summary: {
    adjustmentsFee: ShopifyMoney
    adjustmentsGross: ShopifyMoney
    advanceFees: ShopifyMoney
    advanceGross: ShopifyMoney
    chargesFee: ShopifyMoney
    chargesGross: ShopifyMoney
    refundsFee: ShopifyMoney
    refundsFeeGross: ShopifyMoney
    reservedFundsFee: ShopifyMoney
    reservedFundsGross: ShopifyMoney
    retriedPayoutsFee: ShopifyMoney
    retriedPayoutsGross: ShopifyMoney
  }
}
