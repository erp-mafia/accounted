import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'

const listOrdersPage = vi.fn()
const listOrderRefunds = vi.fn()

vi.mock('../lib/api-client', () => ({
  listOrdersPage: (...args: unknown[]) => listOrdersPage(...args),
  listOrderRefunds: (...args: unknown[]) => listOrderRefunds(...args),
  isRevokedCredentialsError: (error: unknown) =>
    error instanceof Error && error.message === 'REVOKED',
  WC_PAGE_SIZE: 100,
}))

vi.mock('@/lib/webshop-orders/ingest', () => ({
  upsertWebshopOrders: vi.fn(),
  removeWebshopOrders: vi.fn(),
}))

import { removeWebshopOrders, upsertWebshopOrders } from '@/lib/webshop-orders/ingest'
import type { WebshopOrderUpsert } from '@/lib/webshop-orders/types'
import { encryptCredential } from '../lib/credentials'
import {
  WOOCOMMERCE_IMPORT_SOURCE,
  buildRefundVatBreakdown,
  buildVatBreakdown,
  extractOrgnr,
  extractVatNumber,
  mapOrderToWebshopRow,
  mapRefundToWebshopRow,
  orderImports,
  orderIsPaid,
  orderCurrency,
  orderRemoves,
  syncWooCommerceOrders,
  wooOrderExternalId,
  wooRefundExternalId,
  wooStoreScope,
  resolveWindowStartIso,
} from '../lib/order-sync'
import type { WooCommerceConnection, WooOrder, WooRefund } from '../types'

process.env.WOOCOMMERCE_CREDENTIALS_ENCRYPTION_KEY = 'test-key'

const emptyUpsertResult = {
  inserted: 0,
  updated: 0,
  unchanged: 0,
  frozenFlagged: 0,
  crossMarked: 0,
  errors: 0,
}

function makeConnection(overrides: Partial<WooCommerceConnection> = {}): WooCommerceConnection {
  return {
    id: 'conn-1',
    company_id: 'company-1',
    user_id: 'user-1',
    store_url: 'https://shop.example.se',
    store_name: 'Testbutiken',
    consumer_key_encrypted: encryptCredential('ck_test'),
    consumer_secret_encrypted: encryptCredential('cs_test'),
    key_permissions: 'read',
    status: 'active',
    oauth_state: null,
    browser_confirmed_at: '2026-07-01T00:00:00.000Z',
    currency: 'SEK',
    prices_include_tax: true,
    wc_version: '9.9.5',
    transaction_sync_enabled: true,
    last_order_synced_at: null,
    error_message: null,
    connected_at: '2026-07-01T00:00:00.000Z',
    disconnected_at: null,
    created_at: '2026-07-01T00:00:00.000Z',
    updated_at: '2026-07-01T00:00:00.000Z',
    ...overrides,
  }
}

function makeOrder(overrides: Partial<WooOrder> = {}): WooOrder {
  return {
    id: 1042,
    number: '1042',
    status: 'processing',
    currency: 'sek',
    total: '1250.00',
    total_tax: '250.00',
    prices_include_tax: true,
    date_created_gmt: '2026-08-01T09:00:00',
    date_modified_gmt: '2026-08-01T09:05:00',
    date_paid_gmt: '2026-08-01T09:04:30',
    payment_method: 'stripe',
    payment_method_title: 'Kortbetalning',
    transaction_id: 'pi_abc123',
    refunds: [],
    billing: {
      first_name: 'Test',
      last_name: 'Person',
      company: 'Testbolaget AB',
      email: 'kund@example.se',
    },
    line_items: [
      {
        id: 1,
        name: 'Produkt A',
        quantity: 2,
        total: '1000.00',
        total_tax: '250.00',
        taxes: [{ id: 3, total: '250.00' }],
      },
    ],
    tax_lines: [
      { rate_id: 3, rate_percent: 25, label: 'Moms 25%', tax_total: '250.00', shipping_tax_total: '0.00' },
    ],
    shipping_lines: [],
    meta_data: [],
    ...overrides,
  }
}

/**
 * Minimal chainable supabase mock covering the sync's query patterns, with an
 * in-memory extension_data keyed by `key` (the skipped-orders list). Each row
 * carries an updated_at that bumps on every write, like the table's trigger,
 * and conditional updates/deletes match zero rows once it has moved.
 * `beforeExtensionWrite` runs just before each list write, where a concurrent
 * run would land; `concurrentWrite` is that other run's write.
 */
function makeSupabaseMock(
  options: {
    extensionData?: Map<string, unknown>
    failExtensionWrite?: boolean
    beforeExtensionWrite?: (concurrentWrite: (key: string, value: unknown) => void) => void
  } = {},
) {
  const updates: Array<{ table: string; values: Record<string, unknown> }> = []
  const extensionData = options.extensionData ?? new Map<string, unknown>()
  const versions = new Map<string, number>()
  let clock = 0
  const versionOf = (key: string) => `2026-09-30T00:00:00.${String(versions.get(key) ?? 0).padStart(6, '0')}+00:00`
  const store = (key: string, value: unknown) => {
    extensionData.set(key, value)
    versions.set(key, ++clock)
  }
  const concurrentWrite = (key: string, value: unknown) => store(key, value)

  const client = {
    from(table: string) {
      const filters: Record<string, unknown> = {}
      let mode: 'read' | 'update' | 'delete' = 'read'
      let payload: Record<string, unknown> = {}
      const runWrite = async () => {
        options.beforeExtensionWrite?.(concurrentWrite)
        if (options.failExtensionWrite) return { data: null, error: { message: 'boom' } }
        const key = String(filters.key)
        if (!extensionData.has(key) || versionOf(key) !== filters.updated_at) {
          return { data: [], error: null }
        }
        if (mode === 'delete') {
          extensionData.delete(key)
          versions.delete(key)
        } else {
          store(key, payload.value)
        }
        return { data: [{ id: 'row-1' }], error: null }
      }
      const builder = {
        select: () => (table === 'extension_data' && mode !== 'read' ? runWrite() : builder),
        eq: (column: string, value: unknown) => {
          filters[column] = value
          return builder
        },
        maybeSingle: async () => {
          const key = String(filters.key)
          return table === 'extension_data' && extensionData.has(key)
            ? { data: { value: extensionData.get(key), updated_at: versionOf(key) }, error: null }
            : { data: null, error: null }
        },
        update: (values: Record<string, unknown>) => {
          if (table === 'extension_data') {
            mode = 'update'
            payload = values
          } else {
            updates.push({ table, values })
          }
          return builder
        },
        insert: async (row: { key: string; value: unknown }) => {
          options.beforeExtensionWrite?.(concurrentWrite)
          if (options.failExtensionWrite) return { error: { message: 'boom' } }
          if (extensionData.has(row.key)) return { error: { code: '23505', message: 'duplicate' } }
          store(row.key, row.value)
          return { error: null }
        },
        delete: () => {
          mode = 'delete'
          return builder
        },
      }
      return builder
    },
  }
  return { client: client as unknown as SupabaseClient, updates, extensionData }
}

const SKIPPED_KEY = 'skipped_currency_orders:shop.example.se'

function skippedIds(extensionData: Map<string, unknown>): number[] {
  const value = extensionData.get(SKIPPED_KEY) as { orders: Array<{ order_id: number }> } | undefined
  return value?.orders.map((o) => o.order_id) ?? []
}

