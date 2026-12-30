import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { removeWebshopOrders, upsertWebshopOrders } from '../ingest'
import type { WebshopOrderUpsert } from '../types'
import type { SupabaseClient } from '@supabase/supabase-js'

vi.mock('@/lib/currency/riksbanken', () => ({
  fetchExchangeRate: vi.fn(async (currency: string) =>
    currency === 'SEK'
      ? { currency, rate: 1, date: '2026-08-01' }
      : currency === 'EUR'
        ? { currency, rate: 11.5, date: '2026-08-01' }
        : null,
  ),
}))

const COMPANY = 'company-1'
const USER = 'user-1'

function makeUpsert(overrides: Partial<WebshopOrderUpsert> = {}): WebshopOrderUpsert {
  return {
    platform: 'woocommerce',
    store_scope: 'butik.example.se',
    store_label: 'Butiken',
    connection_id: 'conn-1',
    row_type: 'order',
    parent_external_id: null,
    external_id: 'woo_butik.example.se_order_1001',
    platform_order_id: '1001',
    order_number: '1001',
    status: 'processing',
    is_paid: true,
    order_date: '2026-08-01',
    paid_date: '2026-08-01',
    currency: 'SEK',
    total: 500,
    total_tax: 100,
    vat_breakdown: [{ rate: 25, net: 400, tax: 100 }],
    line_items: [],
    customer_name: 'Test Person',
    customer_company: null,
    customer_email: 'test@example.se',
    customer_orgnr: null,
    customer_country: 'SE',
    payment_method: 'swish',
    payment_method_title: 'Swish',
    gateway_reference: null,
    refunded_total: 0,
    ...overrides,
  }
}

function existingRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'row-1',
    external_id: 'woo_butik.example.se_order_1001',
    parent_order_id: null,
    journal_entry_id: null,
    invoice_id: null,
    manually_booked_at: null,
    legacy_transaction_id: null,
    remote_changed_after_freeze: false,
    total: 500,
    total_tax: 100,
    total_sek: 500,
    exchange_rate: 1,
    currency: 'SEK',
    order_date: '2026-08-01',
    paid_date: '2026-08-01',
    is_paid: true,
    payment_method: 'swish',
    payment_method_title: 'Swish',
    gateway_reference: null,
    order_number: '1001',
    status: 'processing',
    refunded_total: 0,
    store_label: 'Butiken',
    connection_id: 'conn-1',
    customer_name: 'Test Person',
    customer_company: null,
    customer_email: 'test@example.se',
    customer_orgnr: null,
    customer_country: 'SE',
    vat_breakdown: [{ rate: 25, net: 400, tax: 100 }],
    line_items: [],
    ...overrides,
  }
}

