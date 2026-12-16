/**
 * How far back an explicit backfill (POST /backfill) may reach: our own floor,
 * the same as the other shop feeds. Lives here so the client panel can bound
 * its date picker without importing the server-side sync module.
 */
export const MAX_BACKFILL_YEARS = 3

/**
 * Where a slice of the sync window stopped before it was read to its end
 * (lib/order-sync). Every order of the slice with an id up to after_id is
 * stored, so the next run goes on from there.
 */
export interface NyehandelSyncResume {
  /** The slice's exclusive start (ISO, UTC, whole second). */
  from: string
  /** The slice's inclusive end (ISO, UTC, whole second). */
  through: string
  /** The last order id written with nothing before it missing. */
  after_id: number
}

/** Row shape of public.nyehandel_connections. */
export interface NyehandelConnection {
  id: string
  company_id: string
  user_id: string
  /** The store's X-Identifier in Nyehandel (a UUID in its admin), trimmed and lower-cased. */
  store_identifier: string
  client_id_encrypted: string | null
  client_secret_encrypted: string | null
  /**
   * 'active' once one real read proved that identifier, client id and secret
   * belong together; 'revoked' when a person disconnected the store or
   * Nyehandel stopped accepting the credentials.
   */
  status: 'active' | 'revoked'
  /** The nightly order feed (the manual sync button ignores it). */
  transaction_sync_enabled: boolean
  /** Sync cursor: every order updated up to this moment has been read. */
  last_order_synced_at: string | null
  sync_resume: NyehandelSyncResume | null
  /**
   * Where the pass for late refunds and payments stopped (lib/order-sync): the
   * last order id it read. Null when it last read its whole window.
   */
  late_pass_after_id: number | null
  error_message: string | null
  connected_at: string | null
  disconnected_at: string | null
  created_at: string
  updated_at: string
}

/** One connection as GET /status lists it: never the encrypted credentials. */
export type NyehandelConnectionStatus = Pick<
  NyehandelConnection,
  | 'id'
  | 'status'
  | 'store_identifier'
  | 'error_message'
  | 'connected_at'
  | 'transaction_sync_enabled'
  | 'last_order_synced_at'
>

/**
 * What a store is called where a person reads it. The feed's two scopes read
 * no store name, and the identifier is a UUID: its first part tells two stores
 * apart. An identifier in plain words is shown as it is.
 */
export function storeLabelOf(identifier: string): string {
  const uuid = /^([0-9a-f]{8})-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.exec(identifier)
  return uuid ? `Nyehandel ${uuid[1]}` : identifier
}

/** An amount in major units, up to four decimals. */
export interface NyehandelMoney {
  amount: number
  currency_iso: string | null
}

export interface NyehandelAddress {
  company_name?: string | null
  firstname?: string | null
  lastname?: string | null
  co_address?: string | null
  address?: string | null
  address2?: string | null
  postcode?: string | null
  city?: string | null
  /** ISO 3166-1 alpha-2. */
  country?: string | null
  vat_number?: string | null
}

/**
 * One order line. `total` excludes VAT and is after the line's discount; a
 * discount on the whole order is a line of its own (type discount). A
 * package's parts (package_items) are shares of its total, never added to it,
 * so they are not read.
 */
export interface NyehandelOrderItem {
  id: number
  /** physical, digital, package, discount or pet (a deposit). */
  type: string
  sku?: string | null
  name?: string | null
  quantity: number
  /** Percent. */
  vat_rate: number
  total: NyehandelMoney
}

/** The shipping fee at one VAT rate; `price` excludes VAT. */
export interface NyehandelShippingRate {
  vat_rate: number
  price: NyehandelMoney
  vat: NyehandelMoney
}

export interface NyehandelPaymentTransaction {
  id: number
  /** Recorded type, e.g. payment or giftcard. A refund may leave none (NyehandelReturn). */
  type: string | null
  /** COMPLETED on a payment that went through; the others are not documented (lib/payment-state). */
  status: string | null
  amount: NyehandelMoney
  created_at: string | null
}

/** What one order line got back, VAT included. */
export interface NyehandelRefundItem {
  order_item_id: number
  refunded_incl_vat: NyehandelMoney
}

/**
 * One return of the order (include=returns). refund_id is null until a refund
 * is recorded. The refunded amounts are after the return cost was deducted.
 * Returns are the only place a refund is stated: it adds no payment
 * transaction and does not change the order's updated_at.
 */
export interface NyehandelReturn {
  id: number
  /** 'refunded' once a refund is recorded; refund_id is what the feed reads. */
  status?: string
  refund_id: number | null
  total_refund_incl_vat: NyehandelMoney | null
  shipping_refund_incl_vat: NyehandelMoney | null
  payment_fee_refund_incl_vat: NyehandelMoney | null
  refund_items: NyehandelRefundItem[] | null
  refunded_at: string | null
  created_at: string | null
}

/**
 * The fields of a v3 order the feed reads, and no others. The payload holds
 * more about the buyer: customer.ssn (a personal identity number), phone
 * numbers and free text. None of it is needed to book a sale, so it is left
 * out of this type on purpose; never add customer.ssn, and never log or store
 * an order as it was sent.
 */
export interface NyehandelOrder {
  id: number
  /** The number the store and its customer see, e.g. "#000123". */
  number: string
  status: string
  /** web, manual, external, slave, sello or cash_register. */
  type: string
  customer?: {
    email?: string | null
    organization_number?: string | null
  } | null
  currency_iso: string
  billing_address?: NyehandelAddress | null
  shipping_address?: NyehandelAddress | null
  /** Empty when shipping is free. */
  shipping_by_vat_rate?: NyehandelShippingRate[]
  payment_method_id: number | null
  /** The payment fee, excluding VAT. */
  payment_price?: NyehandelMoney | null
  /** Null without a fee. */
  payment_vat_rate?: number | null
  /** Part of total_incl_vat. */
  giftcard_payments_incl_vat?: NyehandelMoney | null
  payment_reference?: string | null
  payment_transactions?: NyehandelPaymentTransaction[]
  items?: NyehandelOrderItem[]
  /** All VAT: lines, shipping and payment fee. */
  vat: NyehandelMoney
  /** What the customer pays. */
  total_incl_vat: NyehandelMoney
  approved_at?: string | null
  created_at: string | null
  updated_at: string | null
  returns?: NyehandelReturn[]
}

/** What the feed reads of a payment method. */
export interface NyehandelPaymentMethod {
  /** The payment provider, e.g. kustom or swish; offline for the store's own methods. */
  gateway: string | null
  name: string | null
}