function storedEntry(orderId: number) {
  return {
    order_id: orderId,
    order_number: String(orderId),
    order_date: '2026-07-15',
    currency: '??',
    first_seen_at: '2026-07-15T00:00:00.000Z',
    last_seen_at: '2026-07-15T00:00:00.000Z',
  }
}

function cursorUpdates(updates: Array<{ table: string; values: Record<string, unknown> }>) {
  return updates.filter(
    (u) => u.table === 'woocommerce_connections' && 'last_order_synced_at' in u.values,
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  // Termination is an empty page; every test starts from a quiet store and
  // enqueues its pages with mockResolvedValueOnce.
  listOrdersPage.mockResolvedValue([])
  listOrderRefunds.mockResolvedValue([])
  vi.mocked(upsertWebshopOrders).mockResolvedValue({ ...emptyUpsertResult })
  vi.mocked(removeWebshopOrders).mockResolvedValue({ removed: 0, errors: 0 })
})

afterEach(() => {
  vi.useRealTimers()
})

describe('frozen external_id formats', () => {
  // ⚠️ These assert the exact persisted formats, now shared between
  // webshop_orders.external_id and the legacy transactions rows the
  // cross-mark joins against. If this test fails, you are about to orphan
  // every previously imported WooCommerce row AND break the legacy overlap
  // join: do not update the expectation without a coordinated backfill.
  it('order id format is frozen', () => {
    expect(wooOrderExternalId('shop.example.se', 1042)).toBe(
      'woo_shop.example.se_order_1042',
    )
  })

  it('refund id format is frozen', () => {
    expect(wooRefundExternalId('shop.example.se', 77)).toBe(
      'woo_shop.example.se_refund_77',
    )
  })

  it('store scope strips exactly the https prefix and keeps host + path', () => {
    expect(wooStoreScope('https://shop.example.se')).toBe('shop.example.se')
    expect(wooStoreScope('https://example.se/butik')).toBe('example.se/butik')
  })

  it('legacy import source constant is frozen', () => {
    expect(WOOCOMMERCE_IMPORT_SOURCE).toBe('woocommerce')
  })
})

describe('orderImports / orderRemoves / orderIsPaid', () => {
  it('every status except trash and failed imports, paid or not', () => {
    expect(orderImports(makeOrder())).toBe(true)
    expect(orderImports(makeOrder({ status: 'pending', date_paid_gmt: null }))).toBe(true)
    expect(orderImports(makeOrder({ status: 'refunded' }))).toBe(true)
    expect(orderImports(makeOrder({ status: 'trash' }))).toBe(false)
    expect(orderImports(makeOrder({ status: 'failed', date_paid_gmt: null }))).toBe(false)
  })

  it('only unpaid failed orders trigger removal of an existing row', () => {
    expect(orderRemoves(makeOrder({ status: 'failed', date_paid_gmt: null }))).toBe(true)
    // A failed order that was at some point paid keeps its row: money moved.
    expect(orderRemoves(makeOrder({ status: 'failed' }))).toBe(false)
    expect(orderRemoves(makeOrder({ status: 'trash', date_paid_gmt: null }))).toBe(false)
    expect(orderRemoves(makeOrder())).toBe(false)
    expect(orderRemoves(makeOrder({ status: 'cancelled' }))).toBe(false)
  })

  it('is_paid follows date_paid', () => {
    expect(orderIsPaid(makeOrder())).toBe(true)
    expect(orderIsPaid(makeOrder({ date_paid_gmt: null }))).toBe(false)
  })
})

