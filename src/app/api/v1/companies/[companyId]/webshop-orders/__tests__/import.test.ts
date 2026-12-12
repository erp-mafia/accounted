/**
 * PUT /api/v1/companies/:companyId/webshop-orders (webshop-orders.import,
 * src/lib/operations/webshop-orders.ts) through the v1 door, down to the rows
 * it writes: the request's checks, the hold, and upsertWebshopOrders() over a
 * table that keeps what it is given, so a second request meets the rows of
 * the first. The checks and the mapping are pinned field by field in
 * lib/webshop-orders/__tests__/api-import.test.ts.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase, isIdempotencyClaim, type TableMockResolver, type TableMockResult } from '@/tests/helpers'

beforeAll(() => {
  if (process.env.NODE_ENV !== 'test') throw new Error('NODE_ENV=test required')
  process.env.NEXT_PUBLIC_SUPABASE_URL ||= 'http://localhost:54321'
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||= 'test-anon-key'
})

vi.mock('@/lib/auth/api-keys', async () => {
  const actual = await vi.importActual<typeof import('@/lib/auth/api-keys')>('@/lib/auth/api-keys')
  return { ...actual, validateApiKey: vi.fn(), createServiceClientNoCookies: vi.fn() }
})
vi.mock('@supabase/supabase-js', async () => {
  const actual = await vi.importActual<typeof import('@supabase/supabase-js')>('@supabase/supabase-js')
  return { ...actual, createClient: vi.fn().mockReturnValue({}) }
})
vi.mock('@/lib/entitlements/multi-user', async () => {
  const actual = await vi.importActual<typeof import('@/lib/entitlements/multi-user')>('@/lib/entitlements/multi-user')
  return { ...actual, getMultiUserState: vi.fn().mockResolvedValue({ state: 'active' }), isMembershipDormant: () => false }
})
vi.mock('@/lib/init', () => ({ ensureInitialized: vi.fn() }))

// Riksbanken: a rate for EUR, none for ISK.
const fetchExchangeRateMock = vi.fn(async (currency: string) =>
  currency === 'EUR' ? { currency, rate: 11.5, date: '2026-12-01' } : null,
)
vi.mock('@/lib/currency/riksbanken', async () => {
  const actual = await vi.importActual<typeof import('@/lib/currency/riksbanken')>('@/lib/currency/riksbanken')
  return { ...actual, fetchExchangeRate: (currency: string) => fetchExchangeRateMock(currency) }
})

// The door writes rows and nothing else: the engine must never be reached.
const createDraftEntryMock = vi.fn()
const commitEntryMock = vi.fn()
const createJournalEntryMock = vi.fn()
vi.mock('@/lib/bookkeeping/engine', async () => {
  const actual = await vi.importActual<typeof import('@/lib/bookkeeping/engine')>('@/lib/bookkeeping/engine')
  return {
    ...actual,
    createDraftEntry: (...a: unknown[]) => createDraftEntryMock(...a),
    commitEntry: (...a: unknown[]) => commitEntryMock(...a),
    createJournalEntry: (...a: unknown[]) => createJournalEntryMock(...a),
  }
})

import { validateApiKey, createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { PUT as importRoute } from '../route'

const mockValidate = validateApiKey as ReturnType<typeof vi.fn>
const mockServiceClient = createServiceClientNoCookies as ReturnType<typeof vi.fn>

const COMPANY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const MEMBER = { data: { company_id: COMPANY_ID, role: 'member' }, error: null }
const URL = `https://x.test/api/v1/companies/${COMPANY_ID}/webshop-orders`

type StoredRow = Record<string, unknown> & { id: string; external_id: string; order_number: string }

/**
 * webshop_orders as a table that keeps its rows: an insert stores them, an
 * update changes the row it names, and the reads answer from what is stored.
 */
