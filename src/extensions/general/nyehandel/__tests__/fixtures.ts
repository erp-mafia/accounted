import type {
  NyehandelConnection,
  NyehandelOrder,
  NyehandelOrderItem,
  NyehandelPaymentTransaction,
  NyehandelReturn,
} from '../types'

/** Invented data only. The identifier is a UUID, as in the store's admin. */
export const IDENTIFIER = '00000000-0000-4000-8000-00000000beef'

export const sek = (amount: number) => ({ amount, currency_iso: 'SEK' })

export function makeItem(overrides: Partial<NyehandelOrderItem> = {}): NyehandelOrderItem {
  return { id: 11, type: 'physical', sku: 'EX-1', name: 'Exempelvara', quantity: 1, vat_rate: 25, total: sek(100), ...overrides }
}

export function makePayment(overrides: Partial<NyehandelPaymentTransaction> = {}): NyehandelPaymentTransaction {
  return {
    id: 901,
    type: 'payment',
    status: 'COMPLETED',
    amount: sek(125),
    created_at: '2026-12-02T10:15:00+01:00',
    ...overrides,
  }
}

/** A paid order of one line at 25 %: 100 + 25 = 125 kr. Its payment covers the total it is given. */
export function makeOrder(overrides: Partial<NyehandelOrder> = {}): NyehandelOrder {
  const total = overrides.total_incl_vat ?? sek(125)
  return {
    id: 1001,
    number: '#000123',
    status: 'deliverable',
    type: 'web',
    customer: { email: 'kund@example.test', organization_number: null },
    currency_iso: 'SEK',
    billing_address: {
      company_name: null,
      firstname: 'Test',
      lastname: 'Testsson',
      co_address: null,
      address: 'Exempelgatan 1',
      address2: null,
      postcode: '111 11',
      city: 'Exempelstad',
      country: 'SE',
      vat_number: null,
    },
    shipping_address: { country: 'SE' },
    shipping_by_vat_rate: [],
    payment_method_id: 5,
    payment_price: sek(0),
    payment_vat_rate: null,
    giftcard_payments_incl_vat: sek(0),
    payment_reference: 'ref-1',
    payment_transactions: [makePayment({ amount: total })],
    items: [makeItem()],
    vat: sek(25),
    total_incl_vat: sek(125),
    approved_at: '2026-12-02T10:15:00+01:00',
    created_at: '2026-12-02T10:14:00+01:00',
    updated_at: '2026-12-02T10:15:00+01:00',
    returns: [],
    ...overrides,
  }
}

/**
 * The figures of a real answer, with invented names: four decimals, two rates,
 * shipping and a payment fee. The customer paid 503,42 kr; nothing in the
 * answer is rounded to the öre, and 3 x 71,20 is not the line's 213,6037.
 */
export function makeFourDecimalOrder(overrides: Partial<NyehandelOrder> = {}): NyehandelOrder {
  return makeOrder({
    type: 'manual',
    items: [
      makeItem({ id: 1, name: 'Exempelmugg', vat_rate: 25, quantity: 1, total: sek(159.2) }),
      makeItem({ id: 2, name: 'Exempelbok', vat_rate: 6, quantity: 3, total: sek(213.6037) }),
    ],
    shipping_by_vat_rate: [{ vat_rate: 25, price: sek(39.2), vat: sek(9.8) }],
    payment_price: sek(23.2),
    payment_vat_rate: 25,
    vat: sek(68.2162),
    total_incl_vat: sek(503.4199),
    payment_transactions: [makePayment({ amount: sek(503.4199), created_at: '2026-12-16T16:12:05+01:00' })],
    ...overrides,
  })
}

export function makeReturn(overrides: Partial<NyehandelReturn> = {}): NyehandelReturn {
  return {
    id: 71,
    refund_id: 801,
    total_refund_incl_vat: sek(125),
    shipping_refund_incl_vat: sek(0),
    payment_fee_refund_incl_vat: sek(0),
    refund_items: [{ order_item_id: 11, refunded_incl_vat: sek(125) }],
    refunded_at: '2026-12-10T09:00:00+01:00',
    created_at: '2026-12-09T09:00:00+01:00',
    ...overrides,
  }
}

/**
 * The refund a real store recorded on that order: everything back but 39 kr of
 * return cost, which is already off the first line (199 - 39 = 160). The
 * order's updated_at stayed before it, and no transaction was added.
 */
export function makeFourDecimalReturn(overrides: Partial<NyehandelReturn> = {}): NyehandelReturn {
  return makeReturn({
    id: 1,
    status: 'refunded',
    refund_id: 1,
    total_refund_incl_vat: sek(359.94),
    shipping_refund_incl_vat: sek(49),
    payment_fee_refund_incl_vat: sek(0),
    refund_items: [
      { order_item_id: 1, refunded_incl_vat: sek(160) },
      { order_item_id: 2, refunded_incl_vat: sek(150.94) },
    ],
    refunded_at: '2026-12-16T16:14:05+01:00',
    created_at: '2026-12-16T16:14:05+01:00',
    ...overrides,
  })
}

export const METHODS = new Map([
  [5, { gateway: 'kustom', name: 'Kustom Checkout' }],
  [6, { gateway: 'offline', name: 'Testbetalning' }],
])

export function makeConnection(overrides: Partial<NyehandelConnection> = {}): NyehandelConnection {
  return {
    id: 'conn-1',
    company_id: 'company-1',
    user_id: 'user-1',
    store_identifier: IDENTIFIER,
    client_id_encrypted: 'enc:id',
    client_secret_encrypted: 'enc:secret',
    status: 'active',
    transaction_sync_enabled: true,
    last_order_synced_at: '2026-12-01T00:00:00.000Z',
    sync_resume: null,
    late_pass_after_id: null,
    error_message: null,
    connected_at: '2026-11-01T00:00:00.000Z',
    disconnected_at: null,
    created_at: '2026-11-01T00:00:00.000Z',
    updated_at: '2026-12-01T00:00:00.000Z',
    ...overrides,
  }
}