describe('mapOrderToWebshopRow', () => {
  const connection = { id: 'conn-1', store_name: 'Testbutiken', currency: 'SEK' }

  it('maps the full booking underlag', () => {
    const rows = mapOrderToWebshopRow(connection, 'shop.example.se', makeOrder())
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      platform: 'woocommerce',
      store_scope: 'shop.example.se',
      store_label: 'Testbutiken',
      connection_id: 'conn-1',
      row_type: 'order',
      external_id: 'woo_shop.example.se_order_1042',
      platform_order_id: '1042',
      order_number: '1042',
      status: 'processing',
      is_paid: true,
      order_date: '2026-08-01',
      paid_date: '2026-08-01',
      currency: 'SEK',
      total: 1250,
      total_tax: 250,
      customer_name: 'Test Person',
      customer_company: 'Testbolaget AB',
      customer_email: 'kund@example.se',
      payment_method: 'stripe',
      payment_method_title: 'Kortbetalning',
      gateway_reference: 'pi_abc123',
    })
    expect(rows[0].vat_breakdown).toEqual([{ rate: 25, net: 1000, tax: 250 }])
    expect(rows[0].line_items).toEqual([
      { name: 'Produkt A', quantity: 2, total: 1000, total_tax: 250, vat_rate: 25 },
    ])
  })

  it('imports unpaid orders with is_paid false and no paid_date', () => {
    const rows = mapOrderToWebshopRow(
      connection,
      's',
      makeOrder({ status: 'pending', date_paid_gmt: null }),
    )
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ is_paid: false, paid_date: null, order_date: '2026-08-01' })
  })

  it('dates an order on the Swedish day, not the GMT day (#58)', () => {
    // _gmt timestamps carry no zone suffix; they are UTC whatever zone the
    // server runs in. Winter time: 23:30 GMT on 31 October is 00:30 on 1
    // November in Stockholm.
    const [winter] = mapOrderToWebshopRow(connection, 's', makeOrder({
      date_created_gmt: '2026-10-31T23:30:00',
      date_paid_gmt: '2026-10-31T23:31:00',
    }))
    expect(winter).toMatchObject({ order_date: '2026-11-01', paid_date: '2026-11-01' })
    // Summer time: 22:30 GMT on 31 August is 00:30 on 1 September.
    const [summer] = mapOrderToWebshopRow(connection, 's', makeOrder({
      date_created_gmt: '2026-08-31T22:30:00',
      date_paid_gmt: '2026-08-31T22:31:00',
    }))
    expect(summer).toMatchObject({ order_date: '2026-09-01', paid_date: '2026-09-01' })
    // 21:30 GMT is still 23:30 on 31 August there.
    const [evening] = mapOrderToWebshopRow(connection, 's', makeOrder({
      date_created_gmt: '2026-08-31T21:30:00',
      date_paid_gmt: null,
    }))
    expect(evening).toMatchObject({ order_date: '2026-08-31', paid_date: null })
  })

  it('dates a refund on the Swedish day too (#58)', () => {
    const [row] = mapRefundToWebshopRow(connection, 's', makeOrder(), {
      id: 78,
      amount: '250.00',
      reason: 'Retur',
      date_created_gmt: '2026-10-31T23:30:00',
    })
    expect(row).toMatchObject({ order_date: '2026-11-01', paid_date: '2026-11-01' })
  })

  it('skips trashed, unparseable-total and zero-total orders', () => {
    expect(mapOrderToWebshopRow(connection, 's', makeOrder({ status: 'trash' }))).toEqual([])
    expect(
      mapOrderToWebshopRow(connection, 's', makeOrder({ total: 'not-a-number' })),
    ).toEqual([])
    // 100% coupon order: paid but zero money; importing it would strand an
    // unbookable row (the engine refuses zero-sum entries).
    expect(mapOrderToWebshopRow(connection, 's', makeOrder({ total: '0.00' }))).toEqual([])
  })

  it('stores the billing country, uppercased, for an order placed without a shipping line', () => {
    const rows = mapOrderToWebshopRow(
      connection,
      's',
      makeOrder({ billing: { first_name: 'A', last_name: 'B', country: 'dk' } }),
    )
    expect(rows[0]).toMatchObject({
      customer_country: 'DK',
      customer_country_taxed: true,
      customer_address_country: 'DK',
    })
  })

  it('stores where the goods go as the country, and keeps the billing country for the invoice customer', () => {
    // Billed in Sweden, shipped to Germany: a distance sale taxed in Germany.
    const [row] = mapOrderToWebshopRow(
      connection,
      's',
      makeOrder({
        billing: { first_name: 'A', country: 'SE' },
        shipping: { country: 'de' },
        shipping_lines: [{ method_title: 'DHL', total: '80.00', total_tax: '20.00' }],
      }),
    )
    expect(row).toMatchObject({
      customer_country: 'DE',
      customer_country_taxed: true,
      customer_address_country: 'SE',
    })

    // Billed in Germany, shipped to a Swedish address: taxed in Sweden.
    const [home] = mapOrderToWebshopRow(
      connection,
      's',
      makeOrder({
        billing: { first_name: 'A', country: 'DE' },
        shipping: { country: 'SE' },
        shipping_lines: [{ method_title: 'Postnord', total: '0.00', total_tax: '0.00' }],
      }),
    )
    expect(home.customer_country).toBe('SE')
    expect(home.customer_address_country).toBe('DE')
  })

  it('never guesses the billing country for goods with a shipping line but no address (a local pickup)', () => {
    const [row] = mapOrderToWebshopRow(
      connection,
      's',
      makeOrder({
        billing: { first_name: 'A', country: 'DK' },
        shipping: { country: '' },
        shipping_lines: [{ method_title: 'Hämta i butik', total: '0.00', total_tax: '0.00' }],
      }),
    )
    expect(row.customer_country).toBeNull()
    expect(row.customer_country_taxed).toBe(true)
    expect(row.customer_address_country).toBe('DK')
  })

  it('never takes the copied address of an order picked up with WooCommerce\'s pickup method', () => {
    // The classic checkout copies billing into shipping, so a German billing
    // address shows up as the shipping country of a pickup in Sweden.
    // legacy_local_pickup: core's own list (woocommerce_local_pickup_methods) names it too.
    for (const method_id of ['local_pickup', 'pickup_location', 'legacy_local_pickup']) {
      const [row] = mapOrderToWebshopRow(
        connection,
        's',
        makeOrder({
          billing: { first_name: 'A', country: 'DE' },
          shipping: { country: 'DE' },
          shipping_lines: [{ method_id, method_title: 'Hämta i butik', total: '0.00', total_tax: '0.00' }],
        }),
      )
      expect(row.customer_country).toBeNull()
      expect(row.customer_country_taxed).toBe(true)
      expect(row.customer_address_country).toBe('DE')
    }

    // A pickup line beside a line that ships: the shipping address counts.
    const [mixed] = mapOrderToWebshopRow(
      connection,
      's',
      makeOrder({
        billing: { first_name: 'A', country: 'SE' },
        shipping: { country: 'DE' },
        shipping_lines: [
          { method_id: 'local_pickup', total: '0.00', total_tax: '0.00' },
          { method_id: 'flat_rate', method_title: 'DHL', total: '80.00', total_tax: '20.00' },
        ],
      }),
    )
    expect(mixed.customer_country).toBe('DE')
  })

  it('stores that nothing ships on an order of digital products only, on its refund too', () => {
    const digital = {
      needs_processing: false,
      shipping_lines: [],
      billing: { first_name: 'A', country: 'DE' },
      line_items: [{ id: 1, name: 'E-bok', quantity: 1, total: '100.00', total_tax: '0.00', taxes: [], sku: '' }],
    }
    const shipsNothing = (overrides: Partial<WooOrder>) =>
      mapOrderToWebshopRow(connection, 's', makeOrder({ ...digital, ...overrides }))[0].ships_nothing
    expect(shipsNothing({})).toBe(true)
    expect(mapRefundToWebshopRow(connection, 's', makeOrder(digital), {
      id: 80, amount: '10.00', reason: '', date_created_gmt: '2026-08-03T10:00:00',
    })[0].ships_nothing).toBe(true)

    // A line that is not a virtual, downloadable product, or a store that does not say (before WooCommerce 6.6).
    expect(shipsNothing({ needs_processing: true })).toBe(false)
    expect(shipsNothing({ needs_processing: undefined })).toBe(false)
    // A plugin that completes every order by itself says the same of goods, which have a shipping line.
    expect(shipsNothing({ shipping_lines: [{ method_id: 'free_shipping', total: '0.00', total_tax: '0.00' }] })).toBe(false)
    // Older WooCommerce skips a deleted product (sku null) when it answers, and says the same of an order of fees only.
    expect(shipsNothing({ line_items: [...digital.line_items, { ...digital.line_items[0], id: 2, sku: null }] })).toBe(false)
    expect(shipsNothing({ line_items: [], fee_lines: [{ name: 'Avgift', total: '100.00', total_tax: '0.00' }] })).toBe(false)
  })

  it('gives a refund row its order\'s country and reading', () => {
    const [refundRow] = mapRefundToWebshopRow(
      connection,
      's',
      makeOrder({
        billing: { first_name: 'A', country: 'SE' },
        shipping: { country: 'FI' },
        shipping_lines: [{ method_title: 'Posti', total: '80.00', total_tax: '20.00' }],
      }),
      { id: 79, amount: '250.00', reason: 'Retur', date_created_gmt: '2026-08-03T10:00:00' },
    )
    expect(refundRow.customer_country).toBe('FI')
    expect(refundRow.customer_country_taxed).toBe(true)
    expect(refundRow.customer_address_country).toBeUndefined()
  })

  it('captures the billing address for the invoice customer, trimmed, blank as null', () => {
    const [row] = mapOrderToWebshopRow(
      connection,
      's',
      makeOrder({
        billing: {
          first_name: 'A',
          last_name: 'B',
          address_1: ' Storgatan 1 ',
          address_2: '  ',
          postcode: '111 22',
          city: 'Stockholm',
          country: 'SE',
        },
      }),
    )
    expect(row).toMatchObject({
      customer_address_line1: 'Storgatan 1',
      customer_address_line2: null,
      customer_postal_code: '111 22',
      customer_city: 'Stockholm',
    })

    // A store that withholds the address, or a plugin that sends it as
    // something other than text, leaves the fields empty.
    const [bare] = mapOrderToWebshopRow(
      connection,
      's',
      makeOrder({
        billing: { first_name: 'A', postcode: 11122 as unknown as string },
      }),
    )
    expect(bare).toMatchObject({
      customer_address_line1: null,
      customer_address_line2: null,
      customer_postal_code: null,
      customer_city: null,
    })
  })

  it("captures the buyer's VAT number from the order meta, off refund rows", () => {
    const order = makeOrder({ meta_data: [{ key: '_billing_vat_number', value: 'DE123456789' }] })
    expect(mapOrderToWebshopRow(connection, 's', order)[0].customer_vat_number).toBe('DE123456789')
    expect(mapOrderToWebshopRow(connection, 's', makeOrder())[0].customer_vat_number).toBeNull()
    const [refundRow] = mapRefundToWebshopRow(connection, 's', order, {
      id: 78,
      amount: '250.00',
      reason: 'Retur',
      date_created_gmt: '2026-08-03T10:00:00',
    })
    expect(refundRow.customer_vat_number).toBeUndefined()
  })

  it('keeps the billing address off refund rows: a refund never becomes an invoice', () => {
    const [refundRow] = mapRefundToWebshopRow(
      connection,
      's',
      makeOrder({ billing: { first_name: 'A', address_1: 'Storgatan 1', postcode: '111 22', city: 'Stockholm' } }),
      { id: 78, amount: '250.00', reason: 'Retur', date_created_gmt: '2026-08-03T10:00:00' },
    )
    expect(refundRow.customer_address_line1).toBeUndefined()
    expect(refundRow.customer_city).toBeUndefined()
  })

  it('snapshots shipping and fee lines so the invoice conversion covers order.total', () => {
    const rows = mapOrderToWebshopRow(
      connection,
      's',
      makeOrder({
        shipping_lines: [
          { method_title: 'Postnord', total: '80.00', total_tax: '20.00', taxes: [{ id: 3, total: '20.00' }] },
        ],
        fee_lines: [
          { name: 'Fakturaavgift', total: '25.00', total_tax: '6.25', taxes: [{ id: 3, total: '6.25' }] },
        ],
      }),
    )
    expect(rows[0].line_items.map((i) => i.name)).toEqual([
      'Produkt A',
      'Postnord',
      'Fakturaavgift',
    ])
    expect(rows[0].line_items[1]).toMatchObject({ total: 80, total_tax: 20, vat_rate: 25 })
    expect(rows[0].line_items[2]).toMatchObject({ total: 25, total_tax: 6.25, vat_rate: 25 })
  })

  it('sums inline refund totals into refunded_total', () => {
    const rows = mapOrderToWebshopRow(
      connection,
      's',
      makeOrder({ refunds: [{ id: 77, reason: '', total: '-250.00' }] }),
    )
    expect(rows[0].refunded_total).toBe(250)
  })
})