describe('upsertWebshopOrders', () => {
  let mock: ReturnType<typeof createQueuedMockSupabase>
  const supabase = () => mock.supabase as unknown as SupabaseClient

  beforeEach(() => {
    vi.clearAllMocks()
    mock = createQueuedMockSupabase()
  })

  it('inserts a new SEK order with resolved FX and no legacy link', async () => {
    mock.enqueueMany([
      { data: [] }, // existing webshop_orders
      { data: [] }, // legacy transactions
      { data: [{ id: 'new-1', external_id: 'woo_butik.example.se_order_1001' }] }, // insert
    ])

    const result = await upsertWebshopOrders(supabase(), COMPANY, USER, [makeUpsert()])

    expect(result).toMatchObject({ inserted: 1, updated: 0, errors: 0, crossMarked: 0 })
    const insertArgs = mock.findCall('webshop_orders', 'insert')
    expect(insertArgs).toBeDefined()
    const payload = (insertArgs![0] as Record<string, unknown>[])[0]
    expect(payload).toMatchObject({
      company_id: COMPANY,
      user_id: USER,
      external_id: 'woo_butik.example.se_order_1001',
      total_sek: 500,
      exchange_rate: 1,
      legacy_transaction_id: null,
    })
  })

  it('parents a refund to an order inserted in the same call', async () => {
    mock.enqueueMany([
      { data: [] }, // existing (order phase)
      { data: [] }, // legacy (order phase)
      { data: [{ id: 'order-id-1', external_id: 'woo_butik.example.se_order_1001' }] },
      { data: [] }, // existing (refund phase; parent already known via knownIds)
      { data: [] }, // legacy (refund phase)
      { data: [{ id: 'refund-id-1', external_id: 'woo_butik.example.se_refund_77' }] },
    ])

    const refund = makeUpsert({
      row_type: 'refund',
      parent_external_id: 'woo_butik.example.se_order_1001',
      external_id: 'woo_butik.example.se_refund_77',
      platform_order_id: '77',
      total: -500,
      total_tax: -100,
      refunded_total: 0,
    })
    const result = await upsertWebshopOrders(supabase(), COMPANY, USER, [
      refund,
      makeUpsert(),
    ])

    expect(result.inserted).toBe(2)
    const inserts = mock.findCalls('webshop_orders', 'insert')
    expect(inserts).toHaveLength(2)
    const refundPayload = (inserts[1][0] as Record<string, unknown>[])[0]
    expect(refundPayload).toMatchObject({
      row_type: 'refund',
      parent_order_id: 'order-id-1',
    })
  })

  it('links a refund stored before its order once the order is found, though nothing else changed', async () => {
    const refundExternalId = 'woo_butik.example.se_refund_77'
    mock.enqueueMany([
      {
        data: [
          existingRow({ id: 'refund-row', external_id: refundExternalId, parent_order_id: null, total: -500, total_tax: -100, total_sek: -500 }),
          existingRow({ id: 'order-row' }),
        ],
      },
      { data: [] }, // legacy
      { data: null }, // update
    ])
    const refund = makeUpsert({
      row_type: 'refund',
      parent_external_id: 'woo_butik.example.se_order_1001',
      external_id: refundExternalId,
      platform_order_id: '77',
      total: -500,
      total_tax: -100,
    })
    const result = await upsertWebshopOrders(supabase(), COMPANY, USER, [refund])
    expect(result).toMatchObject({ updated: 1, unchanged: 0 })
    expect((mock.findCall('webshop_orders', 'update')![0] as Record<string, unknown>).parent_order_id).toBe('order-row')
  })

  it('cross-marks rows whose external_id already exists in the transactions feed', async () => {
    mock.enqueueMany([
      { data: [] },
      { data: [{ id: 'txn-9', external_id: 'woo_butik.example.se_order_1001' }] },
      { data: [{ id: 'new-1', external_id: 'woo_butik.example.se_order_1001' }] },
    ])

    const result = await upsertWebshopOrders(supabase(), COMPANY, USER, [makeUpsert()])

    expect(result.crossMarked).toBe(1)
    const payload = (mock.findCall('webshop_orders', 'insert')![0] as Record<string, unknown>[])[0]
    expect(payload.legacy_transaction_id).toBe('txn-9')
  })

  it('updates an unfrozen existing row when status moves', async () => {
    mock.enqueueMany([
      { data: [existingRow()] },
      { data: [] },
      { data: null }, // update
    ])

    const result = await upsertWebshopOrders(supabase(), COMPANY, USER, [
      makeUpsert({ status: 'completed' }),
    ])

    expect(result).toMatchObject({ inserted: 0, updated: 1, unchanged: 0 })
    const updateArgs = mock.findCall('webshop_orders', 'update')
    expect(updateArgs).toBeDefined()
    expect((updateArgs![0] as Record<string, unknown>).status).toBe('completed')
  })

  it('leaves a hidden order hidden when the store sends it again, changed or not', async () => {
    const hidden = { hidden_at: '2026-11-29T10:00:00Z', hidden_by: USER }
    // Changed in the store: the full refresh writes the store's fields only.
    mock.enqueueMany([{ data: [existingRow(hidden)] }, { data: [] }, { data: null }])
    const changed = await upsertWebshopOrders(supabase(), COMPANY, USER, [
      makeUpsert({ status: 'cancelled', total: 450, total_tax: 90, vat_breakdown: [{ rate: 25, net: 360, tax: 90 }] }),
    ])
    expect(changed).toMatchObject({ inserted: 0, updated: 1, errors: 0 })
    const payload = mock.findCall('webshop_orders', 'update')![0] as Record<string, unknown>
    expect(payload.status).toBe('cancelled')
    expect(payload).not.toHaveProperty('hidden_at')
    expect(payload).not.toHaveProperty('hidden_by')
    expect(mock.findCall('webshop_orders', 'insert')).toBeUndefined()
    expect(mock.findCall('webshop_orders', 'delete')).toBeUndefined()

    // The same order again, unchanged: nothing is written at all.
    mock.reset()
    mock.enqueueMany([{ data: [existingRow(hidden)] }, { data: [] }])
    const again = await upsertWebshopOrders(supabase(), COMPANY, USER, [makeUpsert()])
    expect(again).toMatchObject({ inserted: 0, updated: 0, unchanged: 1 })
    expect(mock.findCall('webshop_orders', 'update')).toBeUndefined()
    expect(mock.findCall('webshop_orders', 'insert')).toBeUndefined()
  })

  it('counts an identical re-poll as unchanged without writing', async () => {
    mock.enqueueMany([{ data: [existingRow()] }, { data: [] }])

    const result = await upsertWebshopOrders(supabase(), COMPANY, USER, [makeUpsert()])

    expect(result).toMatchObject({ inserted: 0, updated: 0, unchanged: 1 })
    expect(mock.findCall('webshop_orders', 'update')).toBeUndefined()
    expect(mock.findCall('webshop_orders', 'insert')).toBeUndefined()
  })

  it('treats jsonb-reordered keys as unchanged (Postgres does not preserve key order)', async () => {
    // What PostgREST returns: same VALUES, different object key order than
    // what the sync inserts. JSON.stringify comparison falsely flagged every
    // such row as changed (and every booked row as remote-drifted).
    mock.enqueueMany([
      {
        data: [
          existingRow({
            vat_breakdown: [{ net: 400, tax: 100, rate: 25 }],
            line_items: [],
          }),
        ],
      },
      { data: [] },
    ])

    const result = await upsertWebshopOrders(supabase(), COMPANY, USER, [makeUpsert()])

    expect(result).toMatchObject({ unchanged: 1, updated: 0, frozenFlagged: 0 })
    expect(mock.findCall('webshop_orders', 'update')).toBeUndefined()
  })

  it('does not flag a booked row when only key order differs', async () => {
    mock.enqueueMany([
      {
        data: [
          existingRow({
            journal_entry_id: 'je-1',
            vat_breakdown: [{ tax: 100, rate: 25, net: 400 }],
          }),
        ],
      },
      { data: [] },
    ])

    const result = await upsertWebshopOrders(supabase(), COMPANY, USER, [makeUpsert()])

    expect(result.frozenFlagged).toBe(0)
    expect(mock.findCall('webshop_orders', 'update')).toBeUndefined()
  })

  it('does not flag a booked Shopify row when only our reading of its net moved', async () => {
    // Same total, same tax per rate: the store did not change the order, the
    // sync's net for the rate did (tax / rate became total less tax).
    mock.enqueueMany([
      {
        data: [
          existingRow({
            journal_entry_id: 'je-1',
            total: 503.21,
            total_tax: 100.6,
            vat_breakdown: [{ rate: 25, net: 402.4, tax: 100.6 }],
          }),
        ],
      },
      { data: [] },
    ])

    const result = await upsertWebshopOrders(supabase(), COMPANY, USER, [
      makeUpsert({
        platform: 'shopify',
        total: 503.21,
        total_tax: 100.6,
        vat_breakdown: [{ rate: 25, net: 402.61, tax: 100.6 }],
      }),
    ])

    expect(result.frozenFlagged).toBe(0)
    expect(mock.findCall('webshop_orders', 'update')).toBeUndefined()
  })

  it('still flags a booked row whose store-reported net moved', async () => {
    // WooCommerce reports its own nets: a moved net is the store's change.
    mock.enqueueMany([
      { data: [existingRow({ journal_entry_id: 'je-1' })] },
      { data: [] },
      { data: null }, // safe-field update
    ])

    const result = await upsertWebshopOrders(supabase(), COMPANY, USER, [
      makeUpsert({ vat_breakdown: [{ rate: 25, net: 410, tax: 100 }] }),
    ])

    expect(result.frozenFlagged).toBe(1)
  })

  it('still flags a booked Shopify row whose tax for a rate moved', async () => {
    mock.enqueueMany([
      { data: [existingRow({ journal_entry_id: 'je-1' })] },
      { data: [] },
      { data: null }, // safe-field update
    ])

    const result = await upsertWebshopOrders(supabase(), COMPANY, USER, [
      makeUpsert({ platform: 'shopify', vat_breakdown: [{ rate: 25, net: 410, tax: 90 }] }),
    ])

    expect(result.frozenFlagged).toBe(1)
  })

  describe('a Shopify refund read once with and once without its VAT split', () => {
    const split = { total: -106, total_tax: -6, vat_breakdown: [{ rate: 6, net: 100, tax: 6 }] }
    const unread = { total: -106, total_tax: -14.23, vat_breakdown: [] }
    const refund = (overrides: Partial<WebshopOrderUpsert>) =>
      makeUpsert({ platform: 'shopify', row_type: 'refund', ...overrides })

    it.each([
      ['its lines could not be read again', split, unread],
      ['its lines are read after a person booked it', unread, split],
    ])('is not flagged once booked: %s', async (_name, stored, incoming) => {
      mock.enqueueMany([
        { data: [existingRow({ journal_entry_id: 'je-1', ...stored, total_sek: -106 })] },
        { data: [] },
      ])

      const result = await upsertWebshopOrders(supabase(), COMPANY, USER, [refund(incoming)])

      expect(result).toMatchObject({ frozenFlagged: 0, unchanged: 1 })
      expect(mock.findCall('webshop_orders', 'update')).toBeUndefined()
    })

    it.each([
      ['another amount was paid back', refund({ ...unread, total: -53 })],
      ['a WooCommerce refund lost its split', refund({ ...unread, platform: 'woocommerce' })],
      ['a Shopify order lost its split', refund({ ...unread, row_type: 'order' })],
    ])('is still flagged once booked: %s', async (_name, incoming) => {
      mock.enqueueMany([
        { data: [existingRow({ journal_entry_id: 'je-1', ...split, total_sek: -106 })] },
        { data: [] },
        { data: null }, // safe-field update
      ])

      const result = await upsertWebshopOrders(supabase(), COMPANY, USER, [incoming])

      expect(result.frozenFlagged).toBe(1)
    })

    it('loses its split until it is read again while it is not booked', async () => {
      mock.enqueueMany([
        { data: [existingRow({ ...split, total_sek: -106 })] },
        { data: [] },
        { data: null }, // full refresh
      ])

      await upsertWebshopOrders(supabase(), COMPANY, USER, [refund(unread)])

      const update = mock.findCall('webshop_orders', 'update')![0] as Record<string, unknown>
      expect(update).toMatchObject({ vat_breakdown: [], total_tax: -14.23 })
    })
  })

  it('refreshes an unbooked Shopify row whose net for a rate moved', async () => {
    mock.enqueueMany([
      {
        data: [
          existingRow({
            total: 503.21,
            total_tax: 100.6,
            total_sek: 503.21,
            vat_breakdown: [{ rate: 25, net: 402.4, tax: 100.6 }],
          }),
        ],
      },
      { data: [] },
      { data: null }, // full refresh
    ])

    const result = await upsertWebshopOrders(supabase(), COMPANY, USER, [
      makeUpsert({
        platform: 'shopify',
        total: 503.21,
        total_tax: 100.6,
        vat_breakdown: [{ rate: 25, net: 402.61, tax: 100.6 }],
      }),
    ])

    expect(result.updated).toBe(1)
    const update = mock.findCall('webshop_orders', 'update')![0] as Record<string, unknown>
    expect(update.vat_breakdown).toEqual([{ rate: 25, net: 402.61, tax: 100.6 }])
  })

  it('flags a booked row whose financials drifted instead of updating them', async () => {
    mock.enqueueMany([
      { data: [existingRow({ journal_entry_id: 'je-1' })] },
      { data: [] },
      { data: null }, // safe-field update
    ])

    const result = await upsertWebshopOrders(supabase(), COMPANY, USER, [
      makeUpsert({ total: 600, status: 'completed' }),
    ])

    expect(result.frozenFlagged).toBe(1)
    const update = mock.findCall('webshop_orders', 'update')![0] as Record<string, unknown>
    expect(update.remote_changed_after_freeze).toBe(true)
    expect(update.status).toBe('completed')
    expect(update).not.toHaveProperty('total')
    expect(update).not.toHaveProperty('total_sek')
    expect(update).not.toHaveProperty('paid_date')
  })

  it('flags a manually marked row whose financials drifted instead of updating them (#1879)', async () => {
    mock.enqueueMany([
      { data: [existingRow({ manually_booked_at: '2026-08-10T00:00:00Z' })] },
      { data: [] },
      { data: null }, // safe-field update
    ])

    const result = await upsertWebshopOrders(supabase(), COMPANY, USER, [
      makeUpsert({ total: 600, status: 'completed' }),
    ])

    expect(result.frozenFlagged).toBe(1)
    const update = mock.findCall('webshop_orders', 'update')![0] as Record<string, unknown>
    expect(update.remote_changed_after_freeze).toBe(true)
    expect(update).not.toHaveProperty('total')
    expect(update).not.toHaveProperty('line_items')
  })

  describe('rows synced on the UTC day before the syncs read the Swedish day (#58)', () => {
    // 2026-10-31T23:30Z is 00:30 on 1 November in Stockholm: the earlier sync
    // stored 2026-10-31, the sync now reads 2026-11-01 from the same order.
    const swedishDay = { order_date: '2026-11-01', paid_date: '2026-11-01' }
    const utcDay = { order_date: '2026-10-31', paid_date: '2026-10-31' }

    it('does not flag a booked row as changed in the store, and inserts no second row', async () => {
      mock.enqueueMany([
        { data: [existingRow({ journal_entry_id: 'je-1', ...utcDay })] },
        { data: [] },
      ])

      const result = await upsertWebshopOrders(supabase(), COMPANY, USER, [makeUpsert(swedishDay)])

      expect(result).toMatchObject({ inserted: 0, updated: 0, unchanged: 1, frozenFlagged: 0 })
      expect(mock.findCall('webshop_orders', 'update')).toBeUndefined()
      expect(mock.findCall('webshop_orders', 'insert')).toBeUndefined()
    })

    it('still flags a booked row whose date really moved', async () => {
      mock.enqueueMany([
        { data: [existingRow({ journal_entry_id: 'je-1', order_date: '2026-10-30', paid_date: '2026-10-30' })] },
        { data: [] },
        { data: null }, // safe-field update
      ])

      const result = await upsertWebshopOrders(supabase(), COMPANY, USER, [makeUpsert(swedishDay)])

      expect(result.frozenFlagged).toBe(1)
      const update = mock.findCall('webshop_orders', 'update')![0] as Record<string, unknown>
      expect(update.remote_changed_after_freeze).toBe(true)
      expect(update).not.toHaveProperty('order_date')
    })

    it('moves an unbooked row onto the Swedish day in place', async () => {
      mock.enqueueMany([
        { data: [existingRow(utcDay)] },
        { data: [] },
        { data: null }, // full refresh
      ])

      const result = await upsertWebshopOrders(supabase(), COMPANY, USER, [makeUpsert(swedishDay)])

      expect(result).toMatchObject({ inserted: 0, updated: 1 })
      const update = mock.findCall('webshop_orders', 'update')![0] as Record<string, unknown>
      expect(update).toMatchObject(swedishDay)
      expect(mock.findCall('webshop_orders', 'insert')).toBeUndefined()
    })
  })

  describe('ships_nothing (#88)', () => {
    it('stores it on insert, false when the platform does not send it', async () => {
      mock.enqueueMany([
        { data: [] },
        { data: [] },
        {
          data: [
            { id: 'new-1', external_id: 'a' },
            { id: 'new-2', external_id: 'b' },
          ],
        },
      ])

      await upsertWebshopOrders(supabase(), COMPANY, USER, [
        makeUpsert({ external_id: 'a', ships_nothing: true }),
        makeUpsert({ external_id: 'b' }),
      ])

      const payloads = mock.findCall('webshop_orders', 'insert')![0] as Record<string, unknown>[]
      expect(payloads.map((p) => p.ships_nothing)).toEqual([true, false])
    })

    it('updates an unbooked row whose reading changed and nothing else', async () => {
      mock.enqueueMany([{ data: [existingRow({ ships_nothing: false })] }, { data: [] }, { data: null }])

      const result = await upsertWebshopOrders(supabase(), COMPANY, USER, [makeUpsert({ ships_nothing: true })])

      expect(result).toMatchObject({ updated: 1, unchanged: 0 })
      const update = mock.findCall('webshop_orders', 'update')![0] as Record<string, unknown>
      expect(update.ships_nothing).toBe(true)
    })

    it('counts a row synced before the column as unchanged when nothing ships', async () => {
      mock.enqueueMany([{ data: [existingRow()] }, { data: [] }])

      const result = await upsertWebshopOrders(supabase(), COMPANY, USER, [makeUpsert({ ships_nothing: false })])

      expect(result).toMatchObject({ updated: 0, unchanged: 1 })
    })

    it('leaves a booked row alone', async () => {
      mock.enqueueMany([{ data: [existingRow({ journal_entry_id: 'je-1', ships_nothing: false })] }, { data: [] }])

      const result = await upsertWebshopOrders(supabase(), COMPANY, USER, [makeUpsert({ ships_nothing: true })])

      expect(result).toMatchObject({ updated: 0, unchanged: 1 })
      expect(mock.findCall('webshop_orders', 'update')).toBeUndefined()
    })

    it('gives a refund the answer its order was booked with, and an open order\'s refund the store\'s own', async () => {
      const refund = (ships_nothing: boolean) => makeUpsert({
        row_type: 'refund', external_id: 'refund-1', parent_external_id: 'order-1', total: -125, total_tax: -25, ships_nothing,
      })
      const stored = async (parent: Record<string, unknown>, incoming: boolean) => {
        mock = createQueuedMockSupabase()
        mock.enqueueMany([
          { data: [existingRow({ id: 'o-1', external_id: 'order-1', ...parent })] },
          { data: [] },
          { data: [{ id: 'r-1', external_id: 'refund-1' }] },
        ])
        await upsertWebshopOrders(supabase(), COMPANY, USER, [refund(incoming)])
        return (mock.findCall('webshop_orders', 'insert')![0] as Record<string, unknown>[])[0].ships_nothing
      }
      // Booked as goods before the store's answer was read, and as services before the product was deleted.
      expect(await stored({ journal_entry_id: 'je-1', ships_nothing: false }, true)).toBe(false)
      expect(await stored({ journal_entry_id: 'je-1', ships_nothing: true }, false)).toBe(true)
      expect(await stored({ ships_nothing: false }, true)).toBe(true)
    })
  })

  describe('ships_everything', () => {
    it('stores it on insert, false when the platform does not state it', async () => {
      mock.enqueueMany([
        { data: [] },
        { data: [] },
        {
          data: [
            { id: 'new-1', external_id: 'a' },
            { id: 'new-2', external_id: 'b' },
          ],
        },
      ])

      await upsertWebshopOrders(supabase(), COMPANY, USER, [
        makeUpsert({ external_id: 'a', ships_everything: true }),
        makeUpsert({ external_id: 'b' }),
      ])

      const payloads = mock.findCall('webshop_orders', 'insert')![0] as Record<string, unknown>[]
      expect(payloads.map((p) => p.ships_everything)).toEqual([true, false])
    })

    it('reads it on the stored row, so a change is seen', async () => {
      mock.enqueueMany([{ data: [] }, { data: [] }, { data: [{ id: 'new-1', external_id: 'a' }] }])

      await upsertWebshopOrders(supabase(), COMPANY, USER, [makeUpsert({ external_id: 'a' })])

      const columns = String(mock.findCall('webshop_orders', 'select')![0]).split(', ')
      expect(columns).toEqual(expect.arrayContaining(['ships_nothing', 'ships_everything']))
    })

    it('gives an unbooked row stored before the column its answer, and takes it back when the order no longer says so', async () => {
      mock.enqueueMany([{ data: [existingRow()] }, { data: [] }, { data: null }])
      const answered = await upsertWebshopOrders(supabase(), COMPANY, USER, [makeUpsert({ ships_everything: true })])
      expect(answered).toMatchObject({ updated: 1, unchanged: 0 })
      expect((mock.findCall('webshop_orders', 'update')![0] as Record<string, unknown>).ships_everything).toBe(true)

      mock = createQueuedMockSupabase()
      mock.enqueueMany([{ data: [existingRow({ ships_everything: true })] }, { data: [] }, { data: null }])
      const edited = await upsertWebshopOrders(supabase(), COMPANY, USER, [makeUpsert({ ships_everything: false })])
      expect(edited).toMatchObject({ updated: 1, unchanged: 0 })
      expect((mock.findCall('webshop_orders', 'update')![0] as Record<string, unknown>).ships_everything).toBe(false)
    })

    it('fills it in on a booked row stored before the column, and nothing the booking was made from', async () => {
      for (const link of [{ journal_entry_id: 'je-1' }, { invoice_id: 'inv-1' }, { manually_booked_at: '2026-08-02T10:00:00Z' }]) {
        mock = createQueuedMockSupabase()
        mock.enqueueMany([
          { data: [existingRow({ ...link, ships_nothing: false, ships_everything: false })] },
          { data: [] },
          { data: null },
        ])

        const result = await upsertWebshopOrders(supabase(), COMPANY, USER, [makeUpsert({ ships_everything: true })])

        expect(result).toMatchObject({ updated: 1, unchanged: 0, frozenFlagged: 0 })
        const update = mock.findCall('webshop_orders', 'update')![0] as Record<string, unknown>
        expect(update.ships_everything).toBe(true)
        for (const field of ['ships_nothing', 'total', 'vat_breakdown', 'customer_country', 'remote_changed_after_freeze']) {
          expect(update).not.toHaveProperty(field)
        }
      }
    })

    it('never clears it on a booked row, nor answers for one that was booked as shipping nothing', async () => {
      for (const [stored, incoming] of [
        [{ ships_everything: true }, { ships_everything: false }],
        [{ ships_everything: true }, { ships_nothing: true }],
        [{ ships_nothing: true }, { ships_everything: true }],
      ]) {
        mock = createQueuedMockSupabase()
        mock.enqueueMany([{ data: [existingRow({ journal_entry_id: 'je-1', ...stored })] }, { data: [] }])

        const result = await upsertWebshopOrders(supabase(), COMPANY, USER, [makeUpsert(incoming)])

        expect(result).toMatchObject({ updated: 0, unchanged: 1 })
        expect(mock.findCall('webshop_orders', 'update')).toBeUndefined()
      }
    })

    it('leaves a booked row unanswered when the store changed the order after it was booked', async () => {
      // What every line of the changed order does says nothing of the order that was booked.
      const changedNow = makeUpsert({ ships_everything: true, total: 900, total_tax: 180 })
      const changedEarlier = makeUpsert({ ships_everything: true, status: 'completed' })
      for (const [stored, incoming] of [
        [{}, changedNow],
        [{ remote_changed_after_freeze: true }, changedEarlier],
      ] as const) {
        mock = createQueuedMockSupabase()
        mock.enqueueMany([{ data: [existingRow({ journal_entry_id: 'je-1', ...stored })] }, { data: [] }, { data: null }])

        await upsertWebshopOrders(supabase(), COMPANY, USER, [incoming])

        expect(mock.findCall('webshop_orders', 'update')![0]).not.toHaveProperty('ships_everything')
      }
    })
  })

  describe('billing address', () => {
    const address = {
      customer_address_line1: 'Storgatan 1',
      customer_address_line2: 'Lgh 1102',
      customer_postal_code: '111 22',
      customer_city: 'Stockholm',
    }
    const noAddress = {
      customer_address_line1: null,
      customer_address_line2: null,
      customer_postal_code: null,
      customer_city: null,
    }

    it('stores it on insert, null when the platform does not send it', async () => {
      mock.enqueueMany([
        { data: [] },
        { data: [] },
        {
          data: [
            { id: 'new-1', external_id: 'a' },
            { id: 'new-2', external_id: 'b' },
          ],
        },
      ])

      await upsertWebshopOrders(supabase(), COMPANY, USER, [
        makeUpsert({ external_id: 'a', ...address }),
        makeUpsert({ external_id: 'b' }),
      ])

      const payloads = mock.findCall('webshop_orders', 'insert')![0] as Record<string, unknown>[]
      expect(payloads[0]).toMatchObject(address)
      expect(payloads[1]).toMatchObject(noAddress)
    })

    it('fills it in on an unbooked row synced before the store sent it', async () => {
      mock.enqueueMany([{ data: [existingRow(noAddress)] }, { data: [] }, { data: null }])

      const result = await upsertWebshopOrders(supabase(), COMPANY, USER, [makeUpsert(address)])

      expect(result).toMatchObject({ updated: 1, unchanged: 0 })
      const update = mock.findCall('webshop_orders', 'update')![0] as Record<string, unknown>
      expect(update).toMatchObject(address)
    })

    it('refreshes a corrected address on an unbooked row', async () => {
      mock.enqueueMany([{ data: [existingRow(address)] }, { data: [] }, { data: null }])

      const result = await upsertWebshopOrders(supabase(), COMPANY, USER, [
        makeUpsert({ ...address, customer_address_line1: 'Storgatan 3' }),
      ])

      expect(result).toMatchObject({ updated: 1, unchanged: 0 })
      const update = mock.findCall('webshop_orders', 'update')![0] as Record<string, unknown>
      expect(update.customer_address_line1).toBe('Storgatan 3')
    })

    it('counts the same address as unchanged', async () => {
      mock.enqueueMany([{ data: [existingRow(address)] }, { data: [] }])

      const result = await upsertWebshopOrders(supabase(), COMPANY, USER, [makeUpsert(address)])

      expect(result).toMatchObject({ updated: 0, unchanged: 1 })
    })

    it('leaves a booked row alone, like the other customer fields', async () => {
      mock.enqueueMany([{ data: [existingRow({ journal_entry_id: 'je-1', ...noAddress })] }, { data: [] }])

      const result = await upsertWebshopOrders(supabase(), COMPANY, USER, [makeUpsert(address)])

      expect(result).toMatchObject({ updated: 0, unchanged: 1 })
      expect(mock.findCall('webshop_orders', 'update')).toBeUndefined()
    })
  })

  describe("the buyer's VAT number", () => {
    it('stores it on insert, null when the platform does not send it', async () => {
      mock.enqueueMany([
        { data: [] },
        { data: [] },
        {
          data: [
            { id: 'new-1', external_id: 'a' },
            { id: 'new-2', external_id: 'b' },
          ],
        },
      ])

      await upsertWebshopOrders(supabase(), COMPANY, USER, [
        makeUpsert({ external_id: 'a', customer_vat_number: 'DE123456789' }),
        makeUpsert({ external_id: 'b' }),
      ])

      const payloads = mock.findCall('webshop_orders', 'insert')![0] as Record<string, unknown>[]
      expect(payloads[0].customer_vat_number).toBe('DE123456789')
      expect(payloads[1].customer_vat_number).toBeNull()
    })

    it('fills it in on an unbooked row synced before it was read', async () => {
      mock.enqueueMany([{ data: [existingRow({ customer_vat_number: null })] }, { data: [] }, { data: null }])

      const result = await upsertWebshopOrders(supabase(), COMPANY, USER, [
        makeUpsert({ customer_vat_number: 'DE123456789' }),
      ])

      expect(result).toMatchObject({ updated: 1, unchanged: 0 })
      const update = mock.findCall('webshop_orders', 'update')![0] as Record<string, unknown>
      expect(update.customer_vat_number).toBe('DE123456789')
    })

    it('counts the same number as unchanged', async () => {
      mock.enqueueMany([{ data: [existingRow({ customer_vat_number: 'DE123456789' })] }, { data: [] }])

      const result = await upsertWebshopOrders(supabase(), COMPANY, USER, [
        makeUpsert({ customer_vat_number: 'DE123456789' }),
      ])

      expect(result).toMatchObject({ updated: 0, unchanged: 1 })
    })

    it('leaves a booked row alone, like the other customer fields', async () => {
      mock.enqueueMany([{ data: [existingRow({ journal_entry_id: 'je-1', customer_vat_number: null })] }, { data: [] }])

      const result = await upsertWebshopOrders(supabase(), COMPANY, USER, [
        makeUpsert({ customer_vat_number: 'DE123456789' }),
      ])

      expect(result).toMatchObject({ updated: 0, unchanged: 1 })
      expect(mock.findCall('webshop_orders', 'update')).toBeUndefined()
    })
  })

  describe('the taxed country a WooCommerce row carries', () => {
    // The sync now: the destination, with the billing country beside the address.
    const taxed = { customer_country: 'DE', customer_country_taxed: true, customer_address_country: 'SE' }
    // Synced before: the billing country, no reading, no address country.
    const billing = { customer_country: 'SE', customer_country_taxed: false, customer_address_country: null }

    it('stores the reading and the billing country on insert, false and null when not sent', async () => {
      mock.enqueueMany([
        { data: [] },
        { data: [] },
        {
          data: [
            { id: 'new-1', external_id: 'a' },
            { id: 'new-2', external_id: 'b' },
          ],
        },
      ])

      await upsertWebshopOrders(supabase(), COMPANY, USER, [
        makeUpsert({ external_id: 'a', ...taxed }),
        makeUpsert({ external_id: 'b' }),
      ])

      const payloads = mock.findCall('webshop_orders', 'insert')![0] as Record<string, unknown>[]
      expect(payloads[0]).toMatchObject(taxed)
      expect(payloads[1]).toMatchObject({ customer_country_taxed: false, customer_address_country: null })
    })

    it('replaces the billing country of an unbooked row with the destination', async () => {
      mock.enqueueMany([{ data: [existingRow(billing)] }, { data: [] }, { data: null }])

      const result = await upsertWebshopOrders(supabase(), COMPANY, USER, [makeUpsert(taxed)])

      expect(result).toMatchObject({ updated: 1, unchanged: 0 })
      const update = mock.findCall('webshop_orders', 'update')![0] as Record<string, unknown>
      expect(update).toMatchObject(taxed)
    })

    it('marks an unbooked row whose goods went to its billing country, though the country is the same', async () => {
      mock.enqueueMany([{ data: [existingRow(billing)] }, { data: [] }, { data: null }])

      const result = await upsertWebshopOrders(supabase(), COMPANY, USER, [
        makeUpsert({ customer_country: 'SE', customer_country_taxed: true, customer_address_country: 'SE' }),
      ])

      expect(result).toMatchObject({ updated: 1, unchanged: 0 })
      const update = mock.findCall('webshop_orders', 'update')![0] as Record<string, unknown>
      expect(update).toMatchObject({ customer_country: 'SE', customer_country_taxed: true })
    })

    it('counts a row synced with the same reading as unchanged', async () => {
      mock.enqueueMany([{ data: [existingRow(taxed)] }, { data: [] }])

      const result = await upsertWebshopOrders(supabase(), COMPANY, USER, [makeUpsert(taxed)])

      expect(result).toMatchObject({ updated: 0, unchanged: 1 })
    })

    it('keeps the billing country a booked row was booked with, and says so', async () => {
      mock.enqueueMany([{ data: [existingRow({ journal_entry_id: 'je-1', ...billing })] }, { data: [] }])

      const result = await upsertWebshopOrders(supabase(), COMPANY, USER, [makeUpsert(taxed)])

      expect(result).toMatchObject({ updated: 0, unchanged: 1 })
      expect(mock.findCall('webshop_orders', 'update')).toBeUndefined()
    })

    it('fills in a booked row without a country with the destination and its reading', async () => {
      mock.enqueueMany([
        { data: [existingRow({ journal_entry_id: 'je-1', customer_country: null, customer_country_taxed: false })] },
        { data: [] },
        { data: null }, // safe-field update
      ])

      await upsertWebshopOrders(supabase(), COMPANY, USER, [makeUpsert(taxed)])

      const update = mock.findCall('webshop_orders', 'update')![0] as Record<string, unknown>
      expect(update).toMatchObject({ customer_country: 'DE', customer_country_taxed: true })
      expect(update).not.toHaveProperty('customer_address_country')
    })
  })

  it('fills in the country on a booked row that has none (crm#1032)', async () => {
    mock.enqueueMany([
      { data: [existingRow({ journal_entry_id: 'je-1', customer_country: null })] },
      { data: [] },
      { data: null }, // safe-field update
    ])

    const result = await upsertWebshopOrders(supabase(), COMPANY, USER, [
      makeUpsert({ customer_country: 'DK' }),
    ])

    expect(result).toMatchObject({ updated: 1, unchanged: 0, frozenFlagged: 0 })
    const update = mock.findCall('webshop_orders', 'update')![0] as Record<string, unknown>
    expect(update.customer_country).toBe('DK')
    expect(update).not.toHaveProperty('remote_changed_after_freeze')
    expect(update).not.toHaveProperty('total')
  })

  it('never changes the country a booked row already has', async () => {
    mock.enqueueMany([
      { data: [existingRow({ journal_entry_id: 'je-1', customer_country: 'DK' })] },
      { data: [] },
    ])

    const result = await upsertWebshopOrders(supabase(), COMPANY, USER, [
      makeUpsert({ customer_country: 'DE' }),
    ])

    expect(result).toMatchObject({ updated: 0, unchanged: 1 })
    expect(mock.findCall('webshop_orders', 'update')).toBeUndefined()
  })

  it('never clears the country of a booked row when the store withholds it', async () => {
    mock.enqueueMany([
      { data: [existingRow({ invoice_id: 'inv-1', customer_country: 'NO' })] },
      { data: [] },
      { data: null }, // safe-field update
    ])

    await upsertWebshopOrders(supabase(), COMPANY, USER, [
      makeUpsert({ customer_country: null, status: 'completed' }),
    ])

    const update = mock.findCall('webshop_orders', 'update')![0] as Record<string, unknown>
    expect(update.status).toBe('completed')
    expect(update).not.toHaveProperty('customer_country')
  })

  it('leaves total_sek null when the exchange rate cannot resolve', async () => {
    mock.enqueueMany([
      { data: [] },
      { data: [] },
      { data: [{ id: 'new-1', external_id: 'woo_butik.example.se_order_1001' }] },
    ])

    await upsertWebshopOrders(supabase(), COMPANY, USER, [
      makeUpsert({ currency: 'ISK', total: 900 }),
    ])

    const payload = (mock.findCall('webshop_orders', 'insert')![0] as Record<string, unknown>[])[0]
    expect(payload.total_sek).toBeNull()
    expect(payload.exchange_rate).toBeNull()
  })

  it('converts non-SEK totals with the fetched rate', async () => {
    mock.enqueueMany([
      { data: [] },
      { data: [] },
      { data: [{ id: 'new-1', external_id: 'woo_butik.example.se_order_1001' }] },
    ])

    await upsertWebshopOrders(supabase(), COMPANY, USER, [
      makeUpsert({ currency: 'EUR', total: 100, total_tax: 20 }),
    ])

    const payload = (mock.findCall('webshop_orders', 'insert')![0] as Record<string, unknown>[])[0]
    expect(payload.total_sek).toBe(1150)
    expect(payload.exchange_rate).toBe(11.5)
  })

  it('heals an unbooked row stored with a currency symbol once the sync sends the code', async () => {
    // A store plugin wrote the HTML-encoded SEK symbol into the order
    // currency; the row landed with that string and no SEK amount. The next
    // sync maps it to SEK, and the currency plus everything derived from it
    // is rewritten.
    mock.enqueueMany([
      {
        data: [existingRow({ currency: '&#107;&#114;', total_sek: null, exchange_rate: null })],
      },
      { data: [] },
      { data: null }, // update
    ])

    const result = await upsertWebshopOrders(supabase(), COMPANY, USER, [makeUpsert()])

    expect(result).toMatchObject({ updated: 1, unchanged: 0, frozenFlagged: 0 })
    const update = mock.findCall('webshop_orders', 'update')![0] as Record<string, unknown>
    expect(update).toMatchObject({ currency: 'SEK', total_sek: 500, exchange_rate: 1 })
  })

  it('never rewrites the currency of a booked row stored with a currency symbol', async () => {
    mock.enqueueMany([
      { data: [existingRow({ currency: '&#107;&#114;', journal_entry_id: 'je-1' })] },
      { data: [] },
      { data: null }, // safe-field update (drift flag)
    ])

    const result = await upsertWebshopOrders(supabase(), COMPANY, USER, [makeUpsert()])

    expect(result.frozenFlagged).toBe(1)
    const update = mock.findCall('webshop_orders', 'update')![0] as Record<string, unknown>
    expect(update.remote_changed_after_freeze).toBe(true)
    expect(update).not.toHaveProperty('currency')
    expect(update).not.toHaveProperty('total_sek')
  })

  it('surfaces select errors without throwing', async () => {
    mock.enqueueMany([{ data: null, error: { message: 'boom', code: '500' } }])

    const result = await upsertWebshopOrders(supabase(), COMPANY, USER, [makeUpsert()])

    expect(result.errors).toBe(1)
    expect(result.firstError?.message).toBe('boom')
    expect(result.rows).toEqual([])
  })

  describe('a booked row sent over the API', () => {
    // As the API import stores them: the sender states the Swedish day and the taxed country.
    const apiUpsert = (overrides: Partial<WebshopOrderUpsert> = {}) =>
      makeUpsert({
        platform: 'api',
        store_scope: 'exempelbutiken',
        connection_id: null,
        external_id: 'api_exempelbutiken_order_1001',
        customer_country_taxed: true,
        ...overrides,
      })
    const bookedApiRow = (overrides: Record<string, unknown> = {}) =>
      existingRow({
        external_id: 'api_exempelbutiken_order_1001',
        connection_id: null,
        customer_country_taxed: true,
        journal_entry_id: 'je-1',
        ...overrides,
      })

    it('is flagged when a date moves by one day: no UTC day was ever stored for it', async () => {
      mock.enqueueMany([
        { data: [bookedApiRow({ order_date: '2026-12-31', paid_date: '2026-12-31' })] },
        { data: [] },
        { data: null }, // the flag
      ])

      const result = await upsertWebshopOrders(supabase(), COMPANY, USER, [
        apiUpsert({ order_date: '2026-12-31', paid_date: '2027-01-01' }),
      ])

      expect(result).toMatchObject({ frozenFlagged: 1 })
      expect(result.rows).toEqual([
        { external_id: 'api_exempelbutiken_order_1001', id: 'row-1', outcome: 'frozen', remote_changed_after_freeze: true },
      ])
      const update = mock.findCall('webshop_orders', 'update')![0] as Record<string, unknown>
      expect(update.remote_changed_after_freeze).toBe(true)
      expect(update).not.toHaveProperty('paid_date')
    })

    it('leaves the one-day allowance to the store syncs, whose early rows hold the UTC day', async () => {
      mock.enqueueMany([
        { data: [existingRow({ journal_entry_id: 'je-1', order_date: '2026-12-31', paid_date: '2026-12-31' })] },
        { data: [] },
      ])

      const result = await upsertWebshopOrders(supabase(), COMPANY, USER, [
        makeUpsert({ order_date: '2027-01-01', paid_date: '2027-01-01' }),
      ])

      expect(result).toMatchObject({ frozenFlagged: 0, unchanged: 1 })
      expect(mock.findCall('webshop_orders', 'update')).toBeUndefined()
    })

    it('is flagged when its taxed country changes, and keeps the country it was booked with', async () => {
      for (const [bookedCountry, sentCountry] of [
        ['SE', 'DE'],
        [null, 'DE'],
        ['DE', null],
      ]) {
        mock = createQueuedMockSupabase()
        mock.enqueueMany([{ data: [bookedApiRow({ customer_country: bookedCountry })] }, { data: [] }, { data: null }])

        const result = await upsertWebshopOrders(supabase(), COMPANY, USER, [apiUpsert({ customer_country: sentCountry })])

        expect(result.rows).toEqual([
          { external_id: 'api_exempelbutiken_order_1001', id: 'row-1', outcome: 'frozen', remote_changed_after_freeze: true },
        ])
        const update = mock.findCall('webshop_orders', 'update')![0] as Record<string, unknown>
        expect(update.remote_changed_after_freeze).toBe(true)
        expect(update).not.toHaveProperty('customer_country')
        expect(update).not.toHaveProperty('customer_country_taxed')
      }
    })

    it('is not flagged when the same country and figures come again', async () => {
      mock.enqueueMany([{ data: [bookedApiRow({ customer_country: 'DE' })] }, { data: [] }])
      const result = await upsertWebshopOrders(supabase(), COMPANY, USER, [apiUpsert({ customer_country: 'DE' })])
      expect(result.rows).toEqual([
        { external_id: 'api_exempelbutiken_order_1001', id: 'row-1', outcome: 'frozen', remote_changed_after_freeze: false },
      ])
      expect(mock.findCall('webshop_orders', 'update')).toBeUndefined()
    })
  })

  describe('the answer per row', () => {
    const ORDER = 'woo_butik.example.se_order_1001'

    it('names an inserted row with its id, and whether it got a SEK amount', async () => {
      mock.enqueueMany([
        { data: [] },
        { data: [] },
        { data: [{ id: 'new-1', external_id: ORDER }, { id: 'new-2', external_id: 'woo_butik.example.se_order_1002' }] },
      ])

      const result = await upsertWebshopOrders(supabase(), COMPANY, USER, [
        makeUpsert(),
        makeUpsert({ external_id: 'woo_butik.example.se_order_1002', currency: 'ISK' }),
      ])

      expect(result.rows).toEqual([
        { external_id: ORDER, id: 'new-1', outcome: 'inserted', fx_unresolved: false },
        { external_id: 'woo_butik.example.se_order_1002', id: 'new-2', outcome: 'inserted', fx_unresolved: true },
      ])
    })

    it('names an identical row unchanged and a changed open row updated', async () => {
      mock.enqueueMany([{ data: [existingRow()] }, { data: [] }])
      const same = await upsertWebshopOrders(supabase(), COMPANY, USER, [makeUpsert()])
      expect(same.rows).toEqual([{ external_id: ORDER, id: 'row-1', outcome: 'unchanged', fx_unresolved: false }])

      mock = createQueuedMockSupabase()
      mock.enqueueMany([{ data: [existingRow()] }, { data: [] }, { data: null }])
      const moved = await upsertWebshopOrders(supabase(), COMPANY, USER, [makeUpsert({ total: 600 })])
      expect(moved.rows).toEqual([{ external_id: ORDER, id: 'row-1', outcome: 'updated', fx_unresolved: false }])
    })

    it('names a booked row frozen, with its flag, whether or not the figures differ', async () => {
      mock.enqueueMany([{ data: [existingRow({ journal_entry_id: 'je-1' })] }, { data: [] }])
      const same = await upsertWebshopOrders(supabase(), COMPANY, USER, [makeUpsert()])
      expect(same.rows).toEqual([
        { external_id: ORDER, id: 'row-1', outcome: 'frozen', remote_changed_after_freeze: false },
      ])

      mock = createQueuedMockSupabase()
      mock.enqueueMany([{ data: [existingRow({ journal_entry_id: 'je-1' })] }, { data: [] }, { data: null }])
      const drifted = await upsertWebshopOrders(supabase(), COMPANY, USER, [makeUpsert({ total: 600 })])
      expect(drifted.rows).toEqual([
        { external_id: ORDER, id: 'row-1', outcome: 'frozen', remote_changed_after_freeze: true },
      ])
      expect(mock.findCall('webshop_orders', 'update')![0]).toMatchObject({ remote_changed_after_freeze: true })
    })

    it('keeps saying a flagged frozen row changed when the same figures come again', async () => {
      mock.enqueueMany([
        { data: [existingRow({ invoice_id: 'inv-1', remote_changed_after_freeze: true })] },
        { data: [] },
      ])
      const result = await upsertWebshopOrders(supabase(), COMPANY, USER, [makeUpsert({ total: 600 })])
      expect(result.rows).toEqual([
        { external_id: ORDER, id: 'row-1', outcome: 'frozen', remote_changed_after_freeze: true },
      ])
      expect(mock.findCall('webshop_orders', 'update')).toBeUndefined()
    })

    it('leaves out a row whose write failed', async () => {
      mock.enqueueMany([
        { data: [existingRow()] },
        { data: [] },
        { data: null, error: { message: 'write refused', code: '42501' } },
      ])
      const result = await upsertWebshopOrders(supabase(), COMPANY, USER, [makeUpsert({ total: 600 })])
      expect(result).toMatchObject({ errors: 1, updated: 0, rows: [] })
    })
  })

  describe('a dry run', () => {
    const ORDER = 'woo_butik.example.se_order_1001'
    const REFUND = 'woo_butik.example.se_refund_77'
    const refund = () =>
      makeUpsert({
        row_type: 'refund',
        parent_external_id: ORDER,
        external_id: REFUND,
        platform_order_id: '77',
        total: -500,
        total_tax: -100,
      })

    it('decides every row and writes nothing, fetching no exchange rate', async () => {
      const { fetchExchangeRate } = await import('@/lib/currency/riksbanken')
      mock.enqueueMany([
        // Order phase: the booked row and the open one; no legacy rows.
        {
          data: [
            existingRow({ id: 'row-booked', external_id: 'woo_butik.example.se_order_1', journal_entry_id: 'je-1' }),
            existingRow({ id: 'row-open', external_id: 'woo_butik.example.se_order_2' }),
            existingRow({ id: 'row-same', external_id: 'woo_butik.example.se_order_3' }),
          ],
        },
        { data: [] },
        // Refund phase.
        { data: [] },
        { data: [] },
      ])

      const result = await upsertWebshopOrders(
        supabase(),
        COMPANY,
        USER,
        [
          makeUpsert({ external_id: 'woo_butik.example.se_order_1', total: 600 }),
          makeUpsert({ external_id: 'woo_butik.example.se_order_2', total: 600, currency: 'EUR' }),
          makeUpsert({ external_id: 'woo_butik.example.se_order_3' }),
          makeUpsert(),
          refund(),
        ],
        { dryRun: true },
      )

      expect(result).toMatchObject({ inserted: 2, updated: 2, unchanged: 1, frozenFlagged: 1, errors: 0 })
      expect(result.rows).toEqual([
        { external_id: 'woo_butik.example.se_order_1', id: 'row-booked', outcome: 'frozen', remote_changed_after_freeze: true },
        { external_id: 'woo_butik.example.se_order_2', id: 'row-open', outcome: 'updated' },
        { external_id: 'woo_butik.example.se_order_3', id: 'row-same', outcome: 'unchanged' },
        { external_id: ORDER, id: null, outcome: 'inserted' },
        { external_id: REFUND, id: null, outcome: 'inserted' },
      ])
      expect(mock.findCall('webshop_orders', 'insert')).toBeUndefined()
      expect(mock.findCall('webshop_orders', 'update')).toBeUndefined()
      expect(fetchExchangeRate).not.toHaveBeenCalled()
    })

    it('finds the order a refund belongs to among the rows it would insert', async () => {
      // The refund is stored without its order; the order comes in this call.
      mock.enqueueMany([
        { data: [] },
        { data: [] },
        { data: [existingRow({ id: 'refund-row', external_id: REFUND, total: -500, total_tax: -100, parent_order_id: null })] },
        { data: [] },
      ])

      const result = await upsertWebshopOrders(supabase(), COMPANY, USER, [makeUpsert(), refund()], { dryRun: true })

      // As the write would: the refund is linked to its order, so it changes.
      expect(result.rows).toEqual([
        { external_id: ORDER, id: null, outcome: 'inserted' },
        { external_id: REFUND, id: 'refund-row', outcome: 'updated' },
      ])
      expect(mock.findCall('webshop_orders', 'update')).toBeUndefined()
    })
  })
})