function ordersTable(rows: StoredRow[]): TableMockResolver {
  let nextId = rows.length + 1
  const uuid = (n: number) => `bbbbbbbb-bbbb-4bbb-8bbb-${String(n).padStart(12, '0')}`
  return (calls) => {
    const call = (method: string) => calls.find((c) => c.method === method)
    const filter = (method: string, column: string) =>
      calls.find((c) => c.method === method && c.args[0] === column)?.args[1]

    const insert = call('insert')
    if (insert) {
      const inserted: StoredRow[] = (insert.args[0] as StoredRow[]).map((payload) => ({
        journal_entry_id: null,
        invoice_id: null,
        manually_booked_at: null,
        remote_changed_after_freeze: false,
        ...payload,
        id: uuid(nextId++),
      }))
      rows.push(...inserted)
      return { data: inserted.map(({ id, external_id }) => ({ id, external_id })), error: null }
    }
    const update = call('update')
    if (update) {
      const row = rows.find((r) => r.id === filter('eq', 'id'))
      if (row) Object.assign(row, update.args[0] as Record<string, unknown>)
      return { data: null, error: null }
    }
    const platforms = filter('in', 'platform') as string[] | undefined
    if (platforms) {
      const numbers = filter('in', 'order_number') as string[]
      return {
        data: rows
          .filter((r) => platforms.includes(r.platform as string) && numbers.includes(r.order_number))
          .map((r) => ({ order_number: r.order_number })),
        error: null,
      }
    }
    const externalIds = (filter('in', 'external_id') as string[] | undefined) ?? []
    const platform = filter('eq', 'platform')
    return {
      data: rows.filter((r) => externalIds.includes(r.external_id) && (platform === undefined || r.platform === platform)),
      error: null,
    }
  }
}

function makeClient(rows: StoredRow[] = [], byTable: Record<string, TableMockResult | TableMockResult[] | TableMockResolver> = {}) {
  const { supabase, calls } = createTableMockSupabase({
    company_members: MEMBER,
    webshop_orders: ordersTable(rows),
    transactions: { data: [], error: null },
    webshop_store_settings: { data: null, error: null },
    ...byTable,
  })
  return Object.assign(supabase, { calls, rows })
}

const WRITES = new Set(['insert', 'update', 'upsert', 'delete'])
const wrote = (client: ReturnType<typeof makeClient>) =>
  client.calls.some((c) => WRITES.has(c.method) || (c.method === 'rpc' && !isIdempotencyClaim(c)))

function order(overrides: Record<string, unknown> = {}) {
  return {
    order_id: '1042',
    order_number: 'A-1042',
    order_date: '2026-12-01T09:12:00+01:00',
    paid: true,
    paid_date: '2026-12-01',
    currency: 'SEK',
    total: 1250,
    taxed_country: 'SE',
    payment_method: 'card',
    vat_breakdown: [{ rate: 25, net: 1000, tax: 250 }],
    ...overrides,
  }
}

function refund(overrides: Record<string, unknown> = {}) {
  return {
    refund_id: 'r-7',
    order_id: '1042',
    refund_date: '2026-12-03',
    total: 625,
    vat_breakdown: [{ rate: 25, net: 500, tax: 125 }],
    ...overrides,
  }
}

const body = (overrides: Record<string, unknown> = {}) => ({
  store_key: 'exempelbutiken',
  store_label: 'Exempelbutiken',
  orders: [order()],
  ...overrides,
})

/** No Idempotency-Key: the rows' own keys make a repeat safe. */
function send(payload: unknown = body(), query = '') {
  return importRoute(
    new Request(`${URL}${query}`, {
      method: 'PUT',
      body: JSON.stringify(payload),
      headers: { Authorization: 'Bearer test-fixture-not-a-real-key', 'Content-Type': 'application/json' },
    }),
    { params: Promise.resolve({ companyId: COMPANY_ID }) },
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  mockValidate.mockResolvedValue({
    userId: 'user-1',
    companyId: COMPANY_ID,
    apiKeyId: 'ak_1',
    apiKeyName: 'CI key',
    scopes: ['transactions:read', 'transactions:write'],
    mode: 'live',
  })
})