describe('order currency', () => {
  const connection = { id: 'conn-1', store_name: 'Testbutiken', currency: 'SEK' }
  const refund: WooRefund = {
    id: 77,
    amount: '250.00',
    reason: 'Retur',
    date_created_gmt: '2026-08-03T10:00:00',
  }

  it('keeps an ISO code, whatever its case', () => {
    expect(mapOrderToWebshopRow(connection, 's', makeOrder({ currency: 'SEK' }))[0].currency).toBe('SEK')
    expect(mapOrderToWebshopRow(connection, 's', makeOrder({ currency: 'sek' }))[0].currency).toBe('SEK')
    // A code other than the store's is kept as-is: multi-currency stores.
    expect(mapOrderToWebshopRow(connection, 's', makeOrder({ currency: 'EUR' }))[0].currency).toBe('EUR')
  })

  it('reads the HTML-encoded store currency symbol as the store currency', () => {
    // "&#107;&#114;" is "kr", the SEK symbol as WooCommerce stores it.
    const rows = mapOrderToWebshopRow(connection, 's', makeOrder({ currency: '&#107;&#114;' }))
    expect(rows).toHaveLength(1)
    expect(rows[0].currency).toBe('SEK')
    expect(mapOrderToWebshopRow(connection, 's', makeOrder({ currency: ' kr ' }))[0].currency).toBe('SEK')
    expect(
      mapRefundToWebshopRow(connection, 's', makeOrder({ currency: '&#107;&#114;' }), refund)[0]
        .currency,
    ).toBe('SEK')
  })

  it('refuses a symbol that is not the store currency: the euro sign never becomes SEK', () => {
    for (const currency of ['&euro;', '&#8364;', '\u20ac']) {
      expect(orderCurrency(connection, makeOrder({ currency }))).toBeNull()
      expect(mapOrderToWebshopRow(connection, 's', makeOrder({ currency }))).toEqual([])
      expect(mapRefundToWebshopRow(connection, 's', makeOrder({ currency }), refund)).toEqual([])
    }
  })

  it('refuses a symbol when the store currency is unknown, and garbage outright', () => {
    const noStoreCurrency = { ...connection, currency: null }
    expect(orderCurrency(noStoreCurrency, makeOrder({ currency: '&#107;&#114;' }))).toBeNull()
    expect(orderCurrency(connection, makeOrder({ currency: '' }))).toBeNull()
    expect(orderCurrency(connection, makeOrder({ currency: 'XX' }))).toBeNull()
    expect(orderCurrency(connection, makeOrder({ currency: 'ABC' }))).toBeNull()
  })
})

describe('mapRefundToWebshopRow', () => {
  const connection = { id: 'conn-1', store_name: 'Testbutiken', currency: 'SEK' }
  const refund: WooRefund = {
    id: 77,
    amount: '250.00',
    reason: 'Retur',
    date_created_gmt: '2026-08-03T10:00:00',
  }

  it('maps a refund to a negative row parented by external id, with PRORATED VAT', () => {
    const rows = mapRefundToWebshopRow(connection, 'shop.example.se', makeOrder(), refund)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      row_type: 'refund',
      parent_external_id: 'woo_shop.example.se_order_1042',
      external_id: 'woo_shop.example.se_refund_77',
      order_number: '1042',
      order_date: '2026-08-03',
      total: -250,
      // 250 of a 1250 order (net 1000 + moms 250): the reversal carries the
      // sale's mix. A zero here would leave ruta 10 over-declared (the
      // skeptic's counterexample ledger).
      total_tax: -50,
      is_paid: true,
    })
    expect(rows[0].vat_breakdown).toEqual([{ rate: 25, net: 200, tax: 50 }])
  })

  it('skips zero-amount refunds', () => {
    expect(
      mapRefundToWebshopRow(connection, 's', makeOrder(), { ...refund, amount: '0' }),
    ).toEqual([])
  })
})

describe('buildRefundVatBreakdown', () => {
  it('prefers the refund\'s own line allocation over proration', () => {
    const refundWithLines: WooRefund = {
      id: 78,
      amount: '125.00',
      reason: '',
      date_created_gmt: '2026-08-03T10:00:00',
      line_items: [
        { id: 9, total: '-100.00', total_tax: '-25.00', taxes: [{ id: 3, total: '-25.00' }] },
      ],
    }
    expect(buildRefundVatBreakdown(makeOrder(), refundWithLines)).toEqual({
      breakdown: [{ rate: 25, net: 100, tax: 25 }],
      totalTax: 25,
    })
  })

  it('prorates a mixed-rate order for amount-only refunds', () => {
    const order = makeOrder({
      total: '1000.00',
      total_tax: '160.00',
      line_items: [
        { id: 1, name: 'A', quantity: 1, total: '500.00', total_tax: '125.00', taxes: [{ id: 3, total: '125.00' }] },
        { id: 2, name: 'B', quantity: 1, total: '340.00', total_tax: '35.00', taxes: [{ id: 4, total: '35.00' }] },
      ],
      tax_lines: [
        { rate_id: 3, rate_percent: 25, tax_total: '125.00', shipping_tax_total: '0.00' },
        { rate_id: 4, rate_percent: 12, tax_total: '35.00', shipping_tax_total: '0.00' },
      ],
    })
    const halfRefund: WooRefund = {
      id: 79,
      amount: '500.00',
      reason: '',
      date_created_gmt: '2026-08-03T10:00:00',
    }
    const { breakdown, totalTax } = buildRefundVatBreakdown(order, halfRefund)
    expect(breakdown).toEqual([
      { rate: 25, net: 250, tax: 62.5 },
      { rate: 12, net: 170, tax: 17.5 },
    ])
    expect(totalTax).toBe(80)
  })

  it('returns empty when the order itself has no breakdown', () => {
    const order = makeOrder({ line_items: [], shipping_lines: [], tax_lines: [] })
    const amountOnly: WooRefund = {
      id: 80,
      amount: '100.00',
      reason: '',
      date_created_gmt: '2026-08-03T10:00:00',
    }
    expect(buildRefundVatBreakdown(order, amountOnly)).toEqual({
      breakdown: [],
      totalTax: 0,
    })
  })
})