describe('removeWebshopOrders', () => {
  let mock: ReturnType<typeof createQueuedMockSupabase>
  const supabase = () => mock.supabase as unknown as SupabaseClient

  beforeEach(() => {
    vi.clearAllMocks()
    mock = createQueuedMockSupabase()
  })

  it('deletes unfrozen rows and reports the count', async () => {
    mock.enqueueMany([
      { data: [{ id: 'row-1' }, { id: 'row-2' }] }, // unfrozen candidates
      { data: [] }, // no frozen refund children
      { data: [{ id: 'row-1' }, { id: 'row-2' }] }, // delete
    ])

    const result = await removeWebshopOrders(supabase(), COMPANY, [
      'woo_butik.example.se_order_1001',
      'woo_butik.example.se_order_1002',
    ])

    expect(result).toEqual({ removed: 2, errors: 0 })
    expect(mock.findCall('webshop_orders', 'delete')).toBeDefined()
    // The freeze guards run on the candidate select AND are repeated on the
    // delete statement itself: a row frozen between the two round trips must
    // survive (TOCTOU skeptic finding).
    const guardColumns = [
      'journal_entry_id',
      'invoice_id',
      'manually_booked_at',
      'legacy_transaction_id',
    ]
    expect(mock.findCalls('webshop_orders', 'is').map((args) => args[0])).toEqual([
      ...guardColumns,
      ...guardColumns,
    ])
    // Paid rows are never deleted, on both statements.
    expect(
      mock.findCalls('webshop_orders', 'eq').filter((args) => args[0] === 'is_paid'),
    ).toEqual([
      ['is_paid', false],
      ['is_paid', false],
    ])
  })

  it('does nothing when no unfrozen row matches', async () => {
    mock.enqueueMany([{ data: [] }])

    const result = await removeWebshopOrders(supabase(), COMPANY, [
      'woo_butik.example.se_order_1001',
    ])

    expect(result).toEqual({ removed: 0, errors: 0 })
    expect(mock.findCall('webshop_orders', 'delete')).toBeUndefined()
  })

  it('spares a parent whose refund child is frozen (delete would cascade)', async () => {
    mock.enqueueMany([
      { data: [{ id: 'row-1' }, { id: 'row-2' }] },
      { data: [{ parent_order_id: 'row-1' }] }, // row-1 has a booked refund
      { data: [{ id: 'row-2' }] },
    ])

    const result = await removeWebshopOrders(supabase(), COMPANY, [
      'woo_butik.example.se_order_1001',
      'woo_butik.example.se_order_1002',
    ])

    expect(result).toEqual({ removed: 1, errors: 0 })
    const deleteIn = mock
      .findCalls('webshop_orders', 'in')
      .find((args) => args[0] === 'id')
    expect(deleteIn?.[1]).toEqual(['row-2'])
  })

  it('surfaces delete errors without throwing', async () => {
    mock.enqueueMany([
      { data: [{ id: 'row-1' }] },
      { data: [] },
      { data: null, error: { message: 'boom', code: '500' } },
    ])

    const result = await removeWebshopOrders(supabase(), COMPANY, [
      'woo_butik.example.se_order_1001',
    ])

    expect(result.removed).toBe(0)
    expect(result.errors).toBe(1)
    expect(result.firstError?.message).toBe('boom')
  })

  it('returns immediately on an empty id list', async () => {
    const result = await removeWebshopOrders(supabase(), COMPANY, [])
    expect(result).toEqual({ removed: 0, errors: 0 })
  })
})
