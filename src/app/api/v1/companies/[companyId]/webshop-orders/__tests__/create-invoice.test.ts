/**
 * POST /api/v1/companies/:companyId/webshop-orders/:orderId/create-invoice
 * (operation webshop-orders.create-invoice): the Orders page's Skapa faktura
 * through the v1 door. The rules are the page's own
 * (lib/invoices/create-from-webshop-order.ts, pinned in depth by the
 * dashboard route's tests); these pin the door: the scope (a new customer
 * card, and a VAT number on an existing one, only with customers:write), the envelope, a kontantfaktura draft
 * linked to its order, and a dry run that writes nothing.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'

// The same order from Kustom and from the shop's feed (#3810): the rule and
// its reads are tested in lib/webshop-orders/__tests__/same-order.test.ts;
// here the door asks it, and it answers that the row may book unless a test
// says otherwise.
const mockSameOrderRefusal = vi.fn(async (..._args: unknown[]): Promise<string | null> => null)
vi.mock('@/lib/webshop-orders/same-order', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/webshop-orders/same-order')>()),
  sameOrderRefusalOf: (...args: unknown[]) => mockSameOrderRefusal(...args),
}))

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

const buildInvoiceWriteDataMock = vi.fn()
vi.mock('@/lib/invoices/build-invoice-write', () => ({
  buildInvoiceWriteData: (...a: unknown[]) => buildInvoiceWriteDataMock(...a),
}))

const mockValidateVatNumber = vi.fn()
vi.mock('@/lib/vat/vies-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/vat/vies-client')>()),
  validateVatNumber: (...args: unknown[]) => mockValidateVatNumber(...args),
}))

import { validateApiKey, createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { POST } from '../[orderId]/create-invoice/route'

const mockValidate = validateApiKey as ReturnType<typeof vi.fn>
const mockServiceClient = createServiceClientNoCookies as ReturnType<typeof vi.fn>

function makeClient(byTable: Parameters<typeof createTableMockSupabase>[0]) {
  const { supabase, calls } = createTableMockSupabase(byTable)
  return Object.assign(supabase, { calls })
}

const WRITES = new Set(['insert', 'update', 'upsert', 'delete'])
const wroteTo = (client: ReturnType<typeof makeClient>, table: string) =>
  client.calls.some((c) => c.table === table && WRITES.has(c.method))

const COMPANY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const ORDER_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const CUSTOMER_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const INVOICE_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const ORDER_UPDATED_AT = '2026-10-14T08:15:00.123456+00:00'
const MEMBER ={ data: { company_id: COMPANY_ID, role: 'member' }, error: null }
const BASE = `https://x.test/api/v1/companies/${COMPANY_ID}/webshop-orders`

function order(overrides: Record<string, unknown> = {}) {
  return {
    id: ORDER_ID,
    company_id: COMPANY_ID,
    platform: 'shopify',
    store_scope: 'butik.myshopify.com',
    store_label: 'Butiken',
    row_type: 'order',
    order_number: '#1042',
    status: 'paid',
    is_paid: true,
    order_date: '2026-10-13',
    paid_date: '2026-10-14',
    currency: 'SEK',
    total: 1250,
    total_tax: 250,
    total_sek: 1250,
    vat_breakdown: [{ rate: 25, net: 1000, tax: 250 }],
    line_items: [{ name: 'Skidglasögon', quantity: 1, total: 1000, total_tax: 250, vat_rate: 25 }],
    customer_name: 'Kim Köpare',
    customer_company: 'Köparbolaget AB',
    customer_email: 'inkop@kopare.test',
    customer_vat_number: null,
    customer_country: 'SE',
    customer_address_country: null,
    payment_method: 'shopify_payments',
    journal_entry_id: null,
    invoice_id: null,
    legacy_transaction_id: null,
    manually_booked_at: null,
    manually_voided: false,
    hidden_at: null,
    updated_at: ORDER_UPDATED_AT,
    ...overrides,
  }
}

const CUSTOMER = {
  id: CUSTOMER_ID,
  company_id: COMPANY_ID,
  name: 'Köparbolaget AB',
  customer_type: 'swedish_business',
  country: 'SE',
  email: 'inkop@kopare.test',
  default_payment_terms: 30,
  vat_number: null,
  vat_number_validated: false,
}

const BUILD = {
  ok: true,
  invoiceFields: {
    customer_id: CUSTOMER_ID,
    invoice_date: '2026-10-14',
    due_date: '2026-11-13',
    currency: 'SEK',
    subtotal: 1000,
    vat_amount: 250,
    total: 1250,
  },
  items: [
    { sort_order: 0, description: 'Skidglasögon', quantity: 1, unit: 'st', unit_price: 1000, line_total: 1000, vat_rate: 25, vat_amount: 250 },
  ],
}

function request(id: string, body: Record<string, unknown> = {}, query = ''): Request {
  return new Request(`${BASE}/${id}/create-invoice${query}`, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer test-fixture-not-a-real-key',
      'Idempotency-Key': crypto.randomUUID(),
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  })
}

const post = (body: Record<string, unknown> = {}, { id = ORDER_ID, query = '' } = {}) =>
  POST(request(id, body, query), { params: Promise.resolve({ companyId: COMPANY_ID, orderId: id }) })

beforeEach(() => {
  vi.clearAllMocks()
  mockValidate.mockResolvedValue({
    userId: 'user-1',
    companyId: COMPANY_ID,
    apiKeyId: 'ak_1',
    apiKeyName: 'CI key',
    scopes: ['invoices:write'],
    mode: 'live',
  })
  buildInvoiceWriteDataMock.mockResolvedValue(BUILD)
})

describe('POST /api/v1/companies/:companyId/webshop-orders/:orderId/create-invoice', () => {
  it('401 when the API key is rejected', async () => {
    mockValidate.mockResolvedValue({ error: 'Invalid API key', status: 401 })
    mockServiceClient.mockReturnValue(makeClient({}))
    expect((await post()).status).toBe(401)
  })

  it('403 for a key with invoices:draft only: the link also takes the order off the day booking', async () => {
    mockValidate.mockResolvedValue({ userId: 'user-1', companyId: COMPANY_ID, scopes: ['invoices:draft'], mode: 'live' })
    mockServiceClient.mockReturnValue(makeClient({ company_members: MEMBER }))
    expect((await post()).status).toBe(403)
  })

  it('400 VALIDATION_ERROR for an order id that is not a UUID, and for a customer_id that is not one', async () => {
    mockServiceClient.mockReturnValue(makeClient({ company_members: MEMBER }))
    const badId = await post({}, { id: 'nope' })
    expect(badId.status).toBe(400)
    expect((await badId.json()).error.code).toBe('VALIDATION_ERROR')
    const badCustomer = await post({ customer_id: 'nope' })
    expect(badCustomer.status).toBe(400)
    expect((await badCustomer.json()).error.code).toBe('VALIDATION_ERROR')
  })

  it('404 WEBSHOP_ORDER_NOT_FOUND for an order outside the company', async () => {
    const client = makeClient({ company_members: MEMBER, webshop_orders: { data: null, error: null } })
    mockServiceClient.mockReturnValue(client)
    const res = await post()
    expect(res.status).toBe(404)
    expect((await res.json()).error.code).toBe('WEBSHOP_ORDER_NOT_FOUND')
    expect(client.calls).toContainEqual({ table: 'webshop_orders', method: 'eq', args: ['company_id', COMPANY_ID] })
  })

  it('409 WEBSHOP_ORDER_ALREADY_INVOICED for an order that already has its invoice, writing nothing', async () => {
    const client = makeClient({ company_members: MEMBER, webshop_orders: { data: order({ invoice_id: INVOICE_ID }), error: null } })
    mockServiceClient.mockReturnValue(client)
    const res = await post()
    expect(res.status).toBe(409)
    const body = await res.json()
    expect(body.error.code).toBe('WEBSHOP_ORDER_ALREADY_INVOICED')
    expect(body.error.details).toMatchObject({ invoice_id: INVOICE_ID })
    expect(wroteTo(client, 'invoices')).toBe(false)
  })

  it('refuses a kontantfaktura for an unpaid order (WEBSHOP_ORDER_NOT_PAID)', async () => {
    mockServiceClient.mockReturnValue(
      makeClient({ company_members: MEMBER, webshop_orders: { data: order({ is_paid: false, paid_date: null }), error: null } }),
    )
    const res = await post({ paid_at_issue: true })
    expect((await res.json()).error.code).toBe('WEBSHOP_ORDER_NOT_PAID')
  })

  it.each([
    ['refuses it, dry run too, in a store that reports OSS: Danish VAT is not Swedish though the rate is the same', 'accounts', 422],
    ['drafts it in a store that charges Swedish VAT on EU sales', 'swedish', 201],
  ])('an order to Denmark at 25 %%: %s', async (_what, mode, status) => {
    const store = { country_account_rules: [{ country: 'EU', vat_rate: null, mode, ...(mode === 'accounts' ? { revenue_account: '3106', vat_account: '2670' } : {}) }] }
    for (const query of status === 422 ? ['', '?dry_run=true'] : ['']) {
      const client = makeClient({
        company_members: MEMBER,
        webshop_orders: [{ data: order({ customer_country: 'DK', customer_company: null }), error: null }, { data: [{ id: ORDER_ID }], error: null }],
        webshop_store_settings: { data: store, error: null },
        customers: { data: { ...CUSTOMER, customer_type: 'individual' }, error: null },
        invoices: { data: { id: INVOICE_ID, company_id: COMPANY_ID, status: 'draft', invoice_number: null, ...BUILD.invoiceFields }, error: null },
        invoice_items: { data: null, error: null },
      })
      mockServiceClient.mockReturnValue(client)

      const res = await post({ customer_id: CUSTOMER_ID }, { query })
      expect(res.status, query).toBe(status)
      expect(wroteTo(client, 'invoices'), query).toBe(status === 201)
      if (status === 422) {
        const { error } = await res.json()
        expect(error.code).toBe('WEBSHOP_ORDER_VAT_ABROAD')
        expect(error.details).toMatchObject({ country: 'DK', vat_rates: [], oss: true })
      }
    }
  })

  it('creates the kontantfaktura draft dated the paid day, unnumbered, and links the order to it', async () => {
    const client = makeClient({
      company_members: MEMBER,
      webshop_orders: [{ data: order(), error: null }, { data: [{ id: ORDER_ID }], error: null }],
      customers: { data: CUSTOMER, error: null },
      invoices: { data: { id: INVOICE_ID, company_id: COMPANY_ID, status: 'draft', invoice_number: null, ...BUILD.invoiceFields }, error: null },
      invoice_items: { data: null, error: null },
    })
    mockServiceClient.mockReturnValue(client)

    const res = await post({ customer_id: CUSTOMER_ID, paid_at_issue: true })
    expect(res.status).toBe(201)
    expect((await res.json()).data).toEqual({
      webshop_order_id: ORDER_ID,
      invoice_id: INVOICE_ID,
      invoice_status: 'draft',
      customer_id: CUSTOMER_ID,
      customer_created: false,
      customer_vat_number_filled: false,
      invoice_date: '2026-10-14',
      due_date: '2026-11-13',
      currency: 'SEK',
      total: 1250,
    })

    // Dated the day the order was paid, for the customer the key named.
    const built = buildInvoiceWriteDataMock.mock.calls[0][0] as { input: { invoice_date: string; customer_id: string } }
    expect(built.input).toMatchObject({ invoice_date: '2026-10-14', customer_id: CUSTOMER_ID })
    const insert = client.calls.find((c) => c.table === 'invoices' && c.method === 'insert')
    expect(insert?.args[0]).toMatchObject({ company_id: COMPANY_ID, user_id: 'user-1', invoice_number: null })
    // The order now points at the draft, only while nothing else claimed it.
    expect(client.calls).toContainEqual({ table: 'webshop_orders', method: 'update', args: [{ invoice_id: INVOICE_ID }] })
    expect(client.calls).toContainEqual({ table: 'webshop_orders', method: 'is', args: ['journal_entry_id', null] })
    // ...and only while it is the order the draft was built from.
    expect(client.calls).toContainEqual({ table: 'webshop_orders', method: 'eq', args: ['updated_at', ORDER_UPDATED_AT] })
    expect(wroteTo(client, 'customers')).toBe(false)
  })

  it.each([
    ['a paid order with öre states them, as the store was paid', { total: 687.5, total_tax: 137.5 }, false],
    ['a paid order in whole kronor follows the company, so rows an öre beside it still print what was paid', {}, undefined],
    ['an unpaid order follows the company, as any other invoice', { total: 687.5, total_tax: 137.5, is_paid: false, paid_date: null }, undefined],
  ])('öresavrundning: %s', async (_name, state, expected) => {
    mockServiceClient.mockReturnValue(
      makeClient({
        company_members: MEMBER,
        webshop_orders: [{ data: order(state), error: null }, { data: [{ id: ORDER_ID }], error: null }],
        customers: { data: CUSTOMER, error: null },
        invoices: { data: { id: INVOICE_ID, company_id: COMPANY_ID, status: 'draft', invoice_number: null, ...BUILD.invoiceFields }, error: null },
        invoice_items: { data: null, error: null },
      }),
    )

    expect((await post({ customer_id: CUSTOMER_ID })).status).toBe(201)
    const built = buildInvoiceWriteDataMock.mock.calls[0][0] as { input: { ore_rounding?: boolean } }
    expect(built.input.ore_rounding).toBe(expected)
  })

  it('409 CONFLICT when a sync changed the order before the link, and the draft is rolled back', async () => {
    const client = makeClient({
      company_members: MEMBER,
      webshop_orders: [
        { data: order(), error: null },
        // The link matched no row: the order is no longer the one read...
        { data: [], error: null },
        // ...and nothing else claimed it, so a sync changed it.
        { data: { invoice_id: null, journal_entry_id: null, manually_booked_at: null, hidden_at: null }, error: null },
      ],
      customers: { data: CUSTOMER, error: null },
      invoices: { data: { id: INVOICE_ID, company_id: COMPANY_ID, status: 'draft', invoice_number: null, ...BUILD.invoiceFields }, error: null },
      invoice_items: { data: null, error: null },
    })
    mockServiceClient.mockReturnValue(client)

    const res = await post({ customer_id: CUSTOMER_ID, paid_at_issue: true })
    expect(res.status).toBe(409)
    const body = await res.json()
    expect(body.error.code).toBe('CONFLICT')
    expect(body.error.details).toMatchObject({ cause: 'order_changed_by_sync', webshop_order_id: ORDER_ID })
    expect(client.calls.some((c) => c.table === 'invoices' && c.method === 'delete')).toBe(true)
    expect(client.calls.some((c) => c.table === 'invoice_items' && c.method === 'delete')).toBe(true)
  })

  it('refuses when the legacy feed row cannot be read, writing nothing', async () => {
    const client = makeClient({
      company_members: MEMBER,
      webshop_orders: { data: order({ legacy_transaction_id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee' }), error: null },
      transactions: { data: null, error: { message: 'connection reset' } },
    })
    mockServiceClient.mockReturnValue(client)

    const res = await post({ customer_id: CUSTOMER_ID })
    expect(res.status).toBeGreaterThanOrEqual(500)
    for (const table of ['customers', 'invoices', 'invoice_items', 'webshop_orders']) {
      expect(wroteTo(client, table), table).toBe(false)
    }
  })

  it("refuses when the buyer's email cannot be looked up, creating no second card and no invoice", async () => {
    mockValidate.mockResolvedValue({
      userId: 'user-1',
      companyId: COMPANY_ID,
      scopes: ['invoices:write', 'customers:write'],
      mode: 'live',
    })
    const client = makeClient({
      company_members: MEMBER,
      webshop_orders: { data: order(), error: null },
      customers: { data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } },
    })
    mockServiceClient.mockReturnValue(client)

    const res = await post({ paid_at_issue: true })
    expect(res.status).toBeGreaterThanOrEqual(500)
    for (const table of ['customers', 'invoices', 'invoice_items', 'webshop_orders']) {
      expect(wroteTo(client, table), table).toBe(false)
    }
  })

  it("refuses when the named customer cannot be read, instead of answering that there is none", async () => {
    const client = makeClient({
      company_members: MEMBER,
      webshop_orders: { data: order(), error: null },
      customers: { data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } },
    })
    mockServiceClient.mockReturnValue(client)

    const res = await post({ customer_id: CUSTOMER_ID, paid_at_issue: true })
    expect(res.status).toBeGreaterThanOrEqual(500)
    expect(wroteTo(client, 'invoices')).toBe(false)
  })

  it('403 INSUFFICIENT_SCOPE for a key without customers:write when the buyer would become a new customer, writing nothing', async () => {
    for (const query of ['', '?dry_run=true']) {
      const client = makeClient({
        company_members: MEMBER,
        webshop_orders: { data: order(), error: null },
        // No customer has the order's email: the buyer would become a new one.
        customers: { data: null, error: null },
      })
      mockServiceClient.mockReturnValue(client)

      const res = await post({ paid_at_issue: true }, { query })
      expect(res.status, query).toBe(403)
      const body = await res.json()
      expect(body.error.code).toBe('INSUFFICIENT_SCOPE')
      expect(body.error.details).toMatchObject({ required_scope: 'customers:write' })
      for (const table of ['customers', 'invoices', 'invoice_items', 'webshop_orders']) {
        expect(wroteTo(client, table), `${query} ${table}`).toBe(false)
      }
    }
  })

  it('without customers:write, invoices the customer that already has the order\'s email', async () => {
    const client = makeClient({
      company_members: MEMBER,
      webshop_orders: [{ data: order(), error: null }, { data: [{ id: ORDER_ID }], error: null }],
      customers: { data: CUSTOMER, error: null },
      invoices: { data: { id: INVOICE_ID, company_id: COMPANY_ID, status: 'draft', invoice_number: null, ...BUILD.invoiceFields }, error: null },
      invoice_items: { data: null, error: null },
    })
    mockServiceClient.mockReturnValue(client)

    const res = await post({ paid_at_issue: true })
    expect(res.status).toBe(201)
    expect((await res.json()).data).toMatchObject({ customer_id: CUSTOMER_ID, customer_created: false })
    expect(wroteTo(client, 'customers')).toBe(false)
  })

  describe("the buyer's VAT number, for a customer in the register without one", () => {
    const scoped = (...scopes: string[]) =>
      mockValidate.mockResolvedValue({ userId: 'user-1', companyId: COMPANY_ID, apiKeyId: 'ak_1', apiKeyName: 'CI key', scopes, mode: 'live' })
    const client = () => {
      const made = makeClient({
        company_members: MEMBER,
        webshop_orders: [
          {
            data: order({
              platform: 'woocommerce', customer_company: 'Beispiel GmbH', customer_country: 'DE', customer_country_taxed: true, customer_address_country: 'DE',
              customer_vat_number: 'DE123456789', total_tax: 0, vat_breakdown: [{ rate: 0, net: 1250, tax: 0 }],
              line_items: [{ name: 'Skidglasögon', quantity: 1, total: 1250, total_tax: 0, vat_rate: 0 }],
            }),
            error: null,
          },
          { data: [{ id: ORDER_ID }], error: null },
        ],
        recurring_invoice_schedules: { data: [], error: null },
        sales_orders: { data: [], error: null },
        pending_operations: { data: [], error: null },
        customers: { data: { ...CUSTOMER, name: 'Beispiel GmbH', customer_type: 'eu_business', country: 'DE' }, error: null },
        company_settings: { data: { vat_registered: true }, error: null },
        // The customer has no other draft; the insert answers the new one.
        invoices: (chain) =>
          chain.some((c) => c.method === 'insert')
            ? { data: { id: INVOICE_ID, company_id: COMPANY_ID, status: 'draft', invoice_number: null, ...BUILD.invoiceFields }, error: null }
            : { data: [], error: null },
        invoice_items: { data: null, error: null },
      })
      mockServiceClient.mockReturnValue(made)
      return made
    }
    const stated = () => (buildInvoiceWriteDataMock.mock.calls[0][0] as { input: { delivery_country?: string } }).input.delivery_country

    beforeEach(() => mockValidateVatNumber.mockResolvedValue({ valid: true, country_code: 'DE', vat_number: 'DE123456789' }))

    it('is refused to a key without customers:write, which otherwise makes the draft as before', async () => {
      const db = client()
      const refused = await post({ fill_customer_vat_number: true })
      expect(refused.status).toBe(403)
      expect((await refused.json()).error).toMatchObject({ code: 'INSUFFICIENT_SCOPE', details: { required_scope: 'customers:write' } })
      expect(wroteTo(db, 'invoices')).toBe(false)

      const made = await post()
      expect(made.status).toBe(201)
      expect((await made.json()).data).toMatchObject({ customer_created: false, customer_vat_number_filled: false })
      expect(mockValidateVatNumber).not.toHaveBeenCalled()
      expect(wroteTo(db, 'customers')).toBe(false)
      expect(stated()).toBeUndefined()
    })

    it('dry run: answers the draft it would give, and writes nothing', async () => {
      scoped('invoices:write', 'customers:write')
      const db = client()
      const res = await post({ fill_customer_vat_number: true }, { query: '?dry_run=true' })
      expect(res.status).toBe(200)
      expect((await res.json()).data.preview).toMatchObject({
        customer_id: CUSTOMER_ID, customer_created: false, customer_vat_number_filled: true, delivery_country: 'DE',
      })
      expect(buildInvoiceWriteDataMock.mock.calls[0][0]).toMatchObject({ customer: { vat_number: 'DE123456789', vat_number_validated: true } })
      for (const table of ['customers', 'invoices', 'invoice_items', 'webshop_orders']) expect(wroteTo(db, table), table).toBe(false)
    })
  })

  it('dry run: answers the draft and the customer it would create, and writes nothing', async () => {
    // Creating the buyer's card needs customers:write besides invoices:write.
    mockValidate.mockResolvedValue({
      userId: 'user-1',
      companyId: COMPANY_ID,
      apiKeyId: 'ak_1',
      apiKeyName: 'CI key',
      scopes: ['invoices:write', 'customers:write'],
      mode: 'live',
    })
    const client = makeClient({
      company_members: MEMBER,
      webshop_orders: { data: order(), error: null },
      // No customer has the order's email: the buyer would become a new one.
      customers: { data: null, error: null },
      company_settings: { data: { invoice_default_days: 30 }, error: null },
    })
    mockServiceClient.mockReturnValue(client)

    const res = await post({ paid_at_issue: true }, { query: '?dry_run=true' })
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.dry_run).toBe(true)
    expect(body.data.preview).toMatchObject({
      webshop_order_id: ORDER_ID,
      order_number: '#1042',
      customer_id: null,
      customer_name: 'Köparbolaget AB',
      customer_created: true,
      status: 'draft',
      invoice_date: '2026-10-14',
      total: 1250,
    })
    for (const table of ['customers', 'invoices', 'invoice_items', 'webshop_orders']) {
      expect(wroteTo(client, table), table).toBe(false)
    }
  })
})