describe('buildVatBreakdown', () => {
  it('groups line and shipping taxes per rate', () => {
    const order = makeOrder({
      line_items: [
        {
          id: 1,
          name: 'A',
          quantity: 1,
          total: '400.00',
          total_tax: '100.00',
          taxes: [{ id: 3, total: '100.00' }],
        },
        {
          id: 2,
          name: 'B',
          quantity: 1,
          total: '100.00',
          total_tax: '12.00',
          taxes: [{ id: 4, total: '12.00' }],
        },
      ],
      shipping_lines: [
        { total: '49.00', total_tax: '12.25', taxes: [{ id: 3, total: '12.25' }] },
      ],
      tax_lines: [
        { rate_id: 3, rate_percent: 25, tax_total: '112.25', shipping_tax_total: '12.25' },
        { rate_id: 4, rate_percent: 12, tax_total: '12.00', shipping_tax_total: '0.00' },
      ],
    })
    expect(buildVatBreakdown(order)).toEqual([
      { rate: 25, net: 449, tax: 112.25 },
      { rate: 12, net: 100, tax: 12 },
    ])
  })

  it('lands untaxed lines in the 0% bucket', () => {
    const order = makeOrder({
      line_items: [
        { id: 1, name: 'A', quantity: 1, total: '300.00', total_tax: '0.00', taxes: [] },
      ],
      tax_lines: [],
      total_tax: '0.00',
    })
    expect(buildVatBreakdown(order)).toEqual([{ rate: 0, net: 300, tax: 0 }])
  })

  it('infers the rate from the ratio when tax_lines are missing', () => {
    const order = makeOrder({
      line_items: [
        { id: 1, name: 'A', quantity: 1, total: '400.00', total_tax: '100.00' },
      ],
      tax_lines: [],
    })
    expect(buildVatBreakdown(order)).toEqual([{ rate: 25, net: 400, tax: 100 }])
  })

  it('returns [] when the payload has no line data (dialog falls back)', () => {
    const order = makeOrder({ line_items: [], shipping_lines: [], tax_lines: [] })
    expect(buildVatBreakdown(order)).toEqual([])
  })

  it('returns [] for tax-stripped stores: empty taxes arrays are NOT tax data', () => {
    // Hardened hosts serialize `taxes: []` on every line while hiding the
    // amounts; treating that as tax data booked the whole VAT into 3740.
    const order = makeOrder({
      total: '500.00',
      total_tax: '100.00',
      line_items: [
        { id: 1, name: 'A', quantity: 1, total: '400.00', total_tax: '', taxes: [] },
      ],
      tax_lines: [],
      shipping_lines: [],
    })
    expect(buildVatBreakdown(order)).toEqual([])
  })

  it('includes fee lines so their VAT reaches 2611 instead of the 3740 residual', () => {
    const order = makeOrder({
      total: '562.50',
      total_tax: '112.50',
      fee_lines: [
        { name: 'Fakturaavgift', total: '50.00', total_tax: '12.50', taxes: [{ id: 3, total: '12.50' }] },
      ],
    })
    expect(buildVatBreakdown(order)).toEqual([{ rate: 25, net: 1050, tax: 262.5 }])
  })

  it('keeps discount lines SIGNED (negative net stays negative)', () => {
    const order = makeOrder({
      total: '525.00',
      total_tax: '125.00',
      line_items: [
        { id: 1, name: 'Produkt', quantity: 1, total: '500.00', total_tax: '125.00', taxes: [{ id: 3, total: '125.00' }] },
        { id: 2, name: 'Presentkort', quantity: 1, total: '-100.00', total_tax: '0.00', taxes: [] },
      ],
    })
    expect(buildVatBreakdown(order)).toEqual([
      { rate: 25, net: 500, tax: 125 },
      { rate: 0, net: -100, tax: 0 },
    ])
  })
})

describe('extractOrgnr', () => {
  it('reads an orgnr embedded in the billing company field', () => {
    expect(
      extractOrgnr(makeOrder({ billing: { company: 'Testbolaget AB 556677-8899' } })),
    ).toBe('556677-8899')
  })

  it('scans meta_data for orgnr-ish keys', () => {
    expect(
      extractOrgnr(
        makeOrder({
          billing: { company: 'Testbolaget AB' },
          meta_data: [{ key: '_billing_org_nr', value: '5566778899' }],
        }),
      ),
    ).toBe('556677-8899')
  })

  it('returns null when nothing matches', () => {
    expect(extractOrgnr(makeOrder())).toBeNull()
    expect(extractOrgnr(makeOrder({ billing: undefined, meta_data: undefined }))).toBeNull()
  })
})

describe('extractVatNumber', () => {
  const withMeta = (meta: Array<{ key: string; value: unknown }>) => makeOrder({ meta_data: meta })

  it('reads _billing_vat_number, the key the EU VAT plugins write', () => {
    expect(extractVatNumber(withMeta([{ key: '_billing_vat_number', value: 'DE123456789' }]))).toBe('DE123456789')
  })

  it('reads the other plugin keys', () => {
    for (const key of ['_vat_number', 'vat_number', '_billing_vat_id', 'billing_vat_id', '_billing_eu_vat_number', 'VAT Number', 'billing_vat_no', '_billing_vat']) {
      expect(extractVatNumber(withMeta([{ key, value: 'FR12345678901' }]))).toBe('FR12345678901')
    }
  })

  it('compacts the value and writes a Greek number with the VIES prefix', () => {
    expect(extractVatNumber(withMeta([{ key: '_billing_vat_number', value: ' de 123.456-789 ' }]))).toBe('DE123456789')
    expect(extractVatNumber(withMeta([{ key: '_billing_vat_number', value: 'GR123456789' }]))).toBe('EL123456789')
  })

  it("skips a value that is not an EU member state's VAT number", () => {
    for (const value of ['123456789', 'DE12345', 'NO123456789MVA', 'GB123456789', 'yes', '']) {
      expect(extractVatNumber(withMeta([{ key: '_billing_vat_number', value }]))).toBeNull()
    }
    expect(extractVatNumber(withMeta([{ key: '_billing_vat_number', value: 123456789 }]))).toBeNull()
  })

  it('skips keys that only mention VAT: an exemption flag, a validation result', () => {
    expect(
      extractVatNumber(
        withMeta([
          { key: 'is_vat_exempt', value: 'DE123456789' },
          { key: '_vat_number_is_valid', value: 'DE123456789' },
          { key: '_billing_vat_number_validated', value: 'DE123456789' },
          { key: '_vat_country', value: 'DE123456789' },
          { key: '_shipping_vat_id', value: 'DE123456789' },
          { key: 'vat', value: 'DE123456789' },
        ]),
      ),
    ).toBeNull()
  })

  it('takes the first well-formed number and returns null without meta', () => {
    expect(
      extractVatNumber(
        withMeta([
          { key: '_billing_vat_number', value: 'nope' },
          { key: '_vat_number', value: 'AT U12345678' },
        ]),
      ),
    ).toBe('ATU12345678')
    expect(extractVatNumber(makeOrder({ meta_data: undefined }))).toBeNull()
  })
})