describe('PUT /api/v1/companies/:companyId/webshop-orders', () => {
  it('401 when the API key is rejected', async () => {
    mockValidate.mockResolvedValue({ error: 'Invalid API key', status: 401 })
    mockServiceClient.mockReturnValue(makeClient())
    expect((await send()).status).toBe(401)
  })

  it('403 with transactions:read alone: sending orders is a write', async () => {
    mockValidate.mockResolvedValue({ userId: 'user-1', companyId: COMPANY_ID, scopes: ['transactions:read'], mode: 'live' })
    const client = makeClient()
    mockServiceClient.mockReturnValue(client)
    expect((await send()).status).toBe(403)
    expect(wrote(client)).toBe(false)
  })

  it('404 for a company the key does not reach', async () => {
    const client = makeClient([], { company_members: { data: null, error: null } })
    mockServiceClient.mockReturnValue(client)
    const res = await send()
    expect(res.status).toBe(404)
    expect(wrote(client)).toBe(false)
  })

  it('400 VALIDATION_ERROR for a request that is not the contract', async () => {
    const client = makeClient()
    mockServiceClient.mockReturnValue(client)
    for (const payload of [
      body({ store_key: 'Min Butik' }),
      body({ orders: [{ ...order(), taxed_country: undefined }] }),
      body({ orders: [{ ...order(), total: '1250' }] }),
      body({ orders: [{ ...order(), exchange_rate: 11.5 }] }),
    ]) {
      const res = await send(payload)
      expect(res.status).toBe(400)
      expect((await res.json()).error.code).toBe('VALIDATION_ERROR')
    }
    expect(wrote(client)).toBe(false)
  })

  it('400 WEBSHOP_ORDERS_IMPORT_INVALID for a request without rows, or with more than 500', async () => {
    mockServiceClient.mockReturnValue(makeClient())
    const empty = await send(body({ orders: [] }))
    expect(empty.status).toBe(400)
    expect((await empty.json()).error).toMatchObject({ code: 'WEBSHOP_ORDERS_IMPORT_INVALID', details: { problem: 'no_rows' } })

    const orders = Array.from({ length: 300 }, (_, i) => order({ order_id: `o-${i}` }))
    const refunds = Array.from({ length: 201 }, (_, i) => refund({ refund_id: `r-${i}`, order_id: `o-${i}` }))
    const tooMany = await send(body({ orders, refunds }))
    expect(tooMany.status).toBe(400)
    expect((await tooMany.json()).error.details).toMatchObject({ problem: 'too_many_rows', max_rows: 500, received: 501 })
  })

  it('400 with every failing row named, and nothing written, when sums, a date and a refund are wrong', async () => {
    const client = makeClient()
    mockServiceClient.mockReturnValue(client)
    const res = await send(
      body({
        orders: [
          order(),
          // The total is not the net plus the VAT.
          order({ order_id: '1043', total: 1299 }),
          // A timestamp that names no instant.
          order({ order_id: '1044', paid_date: '2026-12-31T23:30:00' }),
        ],
        // A refund of an order that was never sent.
        refunds: [refund({ order_id: '900' })],
      }),
    )
    expect(res.status).toBe(400)
    const { error } = await res.json()
    expect(error.code).toBe('WEBSHOP_ORDERS_IMPORT_INVALID')
    expect(error.details.rows).toEqual([
      { kind: 'order', index: 1, source_id: '1043', code: 'sum_mismatch', field: 'total' },
      { kind: 'order', index: 2, source_id: '1044', code: 'date_without_offset', field: 'paid_date' },
      { kind: 'refund', index: 0, source_id: 'r-7', code: 'refund_parent_unknown', field: 'order_id' },
    ])
    expect(wrote(client)).toBe(false)
  })

  it('stores a new order and its refund as rows of the Orders page, and books nothing', async () => {
    const client = makeClient()
    mockServiceClient.mockReturnValue(client)
    const res = await send(body({ refunds: [refund()] }))
    expect(res.status).toBe(200)
    const { data } = await res.json()
    expect(data).toMatchObject({ store_key: 'exempelbutiken', inserted: 2, updated: 0, unchanged: 0, frozen: 0, held_elsewhere: 0 })
    expect(data.rows).toEqual([
      { kind: 'order', index: 0, source_id: '1042', external_id: 'api_exempelbutiken_order_1042', outcome: 'inserted', webshop_order_id: client.rows[0].id },
      { kind: 'refund', index: 0, source_id: 'r-7', external_id: 'api_exempelbutiken_refund_r-7', outcome: 'inserted', webshop_order_id: client.rows[1].id },
    ])

    expect(client.rows[0]).toMatchObject({
      company_id: COMPANY_ID,
      user_id: 'user-1',
      platform: 'api',
      store_scope: 'exempelbutiken',
      store_label: 'Exempelbutiken',
      connection_id: null,
      row_type: 'order',
      order_number: 'A-1042',
      is_paid: true,
      order_date: '2026-12-01',
      paid_date: '2026-12-01',
      currency: 'SEK',
      total: 1250,
      total_tax: 250,
      total_sek: 1250,
      exchange_rate: 1,
      customer_country: 'SE',
      customer_country_taxed: true,
      payment_method: 'card',
    })
    // The refund is its order's negative row, linked to it.
    expect(client.rows[1]).toMatchObject({
      row_type: 'refund',
      parent_order_id: client.rows[0].id,
      total: -625,
      total_tax: -125,
      vat_breakdown: [{ rate: 25, net: 500, tax: 125 }],
      order_number: 'A-1042',
    })
    // Every read of the table names the company (an insert carries it in its rows).
    const on = (method: string) => client.calls.filter((c) => c.table === 'webshop_orders' && c.method === method)
    const companyFilters = on('eq').filter((c) => c.args[0] === 'company_id')
    expect(companyFilters.every((c) => c.args[1] === COMPANY_ID)).toBe(true)
    expect(companyFilters).toHaveLength(on('select').length - on('insert').length)
    expect(createDraftEntryMock).not.toHaveBeenCalled()
    expect(commitEntryMock).not.toHaveBeenCalled()
    expect(createJournalEntryMock).not.toHaveBeenCalled()
    expect(client.calls.some((c) => c.table === 'journal_entries' || c.table === 'journal_entry_lines')).toBe(false)
  })

  it('answers unchanged, and writes nothing, when the same request comes again', async () => {
    const client = makeClient()
    mockServiceClient.mockReturnValue(client)
    await send(body({ refunds: [refund()] }))
    const writesBefore = client.calls.filter((c) => WRITES.has(c.method)).length

    const res = await send(body({ refunds: [refund()] }))
    expect(res.status).toBe(200)
    const { data } = await res.json()
    expect(data).toMatchObject({ inserted: 0, updated: 0, unchanged: 2 })
    expect(data.rows.map((r: { outcome: string }) => r.outcome)).toEqual(['unchanged', 'unchanged'])
    expect(client.calls.filter((c) => WRITES.has(c.method)).length).toBe(writesBefore)
    expect(client.rows).toHaveLength(2)
  })

  it('updates an order that changed while it is not booked', async () => {
    const client = makeClient()
    mockServiceClient.mockReturnValue(client)
    await send()

    const res = await send(body({ orders: [order({ total: 1875, vat_breakdown: [{ rate: 25, net: 1500, tax: 375 }] })] }))
    const { data } = await res.json()
    expect(data.rows).toEqual([
      { kind: 'order', index: 0, source_id: '1042', external_id: 'api_exempelbutiken_order_1042', outcome: 'updated', webshop_order_id: client.rows[0].id },
    ])
    expect(client.rows).toHaveLength(1)
    expect(client.rows[0]).toMatchObject({ total: 1875, total_tax: 375, total_sek: 1875, vat_breakdown: [{ rate: 25, net: 1500, tax: 375 }] })
  })

  it('never changes a booked order: it answers frozen and flags the row when the figures differ', async () => {
    const client = makeClient()
    mockServiceClient.mockReturnValue(client)
    await send()
    client.rows[0].journal_entry_id = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'

    // The same figures: frozen, nothing to flag.
    const same = await (await send()).json()
    expect(same.data.rows[0]).toMatchObject({ outcome: 'frozen', remote_changed_after_freeze: false })

    // Other figures: not refused, not written over, flagged.
    const res = await send(body({ orders: [order({ total: 1875, vat_breakdown: [{ rate: 25, net: 1500, tax: 375 }] })] }))
    expect(res.status).toBe(200)
    const { data } = await res.json()
    expect(data).toMatchObject({ frozen: 1, updated: 0 })
    expect(data.rows[0]).toMatchObject({ outcome: 'frozen', remote_changed_after_freeze: true, webshop_order_id: client.rows[0].id })
    expect(client.rows[0]).toMatchObject({ total: 1250, total_tax: 250, remote_changed_after_freeze: true })
  })

  it('holds an order number a connected store already has, and its refund, instead of counting the sale twice', async () => {
    const client = makeClient([
      { id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', platform: 'shopify', external_id: 'shopify_exempel.myshopify.com_order_1', order_number: 'A-1042' },
    ])
    mockServiceClient.mockReturnValue(client)
    const res = await send(body({ orders: [order(), order({ order_id: '1043', order_number: 'A-1043' })], refunds: [refund()] }))
    expect(res.status).toBe(200)
    const { data } = await res.json()
    expect(data).toMatchObject({ inserted: 1, held_elsewhere: 2 })
    expect(data.rows.map((r: { source_id: string; outcome: string; webshop_order_id: string | null }) => [r.source_id, r.outcome, r.webshop_order_id])).toEqual([
      ['1042', 'held_elsewhere', null],
      ['1043', 'inserted', client.rows[1].id],
      ['r-7', 'held_elsewhere', null],
    ])
    expect(client.rows.map((r) => r.external_id)).toEqual(['shopify_exempel.myshopify.com_order_1', 'api_exempelbutiken_order_1043'])
    // Asked of the platforms with their own integration, in this company.
    expect(client.calls).toContainEqual({ table: 'webshop_orders', method: 'in', args: ['platform', ['woocommerce', 'shopify']] })
  })

  it('takes a refund of an order sent in an earlier request', async () => {
    const client = makeClient()
    mockServiceClient.mockReturnValue(client)
    await send(body({ orders: [order({ taxed_country: 'DE', vat_breakdown: [{ rate: 19, net: 1050.42, tax: 199.58 }] })] }))

    const res = await send(body({ orders: [], refunds: [refund({ total: 595, vat_breakdown: [{ rate: 19, net: 500, tax: 95 }] })] }))
    expect(res.status).toBe(200)
    expect(client.rows[1]).toMatchObject({
      row_type: 'refund',
      parent_order_id: client.rows[0].id,
      order_number: 'A-1042',
      customer_country: 'DE',
      customer_country_taxed: true,
      payment_method: 'card',
      total: -595,
    })
  })

  it('warns about an order taxed abroad in a store without accounts for the country, and not once it has them', async () => {
    const german = body({ orders: [order({ taxed_country: 'DE', total: 1190, vat_breakdown: [{ rate: 19, net: 1000, tax: 190 }] })] })

    mockServiceClient.mockReturnValue(makeClient())
    const bare = await (await send(german)).json()
    expect(bare.data.rows[0]).toMatchObject({ outcome: 'inserted', warnings: ['foreign_country_without_rules'] })
    expect(bare.meta.warnings.map((w: { code: string }) => w.code)).toEqual(['foreign_country_without_rules'])

    const withRules = makeClient([], {
      webshop_store_settings: {
        data: { country_account_rules: [{ country: 'EU', vat_rate: null, mode: 'accounts', revenue_account: '3106', vat_account: '2670' }] },
        error: null,
      },
    })
    mockServiceClient.mockReturnValue(withRules)
    const ruled = await (await send(german)).json()
    expect(ruled.data.rows[0].warnings).toBeUndefined()
    expect(ruled.meta.warnings).toBeUndefined()
    expect(withRules.calls).toContainEqual({ table: 'webshop_store_settings', method: 'eq', args: ['store_scope', 'exempelbutiken'] })
    expect(withRules.calls).toContainEqual({ table: 'webshop_store_settings', method: 'eq', args: ['company_id', COMPANY_ID] })
  })

  it('converts a foreign order at Riksbanken\'s rate and says when there is none yet', async () => {
    const client = makeClient()
    mockServiceClient.mockReturnValue(client)
    const res = await send(
      body({
        orders: [
          order({ currency: 'EUR', total: 125, vat_breakdown: [{ rate: 25, net: 100, tax: 25 }] }),
          order({ order_id: '1043', currency: 'ISK', total: 125, vat_breakdown: [{ rate: 25, net: 100, tax: 25 }] }),
        ],
      }),
    )
    const json = await res.json()
    expect(client.rows[0]).toMatchObject({ currency: 'EUR', total_sek: 1437.5, exchange_rate: 11.5 })
    expect(client.rows[1]).toMatchObject({ currency: 'ISK', total_sek: null, exchange_rate: null })
    expect(json.data.rows[0].warnings).toBeUndefined()
    expect(json.data.rows[1].warnings).toEqual(['fx_unresolved'])
    expect(json.meta.warnings.map((w: { code: string }) => w.code)).toEqual(['fx_unresolved'])
  })

  it('a dry run answers what would happen to each row and writes nothing', async () => {
    const client = makeClient()
    mockServiceClient.mockReturnValue(client)
    await send()
    client.rows[0].journal_entry_id = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
    const writesBefore = client.calls.filter((c) => WRITES.has(c.method)).length

    const res = await send(
      body({
        orders: [order({ total: 1875, vat_breakdown: [{ rate: 25, net: 1500, tax: 375 }] }), order({ order_id: '1043', order_number: 'A-1043', currency: 'EUR' })],
        refunds: [refund({ order_id: '1043' })],
      }),
      '?dry_run=true',
    )
    expect(res.status).toBe(200)
    const { data } = await res.json()
    expect(data.dry_run).toBe(true)
    expect(data.preview).toMatchObject({ inserted: 2, frozen: 1 })
    expect(data.preview.rows).toEqual([
      { kind: 'order', index: 0, source_id: '1042', external_id: 'api_exempelbutiken_order_1042', outcome: 'frozen', webshop_order_id: client.rows[0].id, remote_changed_after_freeze: true },
      { kind: 'order', index: 1, source_id: '1043', external_id: 'api_exempelbutiken_order_1043', outcome: 'inserted', webshop_order_id: null },
      { kind: 'refund', index: 0, source_id: 'r-7', external_id: 'api_exempelbutiken_refund_r-7', outcome: 'inserted', webshop_order_id: null },
    ])
    expect(client.calls.filter((c) => WRITES.has(c.method)).length).toBe(writesBefore)
    expect(client.rows).toHaveLength(1)
    expect(client.rows[0].remote_changed_after_freeze).toBe(false)
    expect(fetchExchangeRateMock).not.toHaveBeenCalled()
  })

  it('a dry run refuses what the write would refuse', async () => {
    const client = makeClient()
    mockServiceClient.mockReturnValue(client)
    const res = await send(body({ orders: [order({ total: 1299 })] }), '?dry_run=true')
    expect(res.status).toBe(400)
    expect((await res.json()).error.code).toBe('WEBSHOP_ORDERS_IMPORT_INVALID')
  })

  it('500 WEBSHOP_ORDERS_IMPORT_FAILED when the rows cannot be written', async () => {
    const client = makeClient([], {
      webshop_orders: (calls) =>
        calls.some((c) => c.method === 'insert')
          ? { data: null, error: { message: 'new row violates check constraint', code: '23514' } }
          : { data: [], error: null },
    })
    mockServiceClient.mockReturnValue(client)
    const res = await send()
    expect(res.status).toBe(500)
    expect((await res.json()).error.code).toBe('WEBSHOP_ORDERS_IMPORT_FAILED')
  })

  it('writes 500 rows a few at a time, every order before any refund', async () => {
    const client = makeClient()
    mockServiceClient.mockReturnValue(client)
    const orders = Array.from({ length: 300 }, (_, i) => order({ order_id: `o-${i}`, order_number: `A-${i}` }))
    const refunds = Array.from({ length: 200 }, (_, i) => refund({ refund_id: `r-${i}`, order_id: `o-${i}` }))
    const res = await send(body({ orders, refunds }))
    expect(res.status).toBe(200)
    const { data } = await res.json()
    expect(data).toMatchObject({ inserted: 500 })
    expect(client.rows).toHaveLength(500)
    // No read names more keys than a URL holds.
    const keyLists = client.calls.filter((c) => c.table === 'webshop_orders' && c.method === 'in').map((c) => (c.args[1] as unknown[]).length)
    expect(Math.max(...keyLists)).toBeLessThanOrEqual(50)
    // Every refund found its order.
    const refundRows = client.rows.filter((r) => r.row_type === 'refund')
    expect(refundRows).toHaveLength(200)
    expect(refundRows.every((r) => typeof r.parent_order_id === 'string')).toBe(true)
  })
})