describe('syncWooCommerceOrders', () => {
  it('upserts order and refund rows and advances the cursor', async () => {
    const { client, updates } = makeSupabaseMock()
    const order = makeOrder({
      refunds: [{ id: 77, reason: 'Retur', total: '-250.00' }],
    })
    listOrdersPage.mockResolvedValueOnce([order])
    listOrderRefunds.mockResolvedValueOnce([
      { id: 77, amount: '250.00', reason: 'Retur', date_created_gmt: '2026-08-03T10:00:00' },
    ])
    vi.mocked(upsertWebshopOrders).mockResolvedValueOnce({
      ...emptyUpsertResult,
      inserted: 2,
    })

    const summary = await syncWooCommerceOrders(client, makeConnection())

    expect(summary).toMatchObject({ fetched: 1, refundsFetched: 1, inserted: 2, errors: 0 })
    expect(upsertWebshopOrders).toHaveBeenCalledTimes(1)
    const [, companyId, userId, rows] = vi.mocked(upsertWebshopOrders).mock.calls[0]
    expect(companyId).toBe('company-1')
    expect(userId).toBe('user-1')
    expect((rows as WebshopOrderUpsert[]).map((r) => r.external_id)).toEqual([
      'woo_shop.example.se_order_1042',
      'woo_shop.example.se_refund_77',
    ])

    // Cursor persisted from the page's max date_modified_gmt, branded UTC,
    // and any stale error_message is cleared on progress. The window listed
    // to its empty page then advances the watermark to the run start.
    const cursors = cursorUpdates(updates)
    expect(cursors).toHaveLength(2)
    expect(cursors[0].values.last_order_synced_at).toBe('2026-08-01T09:05:00.000Z')
    expect(cursors[0].values.error_message).toBeNull()
    const watermarkMs = Date.parse(cursors[1].values.last_order_synced_at as string)
    expect(Math.abs(watermarkMs - Date.now())).toBeLessThan(60_000)

    // Second list call proves cursor pagination: modified_after advanced to
    // the last row's timestamp, page reset to 1, terminated by the empty page.
    expect(listOrdersPage).toHaveBeenCalledTimes(2)
    expect(listOrdersPage.mock.calls[1][1]).toEqual({
      modifiedAfter: '2026-08-01T09:05:00.000Z',
      page: 1,
    })
  })

  it('imports unpaid orders without fetching refunds for them', async () => {
    const { client } = makeSupabaseMock()
    listOrdersPage.mockResolvedValueOnce([
      makeOrder({ status: 'pending', date_paid_gmt: null, refunds: [] }),
    ])

    await syncWooCommerceOrders(client, makeConnection())

    expect(listOrderRefunds).not.toHaveBeenCalled()
    const [, , , rows] = vi.mocked(upsertWebshopOrders).mock.calls[0]
    expect((rows as WebshopOrderUpsert[])[0]).toMatchObject({ is_paid: false })
  })

  it('removes the existing row of a failed order instead of importing it', async () => {
    const { client, updates } = makeSupabaseMock()
    listOrdersPage.mockResolvedValueOnce([
      makeOrder({
        status: 'failed',
        date_paid_gmt: null,
        // A stray refunds stub must not trigger a refund fetch for a
        // non-importing order.
        refunds: [{ id: 9, reason: '', total: '-100.00' }],
      }),
    ])
    vi.mocked(removeWebshopOrders).mockResolvedValueOnce({ removed: 1, errors: 0 })

    const summary = await syncWooCommerceOrders(client, makeConnection())

    expect(summary).toMatchObject({ fetched: 1, inserted: 0, removed: 1, errors: 0 })
    expect(upsertWebshopOrders).not.toHaveBeenCalled()
    expect(listOrderRefunds).not.toHaveBeenCalled()
    expect(removeWebshopOrders).toHaveBeenCalledWith(client, 'company-1', [
      'woo_shop.example.se_order_1042',
    ])
    // The removal is complete work: the cursor advances normally.
    const cursors = cursorUpdates(updates)
    expect(cursors).toHaveLength(2)
    expect(cursors[0].values.last_order_synced_at).toBe('2026-08-01T09:05:00.000Z')
  })

  it('neither imports nor removes a paid order the store reports as failed', async () => {
    const { client } = makeSupabaseMock()
    listOrdersPage.mockResolvedValueOnce([makeOrder({ status: 'failed' })])

    const summary = await syncWooCommerceOrders(client, makeConnection())

    expect(summary).toMatchObject({ fetched: 1, inserted: 0, removed: 0, errors: 0 })
    expect(upsertWebshopOrders).not.toHaveBeenCalled()
    expect(removeWebshopOrders).not.toHaveBeenCalled()
  })

  it('holds the cursor below a page whose removal reported errors', async () => {
    const { client, updates } = makeSupabaseMock()
    listOrdersPage.mockResolvedValueOnce([makeOrder({ status: 'failed', date_paid_gmt: null })])
    vi.mocked(removeWebshopOrders).mockResolvedValueOnce({ removed: 0, errors: 1 })

    const summary = await syncWooCommerceOrders(client, makeConnection())

    expect(summary.errors).toBe(1)
    const cursors = cursorUpdates(updates)
    expect(cursors).toHaveLength(1)
    expect(cursors[0].values.last_order_synced_at).toBe('2026-08-01T09:04:59.000Z')
  })

  it('holds the cursor below an order whose refund fetch failed', async () => {
    const { client, updates } = makeSupabaseMock()
    const order = makeOrder({ refunds: [{ id: 77, reason: '', total: '-250.00' }] })
    listOrdersPage.mockResolvedValueOnce([order])
    listOrderRefunds.mockRejectedValueOnce(new Error('502 from host'))

    const summary = await syncWooCommerceOrders(client, makeConnection())

    expect(summary.errors).toBe(1)
    // date_modified 09:05:00 minus 1s: the next run re-lists this order.
    const cursors = cursorUpdates(updates)
    expect(cursors).toHaveLength(1)
    expect(cursors[0].values.last_order_synced_at).toBe('2026-08-01T09:04:59.000Z')
  })

  it('holds the cursor below a page whose upsert reported errors', async () => {
    const { client, updates } = makeSupabaseMock()
    listOrdersPage.mockResolvedValueOnce([makeOrder()])
    vi.mocked(upsertWebshopOrders).mockResolvedValueOnce({
      ...emptyUpsertResult,
      errors: 1,
    })

    const summary = await syncWooCommerceOrders(client, makeConnection())

    expect(summary.errors).toBe(1)
    const cursors = cursorUpdates(updates)
    expect(cursors).toHaveLength(1)
    expect(cursors[0].values.last_order_synced_at).toBe('2026-08-01T09:04:59.000Z')
  })

  it('moves a quiet store\'s cursor to the run start (scanned-through watermark)', async () => {
    // Without it the store keeps its old cursor and the front of the cron's
    // oldest-cursor-first candidates, re-listing the same window every night.
    const { client, updates } = makeSupabaseMock()

    const summary = await syncWooCommerceOrders(client, makeConnection({ last_order_synced_at: '2026-07-01T00:00:00.000Z' }))

    expect(summary.fetched).toBe(0)
    const cursors = cursorUpdates(updates)
    expect(cursors).toHaveLength(1)
    expect(Math.abs(Date.parse(cursors[0].values.last_order_synced_at as string) - Date.now())).toBeLessThan(60_000)
  })

  it('leaves the watermark alone when the time budget stops the run', async () => {
    const { client, updates } = makeSupabaseMock()

    const summary = await syncWooCommerceOrders(client, makeConnection(), undefined, Date.now() - 1)

    expect(summary.deadlineReached).toBe(true)
    expect(cursorUpdates(updates)).toHaveLength(0)
  })

  it('pages through a full same-timestamp tie by offset, then resumes cursor pagination', async () => {
    const { client } = makeSupabaseMock()
    const tie = Array.from({ length: 100 }, (_, i) =>
      makeOrder({ id: i + 1, number: String(i + 1) }),
    )
    const later = makeOrder({
      id: 500,
      number: '500',
      date_modified_gmt: '2026-08-01T10:00:00',
    })
    listOrdersPage.mockResolvedValueOnce(tie).mockResolvedValueOnce([later])

    const summary = await syncWooCommerceOrders(client, makeConnection())

    expect(summary.fetched).toBe(101)
    expect(listOrdersPage).toHaveBeenCalledTimes(3)
    const [firstArgs, secondArgs, thirdArgs] = listOrdersPage.mock.calls.map((c) => c[1])
    // Full page, all one timestamp: same cursor, next offset page.
    expect(secondArgs).toEqual({ modifiedAfter: firstArgs.modifiedAfter, page: 2 })
    // Progress within the tie page: cursor moves, offset resets.
    expect(thirdArgs).toEqual({ modifiedAfter: '2026-08-01T10:00:00.000Z', page: 1 })
  })

  it('counts an unparseable order total as an error without stalling the cursor', async () => {
    const { client, updates } = makeSupabaseMock()
    listOrdersPage.mockResolvedValueOnce([makeOrder({ total: 'not-a-number' })])

    const summary = await syncWooCommerceOrders(client, makeConnection())

    expect(summary.errors).toBe(1)
    expect(upsertWebshopOrders).not.toHaveBeenCalled()
    // Deliberate: a permanently corrupt total must not stall the feed.
    expect(cursorUpdates(updates)).toHaveLength(2)
  })

  it('stores the store currency for an order carrying the encoded symbol', async () => {
    const { client } = makeSupabaseMock()
    listOrdersPage.mockResolvedValueOnce([makeOrder({ currency: '&#107;&#114;' })])

    const summary = await syncWooCommerceOrders(client, makeConnection())

    expect(summary.unknownCurrency).toBe(0)
    const rows = vi.mocked(upsertWebshopOrders).mock.calls[0][3] as WebshopOrderUpsert[]
    expect(rows.map((r) => r.currency)).toEqual(['SEK'])
  })

  it('skips an order whose currency cannot be known, with its refunds, without stalling the cursor', async () => {
    const { client, updates } = makeSupabaseMock()
    listOrdersPage.mockResolvedValueOnce([
      makeOrder({ currency: '&euro;', refunds: [{ id: 77, reason: '', total: '-250.00' }] }),
    ])

    const summary = await syncWooCommerceOrders(client, makeConnection())

    expect(summary).toMatchObject({ fetched: 1, unknownCurrency: 1, errors: 0 })
    expect(upsertWebshopOrders).not.toHaveBeenCalled()
    expect(listOrderRefunds).not.toHaveBeenCalled()
    // Syncing again cannot fix the store's data; the feed moves on.
    expect(cursorUpdates(updates)).toHaveLength(2)
  })

  it('records a skipped order durably with what the panel needs', async () => {
    const { client, extensionData } = makeSupabaseMock()
    listOrdersPage.mockResolvedValueOnce([makeOrder({ id: 7, number: 'W-7', currency: '&euro;' })])

    await syncWooCommerceOrders(client, makeConnection())

    const stored = extensionData.get(SKIPPED_KEY) as { orders: Array<Record<string, unknown>> }
    expect(stored.orders).toHaveLength(1)
    expect(stored.orders[0]).toMatchObject({
      order_id: 7,
      order_number: 'W-7',
      order_date: '2026-08-01',
      currency: '&euro;',
    })
    expect(stored.orders[0].first_seen_at).toBe(stored.orders[0].last_seen_at)
  })

  it('keeps one entry per order across runs and keeps its first sighting', async () => {
    const extensionData = new Map<string, unknown>()
    const { client } = makeSupabaseMock({ extensionData })
    listOrdersPage.mockResolvedValueOnce([makeOrder({ id: 7, currency: '&euro;' })])
    await syncWooCommerceOrders(client, makeConnection())
    const first = (extensionData.get(SKIPPED_KEY) as { orders: Array<{ first_seen_at: string }> })
      .orders[0].first_seen_at

    listOrdersPage.mockResolvedValueOnce([
      makeOrder({ id: 7, currency: '&euro;' }),
      makeOrder({ id: 8, currency: '??' }),
    ])
    await syncWooCommerceOrders(client, makeConnection())

    expect(skippedIds(extensionData)).toEqual([7, 8])
    const stored = extensionData.get(SKIPPED_KEY) as { orders: Array<{ first_seen_at: string }> }
    expect(stored.orders[0].first_seen_at).toBe(first)
  })

  it('removes an order from the skipped list once a later sync imports it', async () => {
    const extensionData = new Map<string, unknown>()
    const { client } = makeSupabaseMock({ extensionData })
    listOrdersPage.mockResolvedValueOnce([
      makeOrder({ id: 7, currency: '&euro;' }),
      makeOrder({ id: 8, currency: '??' }),
    ])
    await syncWooCommerceOrders(client, makeConnection())
    expect(skippedIds(extensionData)).toEqual([7, 8])

    // The store fixed order 7; order 8 is still broken.
    listOrdersPage.mockResolvedValueOnce([
      makeOrder({ id: 7, currency: 'SEK' }),
      makeOrder({ id: 8, currency: '??' }),
    ])
    await syncWooCommerceOrders(client, makeConnection())
    expect(skippedIds(extensionData)).toEqual([8])

    // Order 8 fixed too: the row is removed, not left as an empty list.
    listOrdersPage.mockResolvedValueOnce([makeOrder({ id: 8, currency: 'SEK' })])
    await syncWooCommerceOrders(client, makeConnection())
    expect(extensionData.has(SKIPPED_KEY)).toBe(false)
  })

  it('keeps a listed order while its upsert reports errors', async () => {
    const extensionData = new Map<string, unknown>()
    const { client } = makeSupabaseMock({ extensionData })
    listOrdersPage.mockResolvedValueOnce([makeOrder({ id: 7, currency: '&euro;' })])
    await syncWooCommerceOrders(client, makeConnection())

    listOrdersPage.mockResolvedValueOnce([makeOrder({ id: 7, currency: 'SEK' })])
    vi.mocked(upsertWebshopOrders).mockResolvedValueOnce({ ...emptyUpsertResult, errors: 1 })
    await syncWooCommerceOrders(client, makeConnection())

    expect(skippedIds(extensionData)).toEqual([7])
  })

  it('holds the cursor below a skipped order when the list cannot be written', async () => {
    const { client, updates } = makeSupabaseMock({ failExtensionWrite: true })
    listOrdersPage.mockResolvedValueOnce([makeOrder({ id: 7, currency: '&euro;' })])

    const summary = await syncWooCommerceOrders(client, makeConnection())

    expect(summary).toMatchObject({ unknownCurrency: 1, errors: 1 })
    // The cursor never passes the order, so the next run sees it again.
    const cursors = cursorUpdates(updates).map((u) =>
      Date.parse(String(u.values.last_order_synced_at)),
    )
    expect(Math.max(0, ...cursors)).toBeLessThan(Date.parse('2026-08-01T09:05:00Z'))
  })

  it('merges with a concurrent run instead of dropping the entry it added', async () => {
    const extensionData = new Map<string, unknown>()
    const other = { orders: [storedEntry(99)] }
    let interleaved = false
    const { client } = makeSupabaseMock({
      extensionData,
      // Another run of the same store lands its entry between this run's
      // read and write, once.
      beforeExtensionWrite: (concurrentWrite) => {
        if (interleaved) return
        interleaved = true
        concurrentWrite(SKIPPED_KEY, other)
      },
    })
    listOrdersPage.mockResolvedValueOnce([makeOrder({ id: 7, currency: '&euro;' })])

    const summary = await syncWooCommerceOrders(client, makeConnection())

    expect(summary.errors).toBe(0)
    expect(skippedIds(extensionData).sort((a, b) => a - b)).toEqual([7, 99])
  })

  it('does not resurrect an entry a concurrent run removed', async () => {
    const extensionData = new Map<string, unknown>([
      [SKIPPED_KEY, { orders: [storedEntry(5), storedEntry(6)] }],
    ])
    let interleaved = false
    const { client } = makeSupabaseMock({
      extensionData,
      // The other run imported order 5 after this run read the list.
      beforeExtensionWrite: (concurrentWrite) => {
        if (interleaved) return
        interleaved = true
        concurrentWrite(SKIPPED_KEY, { orders: [storedEntry(6)] })
      },
    })
    listOrdersPage.mockResolvedValueOnce([makeOrder({ id: 7, currency: '&euro;' })])

    await syncWooCommerceOrders(client, makeConnection())

    expect(skippedIds(extensionData).sort((a, b) => a - b)).toEqual([6, 7])
  })

  it('holds the cursor below a skipped order when the list stays contended', async () => {
    let n = 0
    const { client, updates, extensionData } = makeSupabaseMock({
      extensionData: new Map<string, unknown>([[SKIPPED_KEY, { orders: [storedEntry(5)] }]]),
      // Every write loses the race: the row moves on each time.
      beforeExtensionWrite: (concurrentWrite) => {
        n += 1
        concurrentWrite(SKIPPED_KEY, { orders: [storedEntry(5), storedEntry(100 + n)] })
      },
    })
    listOrdersPage.mockResolvedValueOnce([makeOrder({ id: 7, currency: '&euro;' })])

    const summary = await syncWooCommerceOrders(client, makeConnection())

    expect(summary).toMatchObject({ unknownCurrency: 1, errors: 1 })
    expect(skippedIds(extensionData)).not.toContain(7)
    const cursors = cursorUpdates(updates).map((u) =>
      Date.parse(String(u.values.last_order_synced_at)),
    )
    expect(Math.max(0, ...cursors)).toBeLessThan(Date.parse('2026-08-01T09:05:00Z'))
  })

  it('does nothing for a connection without credentials or not active', async () => {
    const { client } = makeSupabaseMock()
    const summary = await syncWooCommerceOrders(
      client,
      makeConnection({ consumer_key_encrypted: null }),
    )
    expect(summary.fetched).toBe(0)
    expect(listOrdersPage).not.toHaveBeenCalled()

    const revokedSummary = await syncWooCommerceOrders(
      client,
      makeConnection({ status: 'revoked' }),
    )
    expect(revokedSummary.fetched).toBe(0)
  })

  it('flips the connection to revoked when the store rejects the credentials', async () => {
    const { client, updates } = makeSupabaseMock()
    listOrdersPage.mockRejectedValueOnce(new Error('REVOKED'))

    const summary = await syncWooCommerceOrders(client, makeConnection())

    expect(summary.revoked).toBe(true)
    const revokeUpdate = updates.find((u) => u.table === 'woocommerce_connections')
    expect(revokeUpdate?.values.status).toBe('revoked')
  })

  it('stops before fetching when the deadline is already reached', async () => {
    const { client } = makeSupabaseMock()
    const summary = await syncWooCommerceOrders(
      client,
      makeConnection(),
      undefined,
      Date.now() - 1,
    )
    expect(summary.deadlineReached).toBe(true)
    expect(listOrdersPage).not.toHaveBeenCalled()
  })

  it('skips remaining refund fetches on deadline and holds the cursor for them', async () => {
    const { client, updates } = makeSupabaseMock()
    const refunded = makeOrder({ refunds: [{ id: 77, reason: '', total: '-1.00' }] })
    // The list call itself consumes the whole budget, so the deadline is
    // alive at the loop check and expired by the refund loop.
    vi.useFakeTimers({ toFake: ['Date'] })
    const deadlineMs = Date.now() + 60_000
    listOrdersPage.mockImplementationOnce(async () => {
      vi.setSystemTime(deadlineMs + 1)
      return [refunded]
    })
    const summary = await syncWooCommerceOrders(client, makeConnection(), undefined, deadlineMs)

    expect(summary.deadlineReached).toBe(true)
    expect(listOrderRefunds).not.toHaveBeenCalled()
    const cursors = cursorUpdates(updates)
    expect(cursors).toHaveLength(1)
    expect(cursors[0].values.last_order_synced_at).toBe('2026-08-01T09:04:59.000Z')
  })
})

describe('woocommerce sync window', () => {
  const CONNECTED_AT = '2026-09-09T10:00:00.000Z'
  const seeded = (overrides: Partial<WooCommerceConnection> = {}) =>
    makeConnection({
      connected_at: CONNECTED_AT,
      created_at: '2026-09-09T09:59:00.000Z',
      last_order_synced_at: CONNECTED_AT,
      ...overrides,
    })

  it('starts the first sync at the connection moment, not a day earlier', () => {
    // Activation (activateIfComplete / manual-connect) seeds the cursor with
    // connected_at; the 24 h overlap must not drag the window back into
    // orders the user booked from the bank.
    expect(resolveWindowStartIso(seeded())).toBe(CONNECTED_AT)
  })

  it('keeps the 24 h overlap once the cursor has moved past the connection', () => {
    expect(
      resolveWindowStartIso(seeded({ last_order_synced_at: '2026-09-20T10:00:00.000Z' })),
    ).toBe('2026-09-19T10:00:00.000Z')
  })

  it("falls back to the connection's own start when the cursor is null", () => {
    expect(resolveWindowStartIso(seeded({ last_order_synced_at: null }))).toBe(CONNECTED_AT)
    expect(
      resolveWindowStartIso(seeded({ last_order_synced_at: null, connected_at: null })),
    ).toBe('2026-09-09T09:59:00.000Z')
  })

  it('honours an explicit backfill cursor exactly, without reaching a day further back', () => {
    expect(
      resolveWindowStartIso(seeded({ last_order_synced_at: '2026-01-01T00:00:00.000Z' })),
    ).toBe('2026-01-01T00:00:00.000Z')
  })
})
