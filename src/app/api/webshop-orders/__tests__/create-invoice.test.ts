import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { NextResponse } from 'next/server'
import {
  createMockRequest,
  parseJsonResponse,
  createMockRouteParams,
  createQueuedMockSupabase,
} from '@/tests/helpers'
import { eventBus } from '@/lib/events'

// The same order from Kustom and from the shop's feed (#3810): the rule and
// its reads are tested in lib/webshop-orders/__tests__/same-order.test.ts;
// here the door asks it, and it answers that the row may book unless a test
// says otherwise.
const mockSameOrderRefusal = vi.fn(async (..._args: unknown[]): Promise<string | null> => null)
vi.mock('@/lib/webshop-orders/same-order', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/webshop-orders/same-order')>()),
  sameOrderRefusalOf: (...args: unknown[]) => mockSameOrderRefusal(...args),
}))

const { supabase: mockSupabase, enqueue, reset, findCall, findCalls } = createQueuedMockSupabase()

const requireAuthMock = vi.fn()
vi.mock('@/lib/auth/require-auth', () => ({
  requireAuth: (...args: unknown[]) => requireAuthMock(...args),
}))

vi.mock('@/lib/init', () => ({
  ensureInitialized: vi.fn(),
}))

vi.mock('@/lib/company/context', () => ({
  requireCompanyId: vi.fn().mockResolvedValue('company-1'),
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
}))

const requireWriteMock = vi.fn()
vi.mock('@/lib/auth/require-write', () => ({
  requireWritePermission: (...args: unknown[]) => requireWriteMock(...args),
}))

const mockBuildInvoiceWriteData = vi.fn()
vi.mock('@/lib/invoices/build-invoice-write', () => ({
  buildInvoiceWriteData: (...args: unknown[]) => mockBuildInvoiceWriteData(...args),
}))

const mockValidateVatNumber = vi.fn()
vi.mock('@/lib/vat/vies-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/vat/vies-client')>()),
  validateVatNumber: (...args: unknown[]) => mockValidateVatNumber(...args),
}))

import { routedCountryOf } from '@/lib/webshop-orders/country-routing'
import { POST } from '../[id]/create-invoice/route'

function makeOrderRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'order-1',
    company_id: 'company-1',
    row_type: 'order',
    external_id: 'woo_butik.example.se_order_1001',
    order_number: '1001',
    status: 'processing',
    is_paid: false,
    order_date: '2026-08-01',
    paid_date: null,
    currency: 'SEK',
    total: 500,
    total_tax: 100,
    total_sek: 500,
    vat_breakdown: [{ rate: 25, net: 400, tax: 100 }],
    line_items: [
      { name: 'Produkt A', quantity: 2, total: 400, total_tax: 100, vat_rate: 25 },
    ],
    customer_name: 'Test Person',
    customer_company: 'Testbolaget AB',
    customer_email: 'kund@example.se',
    customer_orgnr: '556677-8899',
    payment_method: 'bacs',
    payment_method_title: 'Faktura',
    journal_entry_id: null,
    invoice_id: null,
    legacy_transaction_id: null,
    manually_booked_at: null,
    store_label: 'Butiken',
    store_scope: 'butik.example.se',
    ...overrides,
  }
}

/** The order, and its store's country rules (none), read only for an order taxed outside Sweden. */
function enqueueOrder(row: Record<string, unknown>) {
  enqueue({ data: row })
  if (routedCountryOf(row)) enqueue({ data: null })
}

const okBuild = {
  ok: true,
  invoiceFields: {
    customer_id: 'cust-1',
    invoice_date: '2026-08-10',
    due_date: '2026-09-09',
    currency: 'SEK',
    subtotal: 400,
    vat_amount: 100,
    total: 500,
  },
  items: [
    {
      sort_order: 0,
      description: 'Produkt A',
      quantity: 2,
      unit: 'st',
      unit_price: 200,
      line_total: 400,
      vat_rate: 25,
      vat_amount: 100,
    },
  ],
}

function postCreate(body: unknown = {}, id = 'order-1') {
  const request = createMockRequest(`/api/webshop-orders/${id}/create-invoice`, {
    method: 'POST',
    body,
  })
  return POST(request, createMockRouteParams({ id }))
}

describe('POST /api/webshop-orders/[id]/create-invoice', () => {
  const mockUser = { id: 'user-1', email: 'test@test.se' }

  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    eventBus.clear()
    requireAuthMock.mockResolvedValue({ user: mockUser, supabase: mockSupabase })
    requireWriteMock.mockResolvedValue({ ok: true })
    mockBuildInvoiceWriteData.mockResolvedValue(okBuild)
  })

  it('returns 401 when not authenticated', async () => {
    requireAuthMock.mockResolvedValue({
      user: null,
      supabase: mockSupabase,
      error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    })
    const { status } = await parseJsonResponse(await postCreate())
    expect(status).toBe(401)
  })

  it('returns 404 when the order is missing', async () => {
    enqueue({ data: null, error: null })
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(
      await postCreate(),
    )
    expect(status).toBe(404)
    expect(body.error.code).toBe('WEBSHOP_ORDER_NOT_FOUND')
  })

  it('returns 409 when already invoiced', async () => {
    enqueue({ data: makeOrderRow({ invoice_id: 'inv-1' }) })
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(
      await postCreate(),
    )
    expect(status).toBe(409)
    expect(body.error.code).toBe('WEBSHOP_ORDER_ALREADY_INVOICED')
  })

  it('returns 409 when already booked', async () => {
    enqueue({ data: makeOrderRow({ journal_entry_id: 'je-1' }) })
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(
      await postCreate(),
    )
    expect(status).toBe(409)
    expect(body.error.code).toBe('WEBSHOP_ORDER_ALREADY_BOOKED')
  })

  it('returns 409 when marked as booked outside the integration', async () => {
    enqueue({ data: makeOrderRow({ manually_booked_at: '2026-08-01T00:00:00Z' }) })
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(
      await postCreate(),
    )
    expect(status).toBe(409)
    expect(body.error.code).toBe('WEBSHOP_ORDER_MANUALLY_BOOKED')
  })

  it('returns 409 when a person hid the order (Dölj)', async () => {
    enqueue({ data: makeOrderRow({ hidden_at: '2026-11-29T10:00:00Z' }) })
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(
      await postCreate(),
    )
    expect(status).toBe(409)
    expect(body.error.code).toBe('WEBSHOP_ORDER_HIDDEN')
    expect(findCall('invoices', 'insert')).toBeUndefined()
  })

  it('returns 422 when the order carries no customer data and none is chosen', async () => {
    enqueue({
      data: makeOrderRow({
        customer_name: null,
        customer_company: null,
        customer_email: null,
      }),
    })
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(
      await postCreate(),
    )
    expect(status).toBe(422)
    expect(body.error.code).toBe('WEBSHOP_ORDER_CREATE_INVOICE_MISSING_CUSTOMER')
  })

  it('creates an unnumbered draft from a matched customer and links back', async () => {
    enqueue({ data: makeOrderRow() }) // order fetch
    enqueue({ data: { id: 'cust-1', name: 'Testbolaget AB', email: 'kund@example.se', customer_type: 'swedish_business', default_payment_terms: 30 } }) // email match
    enqueue({ data: { id: 'inv-1', status: 'draft', invoice_number: null } }) // invoices insert
    enqueue({ data: null }) // invoice_items insert
    enqueue({ data: [{ id: 'order-1' }] }) // order link-back matched

    const { status, body } = await parseJsonResponse<{ invoice_id: string }>(
      await postCreate(),
    )
    expect(status).toBe(200)
    expect(body.invoice_id).toBe('inv-1')

    const invoiceInsert = findCall('invoices', 'insert')
    expect(invoiceInsert).toBeDefined()
    expect((invoiceInsert![0] as Record<string, unknown>).invoice_number).toBeNull()
    expect(mockBuildInvoiceWriteData).toHaveBeenCalledWith(
      expect.objectContaining({ documentType: 'invoice' }),
    )
    const linkUpdate = findCall('webshop_orders', 'update')
    expect(linkUpdate).toBeDefined()
    expect((linkUpdate![0] as Record<string, unknown>).invoice_id).toBe('inv-1')
  })

  it("puts the matched customer's Fakturareferens in Er referens over the buyer's name (crm#1200)", async () => {
    enqueue({ data: makeOrderRow() }) // order fetch
    enqueue({
      data: { id: 'cust-1', name: 'Testbolaget AB', email: 'kund@example.se', customer_type: 'swedish_business', invoice_reference: 'KST 4410', default_payment_terms: 30 },
    }) // email match
    enqueue({ data: { id: 'inv-1', status: 'draft', invoice_number: null } }) // invoices insert
    enqueue({ data: null }) // invoice_items insert
    enqueue({ data: [{ id: 'order-1' }] }) // order link-back matched

    expect((await postCreate()).status).toBe(200)
    const input = (mockBuildInvoiceWriteData.mock.calls[0][0] as { input: { your_reference?: string } }).input
    expect(input.your_reference).toBe('KST 4410')
  })

  it("puts the matched customer's Märkning on the invoice (crm#1477)", async () => {
    enqueue({ data: makeOrderRow() }) // order fetch
    enqueue({
      data: { id: 'cust-1', name: 'Testbolaget AB', email: 'kund@example.se', customer_type: 'swedish_business', invoice_marking: '4500012345', default_payment_terms: 30 },
    }) // email match
    enqueue({ data: { id: 'inv-1', status: 'draft', invoice_number: null } }) // invoices insert
    enqueue({ data: null }) // invoice_items insert
    enqueue({ data: [{ id: 'order-1' }] }) // order link-back matched

    expect((await postCreate()).status).toBe(200)
    const input = (mockBuildInvoiceWriteData.mock.calls[0][0] as { input: { invoice_marking?: string } }).input
    expect(input.invoice_marking).toBe('4500012345')
  })

  it("keeps the buyer's name in Er referens for a customer without a Fakturareferens", async () => {
    enqueue({ data: makeOrderRow() })
    enqueue({ data: { id: 'cust-1', name: 'Testbolaget AB', email: 'kund@example.se', customer_type: 'swedish_business', invoice_reference: null, default_payment_terms: 30 } })
    enqueue({ data: { id: 'inv-1', status: 'draft', invoice_number: null } })
    enqueue({ data: null })
    enqueue({ data: [{ id: 'order-1' }] })

    expect((await postCreate()).status).toBe(200)
    const input = (mockBuildInvoiceWriteData.mock.calls[0][0] as { input: { your_reference?: string } }).input
    expect(input.your_reference).toBe(makeOrderRow().customer_name)
  })

  it('creates a customer from the order billing data when none matches', async () => {
    enqueue({ data: makeOrderRow() }) // order fetch
    enqueue({ data: null }) // email match: none
    enqueue({ data: null }) // the company default for the new card
    enqueue({ data: { id: 'cust-new', name: 'Testbolaget AB', customer_type: 'swedish_business', default_payment_terms: 30 } }) // customer insert
    enqueue({ data: { id: 'inv-1', status: 'draft', invoice_number: null } })
    enqueue({ data: null }) // items
    enqueue({ data: [{ id: 'order-1' }] }) // link-back matched

    const { status } = await parseJsonResponse(await postCreate())
    expect(status).toBe(200)
    const customerInsert = findCall('customers', 'insert')
    expect(customerInsert).toBeDefined()
    expect(customerInsert![0]).toMatchObject({
      name: 'Testbolaget AB',
      // Must be a value customers_customer_type_check accepts; 'business' is
      // not one and made every business-order conversion 500 in production.
      // No customer_country on the order defaults to domestic.
      customer_type: 'swedish_business',
      contact_person: 'Test Person',
    })
    // Scraped orgnr must NOT auto-land on the customer's legal field
    // (Swedish compliance review): the dialog shows it for manual review.
    expect(customerInsert![0]).not.toHaveProperty('org_number')
  })

  // Reverse charge (EU) and export (non-EU) treatment key off customer_type,
  // so the billing country must classify the created customer up front
  // instead of stamping every business order as domestic.
  it.each([
    ['SE', 'swedish_business'],
    ['DE', 'eu_business'],
    ['no', 'non_eu_business'],
  ])('classifies a business order with country %s as %s', async (country, expected) => {
    enqueue({ data: makeOrderRow({ customer_country: country }) }) // order fetch
    enqueue({ data: null }) // email match: none
    enqueue({ data: null }) // the company default for the new card
    enqueue({ data: { id: 'cust-new', name: 'Testbolaget AB', customer_type: expected, default_payment_terms: 30 } })
    enqueue({ data: { id: 'inv-1', status: 'draft', invoice_number: null } })
    enqueue({ data: null }) // items
    enqueue({ data: [{ id: 'order-1' }] }) // link-back matched

    const { status } = await parseJsonResponse(await postCreate())
    expect(status).toBe(200)
    const customerInsert = findCall('customers', 'insert')
    expect(customerInsert![0]).toMatchObject({ customer_type: expected })
  })

  it('rolls back the draft when the order link-back fails', async () => {
    enqueue({ data: makeOrderRow() })
    enqueue({ data: { id: 'cust-1', name: 'Testbolaget AB', email: 'kund@example.se', default_payment_terms: 30 } })
    enqueue({ data: { id: 'inv-1', status: 'draft', invoice_number: null } })
    enqueue({ data: null }) // items insert ok
    enqueue({ data: null, error: { message: 'link failed' } }) // link-back DB error
    enqueue({ data: null }) // items delete
    enqueue({ data: null }) // invoice delete

    const { status } = await parseJsonResponse(await postCreate())
    expect(status).toBeGreaterThanOrEqual(500)
    const deletes = findCall('invoices', 'delete')
    expect(deletes).toBeDefined()
  })

  it('refuses refund rows', async () => {
    enqueue({ data: makeOrderRow({ row_type: 'refund' }) })
    const { status } = await parseJsonResponse(await postCreate())
    expect(status).toBe(409)
  })

  it('returns 409 while the legacy feed transaction is open (double-booking lock)', async () => {
    enqueue({ data: makeOrderRow({ legacy_transaction_id: 'txn-1' }) })
    enqueue({ data: { id: 'txn-1', journal_entry_id: null, is_ignored: false } })
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(
      await postCreate(),
    )
    expect(status).toBe(409)
    expect(body.error.code).toBe('WEBSHOP_ORDER_LEGACY_TRANSACTION_OPEN')
    expect(mockBuildInvoiceWriteData).not.toHaveBeenCalled()
  })

  it("returns 409 for an order the Kustom report already booked (#3810): no invoice for the same sale", async () => {
    enqueue({ data: makeOrderRow() })
    mockSameOrderRefusal.mockResolvedValueOnce('WEBSHOP_ORDER_BOOKED_FROM_OTHER_SOURCE')
    const { status, body } = await parseJsonResponse<{ error: { code: string; details?: Record<string, unknown> } }>(
      await postCreate(),
    )
    expect(status).toBe(409)
    expect(body.error.code).toBe('WEBSHOP_ORDER_BOOKED_FROM_OTHER_SOURCE')
    expect(body.error.details).toMatchObject({ order_number: makeOrderRow().order_number })
    expect(mockSameOrderRefusal).toHaveBeenCalledWith(expect.anything(), 'company-1', expect.objectContaining({ id: 'order-1' }))
    expect(mockBuildInvoiceWriteData).not.toHaveBeenCalled()
  })

  it('deletes its draft when the Kustom row was posted while the invoice was made', async () => {
    enqueue({ data: makeOrderRow() })
    enqueue({ data: { id: 'cust-1', name: 'Testbolaget AB', email: 'kund@example.se', default_payment_terms: 30 } }) // email match
    enqueue({ data: { id: 'inv-1', status: 'draft', invoice_number: null } })
    enqueue({ data: null }) // items
    enqueue({ data: [{ id: 'order-1' }] }) // link-back matched
    mockSameOrderRefusal.mockResolvedValueOnce(null) // the check before the draft
    mockSameOrderRefusal.mockResolvedValueOnce('WEBSHOP_ORDER_BOOKED_FROM_BOTH_SOURCES') // read again, linked
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(await postCreate())
    expect(status).toBe(409)
    expect(body.error.code).toBe('WEBSHOP_ORDER_BOOKED_FROM_OTHER_SOURCE')
    expect(mockSameOrderRefusal).toHaveBeenCalledTimes(2)
    expect(findCall('invoices', 'delete')).toBeDefined()
  })

  it('refuses rather than invoices when the same-order read fails', async () => {
    enqueue({ data: makeOrderRow() })
    mockSameOrderRefusal.mockRejectedValueOnce(new Error('read failed'))
    const { status } = await parseJsonResponse(await postCreate())
    expect(status).toBeGreaterThanOrEqual(500)
    expect(mockBuildInvoiceWriteData).not.toHaveBeenCalled()
  })

  it('creates the draft when the legacy feed transaction was ignored', async () => {
    enqueue({ data: makeOrderRow({ legacy_transaction_id: 'txn-1' }) })
    enqueue({ data: { id: 'txn-1', journal_entry_id: null, is_ignored: true } })
    enqueue({ data: { id: 'cust-1', name: 'Testbolaget AB', email: 'kund@example.se', default_payment_terms: 30 } }) // email match
    enqueue({ data: { id: 'inv-1', status: 'draft', invoice_number: null } })
    enqueue({ data: null }) // items
    enqueue({ data: [{ id: 'order-1' }] }) // link-back matched
    const { status } = await parseJsonResponse(await postCreate())
    expect(status).toBe(200)
  })

  it('returns 409 and rolls back when the link-back matches zero rows (raced)', async () => {
    enqueue({ data: makeOrderRow() })
    enqueue({ data: { id: 'cust-1', name: 'Testbolaget AB', email: 'kund@example.se', default_payment_terms: 30 } })
    enqueue({ data: { id: 'inv-1', status: 'draft', invoice_number: null } })
    enqueue({ data: null }) // items insert ok
    enqueue({ data: [] }) // link-back matched ZERO rows
    enqueue({ data: null }) // items delete
    enqueue({ data: null }) // invoice delete
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(
      await postCreate(),
    )
    expect(status).toBe(409)
    expect(body.error.code).toBe('WEBSHOP_ORDER_ALREADY_INVOICED')
    expect(findCall('invoices', 'delete')).toBeDefined()
  })

  it('returns 403 when the caller is a viewer (requireWrite)', async () => {
    requireWriteMock.mockResolvedValue({
      ok: false,
      response: NextResponse.json({ error: 'Forbidden' }, { status: 403 }),
    })
    const { status } = await parseJsonResponse(await postCreate())
    expect(status).toBe(403)
    expect(mockBuildInvoiceWriteData).not.toHaveBeenCalled()
  })

  it('collapses non-divisible lines to quantity 1 and applies the single-bucket rate', async () => {
    enqueue({
      data: makeOrderRow({
        line_items: [
          { name: 'Produkt B', quantity: 3, total: 100, total_tax: 25, vat_rate: null },
        ],
        vat_breakdown: [{ rate: 25, net: 400, tax: 100 }],
      }),
    })
    enqueue({ data: { id: 'cust-1', name: 'Testbolaget AB', email: 'kund@example.se', default_payment_terms: 30 } })
    enqueue({ data: { id: 'inv-1', status: 'draft', invoice_number: null } })
    enqueue({ data: null })
    enqueue({ data: [{ id: 'order-1' }] })
    const { status } = await parseJsonResponse(await postCreate())
    expect(status).toBe(200)
    const input = mockBuildInvoiceWriteData.mock.calls[0][0] as {
      input: { items: Array<Record<string, unknown>> }
    }
    // 100/3 does not divide evenly in öre: exact total at quantity 1 instead
    // of 3 x 33.33 = 99.99 silently shrinking the invoice.
    expect(input.input.items[0]).toMatchObject({
      quantity: 1,
      unit_price: 100,
      description: 'Produkt B (3 st)',
      vat_rate: 25,
    })
  })
})

/*
 * accounted#18: the invoice date is the Swedish calendar day and the due
 * date counts the terms from it. 23:30 UTC is already the next day in
 * Stockholm, in summer (UTC+2) and in winter (UTC+1).
 */
describe('POST /api/webshop-orders/[id]/create-invoice: dates on the Swedish day', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    eventBus.clear()
    requireAuthMock.mockResolvedValue({ user: { id: 'user-1', email: 'test@test.se' }, supabase: mockSupabase })
    requireWriteMock.mockResolvedValue({ ok: true })
    mockBuildInvoiceWriteData.mockResolvedValue(okBuild)
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it.each([
    ['summer', '2026-07-01T23:30:00Z', '2026-07-02', '2026-07-12'],
    ['winter', '2026-01-15T23:30:00Z', '2026-01-16', '2026-01-26'],
  ])('%s: at %s the invoice is dated %s and due %s', async (_season, instant, invoiceDate, dueDate) => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(instant))
    enqueue({ data: makeOrderRow() }) // order fetch
    enqueue({ data: { id: 'cust-1', name: 'Testbolaget AB', email: 'kund@example.se', customer_type: 'swedish_business', default_payment_terms: 10 } }) // email match
    enqueue({ data: { id: 'inv-1', status: 'draft', invoice_number: null } }) // invoices insert
    enqueue({ data: null }) // invoice_items insert
    enqueue({ data: [{ id: 'order-1' }] }) // order link-back matched

    const { status } = await parseJsonResponse(await postCreate())
    expect(status).toBe(200)
    expect(mockBuildInvoiceWriteData).toHaveBeenCalledWith(
      expect.objectContaining({ input: expect.objectContaining({ invoice_date: invoiceDate, due_date: dueDate }) }),
    )
  })
})

/**
 * The terms an invoice from a webshop order is due by: the customer's, then
 * the company default, then 30, also on the customer the route creates.
 */
describe('POST /api/webshop-orders/[id]/create-invoice: the terms', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    requireAuthMock.mockResolvedValue({ user: { id: 'user-1', email: 'test@test.se' }, supabase: mockSupabase })
    requireWriteMock.mockResolvedValue({ ok: true })
    mockBuildInvoiceWriteData.mockResolvedValue(okBuild)
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-08-01T10:00:00Z'))
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('a found customer without terms takes the company default', async () => {
    enqueue({ data: makeOrderRow() }) // order fetch
    enqueue({ data: { id: 'cust-1', name: 'Testbolaget AB', email: 'kund@example.se', customer_type: 'swedish_business', default_payment_terms: null } }) // email match
    enqueue({ data: { invoice_default_days: 10 } }) // the company default
    enqueue({ data: { id: 'inv-1', status: 'draft', invoice_number: null } }) // invoices insert
    enqueue({ data: null }) // invoice_items insert
    enqueue({ data: [{ id: 'order-1' }] }) // order link-back matched

    expect((await parseJsonResponse(await postCreate())).status).toBe(200)
    expect(mockBuildInvoiceWriteData).toHaveBeenCalledWith(
      expect.objectContaining({ input: expect.objectContaining({ due_date: '2026-08-11' }) }),
    )
  })

  it('a customer the route creates carries the company default on its card', async () => {
    enqueue({ data: makeOrderRow() }) // order fetch
    enqueue({ data: null }) // no email match
    enqueue({ data: { invoice_default_days: 10 } }) // the company default for the new card
    enqueue({ data: { id: 'cust-1', name: 'Testbolaget AB', customer_type: 'swedish_business', default_payment_terms: 10 } }) // customers insert
    enqueue({ data: { id: 'inv-1', status: 'draft', invoice_number: null } }) // invoices insert
    enqueue({ data: null }) // invoice_items insert
    enqueue({ data: [{ id: 'order-1' }] }) // order link-back matched

    expect((await parseJsonResponse(await postCreate())).status).toBe(200)
    expect(findCall('customers', 'insert')?.[0]).toMatchObject({ default_payment_terms: 10 })
    expect(mockBuildInvoiceWriteData).toHaveBeenCalledWith(
      expect.objectContaining({ input: expect.objectContaining({ due_date: '2026-08-11' }) }),
    )
  })
})

/**
 * A Shopify order row carries no names (crm#1032): the dialog fetches the
 * billing contact from the store on demand and sends the customer the user
 * confirmed. It only shapes a customer the route creates.
 */
describe('POST /api/webshop-orders/[id]/create-invoice: customer confirmed in the dialog', () => {
  const shopifyRow = () =>
    makeOrderRow({
      platform: 'shopify',
      external_id: 'shopify_minbutik.myshopify.com_order_1001',
      customer_name: null,
      customer_company: null,
      customer_email: null,
      customer_orgnr: null,
      customer_country: 'DK',
    })

  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    eventBus.clear()
    requireAuthMock.mockResolvedValue({ user: { id: 'user-1', email: 'test@test.se' }, supabase: mockSupabase })
    requireWriteMock.mockResolvedValue({ ok: true })
    mockBuildInvoiceWriteData.mockResolvedValue(okBuild)
  })

  it.each([
    ['neither a name nor a company', { email: 'kund@example.se' }],
    ['only blank names', { name: '  ', company: '' }],
    ['an invalid email', { name: 'Anna Andersson', email: 'inte-en-adress' }],
    ['an unknown field', { name: 'Anna Andersson', org_number: '556677-8899' }],
  ])('returns 400 for a customer with %s', async (_label, customer) => {
    const { status } = await parseJsonResponse(await postCreate({ customer }))
    expect(status).toBe(400)
    expect(findCall('webshop_orders', 'select')).toBeUndefined()
  })

  it('creates the confirmed company customer with the person as contact', async () => {
    enqueueOrder(shopifyRow()) // order fetch
    enqueue({ data: null }) // email match: none
    enqueue({ data: null }) // the company default for the new card
    enqueue({ data: { id: 'cust-new', name: 'Kund AB', customer_type: 'eu_business', default_payment_terms: 30 } }) // customer insert
    enqueue({ data: { id: 'inv-1', status: 'draft', invoice_number: null } })
    enqueue({ data: null }) // items
    enqueue({ data: [{ id: 'order-1' }] }) // link-back matched

    const { status } = await parseJsonResponse(
      await postCreate({
        customer: { name: 'Anna Andersson', company: 'Kund AB', email: 'kund@example.se' },
      }),
    )

    expect(status).toBe(200)
    expect(findCall('customers', 'ilike')).toEqual(['email', 'kund@example.se'])
    expect(findCall('customers', 'insert')![0]).toMatchObject({
      name: 'Kund AB',
      contact_person: 'Anna Andersson',
      email: 'kund@example.se',
      // Classified by the order's country, as for the row's own snapshot.
      customer_type: 'eu_business',
      country: 'DK',
    })
    const input = (mockBuildInvoiceWriteData.mock.calls[0][0] as { input: { your_reference?: string } }).input
    expect(input.your_reference).toBe('Anna Andersson')
    // The order row itself never receives the contact.
    const linkUpdate = findCall('webshop_orders', 'update')![0] as Record<string, unknown>
    expect(Object.keys(linkUpdate)).toEqual(['invoice_id'])
  })

  it('creates a private customer from a name alone, without an email lookup', async () => {
    enqueueOrder(shopifyRow()) // order fetch
    enqueue({ data: null }) // the company default for the new card
    enqueue({ data: { id: 'cust-new', name: 'Anna Andersson', customer_type: 'individual', default_payment_terms: 30 } }) // customer insert
    enqueue({ data: { id: 'inv-1', status: 'draft', invoice_number: null } })
    enqueue({ data: null }) // items
    enqueue({ data: [{ id: 'order-1' }] }) // link-back matched

    const { status } = await parseJsonResponse(
      await postCreate({ customer: { name: 'Anna Andersson', company: '', email: '' } }),
    )

    expect(status).toBe(200)
    expect(findCall('customers', 'ilike')).toBeUndefined()
    expect(findCall('customers', 'insert')![0]).toMatchObject({
      name: 'Anna Andersson',
      contact_person: null,
      email: null,
      customer_type: 'individual',
    })
  })

  it('reuses an existing customer with the confirmed email instead of creating one', async () => {
    enqueueOrder(shopifyRow()) // order fetch
    enqueue({ data: { id: 'cust-1', name: 'Kund AB', email: 'kund@example.se', customer_type: 'eu_business', default_payment_terms: 30 } }) // email match
    enqueue({ data: { id: 'inv-1', status: 'draft', invoice_number: null } })
    enqueue({ data: null }) // items
    enqueue({ data: [{ id: 'order-1' }] }) // link-back matched

    const { status } = await parseJsonResponse(
      await postCreate({ customer: { name: 'Anna Andersson', email: 'kund@example.se' } }),
    )

    expect(status).toBe(200)
    expect(findCall('customers', 'insert')).toBeUndefined()
    expect(mockBuildInvoiceWriteData).toHaveBeenCalledWith(
      expect.objectContaining({ customer: expect.objectContaining({ id: 'cust-1' }) }),
    )
  })

  it('ignores the confirmed customer when a customer_id is chosen', async () => {
    const chosenId = '7c9e6679-7425-40de-944b-e07fc1f90ae7'
    enqueueOrder(shopifyRow()) // order fetch
    enqueue({ data: { id: chosenId, name: 'Befintlig kund', customer_type: 'individual', default_payment_terms: 30 } }) // customer by id
    enqueue({ data: { id: 'inv-1', status: 'draft', invoice_number: null } })
    enqueue({ data: null }) // items
    enqueue({ data: [{ id: 'order-1' }] }) // link-back matched

    const { status } = await parseJsonResponse(
      await postCreate({
        customer_id: chosenId,
        customer: { name: 'Anna Andersson', email: 'kund@example.se' },
      }),
    )

    expect(status).toBe(200)
    expect(findCall('customers', 'eq')).toEqual(['id', chosenId])
    expect(findCall('customers', 'ilike')).toBeUndefined()
    expect(findCall('customers', 'insert')).toBeUndefined()
    const input = (mockBuildInvoiceWriteData.mock.calls[0][0] as { input: { your_reference?: string } }).input
    expect(input.your_reference).toBeUndefined()
  })
})

/**
 * The customer is matched by email with a case-insensitive EXACT match. ILIKE
 * reads `_` and `%` as wildcards, so an unescaped a_b@x.se matched axb@x.se
 * and put one buyer's order on another person's customer.
 */
describe('POST /api/webshop-orders/[id]/create-invoice: the email match is exact', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    eventBus.clear()
    requireAuthMock.mockResolvedValue({ user: { id: 'user-1', email: 'test@test.se' }, supabase: mockSupabase })
    requireWriteMock.mockResolvedValue({ ok: true })
    mockBuildInvoiceWriteData.mockResolvedValue(okBuild)
  })

  function enqueueCreatedCustomerAndInvoice(email: string) {
    enqueue({ data: null }) // the company default for the new card
    enqueue({ data: { id: 'cust-new', name: 'Testbolaget AB', customer_type: 'swedish_business', email, default_payment_terms: 30 } }) // customer insert
    enqueue({ data: { id: 'inv-1', status: 'draft', invoice_number: null } })
    enqueue({ data: null }) // items
    enqueue({ data: [{ id: 'order-1' }] }) // link-back matched
  }

  it('escapes the underscore in an email confirmed in the dialog', async () => {
    enqueue({
      data: makeOrderRow({
        platform: 'shopify',
        customer_name: null,
        customer_company: null,
        customer_email: null,
        customer_orgnr: null,
      }),
    }) // order fetch
    enqueue({ data: null }) // email match: none
    enqueueCreatedCustomerAndInvoice('anna_b@example.se')

    const { status } = await parseJsonResponse(
      await postCreate({ customer: { name: 'Anna Andersson', email: 'anna_b@example.se' } }),
    )

    expect(status).toBe(200)
    expect(findCall('customers', 'ilike')).toEqual(['email', 'anna\\_b@example.se'])
    expect(findCall('customers', 'insert')![0]).toMatchObject({ email: 'anna_b@example.se' })
  })

  it("escapes `%`, `_` and `\\` in the order row's billing email", async () => {
    enqueue({ data: makeOrderRow({ customer_email: 'kund_50%\\x@example.se' }) }) // order fetch
    enqueue({ data: null }) // email match: none
    enqueueCreatedCustomerAndInvoice('kund_50%\\x@example.se')

    const { status } = await parseJsonResponse(await postCreate())

    expect(status).toBe(200)
    expect(findCall('customers', 'ilike')).toEqual(['email', 'kund\\_50\\%\\\\x@example.se'])
  })

  it('never invoices a customer whose email only matched a wildcard', async () => {
    // PostgREST reads `*` as `%` and it cannot be escaped, so the query can
    // still return another customer; the route checks the email itself.
    enqueue({ data: makeOrderRow({ customer_email: 'a*b@example.se' }) }) // order fetch
    enqueue({ data: { id: 'cust-other', name: 'Annan kund', email: 'axyzb@example.se', default_payment_terms: 30 } }) // wildcard hit
    enqueueCreatedCustomerAndInvoice('a*b@example.se')

    const { status } = await parseJsonResponse(await postCreate())

    expect(status).toBe(200)
    expect(findCall('customers', 'insert')![0]).toMatchObject({ email: 'a*b@example.se' })
    expect(mockBuildInvoiceWriteData).toHaveBeenCalledWith(
      expect.objectContaining({ customer: expect.objectContaining({ id: 'cust-new' }) }),
    )
  })

  it('still reuses an existing customer whose email differs only in case', async () => {
    enqueue({ data: makeOrderRow({ customer_email: 'kund@example.se' }) }) // order fetch
    enqueue({ data: { id: 'cust-1', name: 'Testbolaget AB', email: 'Kund@Example.SE', default_payment_terms: 30 } }) // email match
    enqueue({ data: { id: 'inv-1', status: 'draft', invoice_number: null } })
    enqueue({ data: null }) // items
    enqueue({ data: [{ id: 'order-1' }] }) // link-back matched

    const { status } = await parseJsonResponse(await postCreate())

    expect(status).toBe(200)
    expect(findCall('customers', 'insert')).toBeUndefined()
    expect(mockBuildInvoiceWriteData).toHaveBeenCalledWith(
      expect.objectContaining({ customer: expect.objectContaining({ id: 'cust-1' }) }),
    )
  })
})

/**
 * The billing address the store sent with a WooCommerce order goes onto the
 * customer the route creates, so the draft invoice is addressed without the
 * user typing it in. A customer matched by email or chosen in the dialog
 * keeps its own card: the route never writes to it.
 */
describe('POST /api/webshop-orders/[id]/create-invoice: the billing address', () => {
  const CHOSEN_ID = '7c9e6679-7425-40de-944b-e07fc1f90ae7'
  const addressedRow = () =>
    makeOrderRow({
      platform: 'woocommerce',
      customer_address_line1: 'Storgatan 1',
      customer_address_line2: 'Lgh 1102',
      customer_postal_code: '111 22',
      customer_city: 'Stockholm',
    })
  const cardWithAddress = {
    name: 'Testbolaget AB',
    email: 'kund@example.se',
    customer_type: 'swedish_business',
    address_line1: 'Gamla vägen 5',
    address_line2: null,
    postal_code: '222 33',
    city: 'Lund',
    default_payment_terms: 30,
  }

  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    eventBus.clear()
    requireAuthMock.mockResolvedValue({ user: { id: 'user-1', email: 'test@test.se' }, supabase: mockSupabase })
    requireWriteMock.mockResolvedValue({ ok: true })
    mockBuildInvoiceWriteData.mockResolvedValue(okBuild)
  })

  function enqueueInvoiceWrites() {
    enqueue({ data: { id: 'inv-1', status: 'draft', invoice_number: null } }) // invoices insert
    enqueue({ data: null }) // invoice_items insert
    enqueue({ data: [{ id: 'order-1' }] }) // order link-back matched
  }

  it('puts it on a customer the route creates', async () => {
    enqueueOrder(addressedRow()) // order fetch
    enqueue({ data: null }) // email match: none
    enqueue({ data: null }) // the company default for the new card
    enqueue({ data: { id: 'cust-new', name: 'Testbolaget AB', customer_type: 'swedish_business', default_payment_terms: 30 } }) // customers insert
    enqueueInvoiceWrites()

    expect((await parseJsonResponse(await postCreate())).status).toBe(200)
    expect(findCall('customers', 'insert')![0]).toMatchObject({
      name: 'Testbolaget AB',
      address_line1: 'Storgatan 1',
      address_line2: 'Lgh 1102',
      postal_code: '111 22',
      city: 'Stockholm',
    })
  })

  it('gives a customer it creates the billing country, not where the goods went', async () => {
    // Billed in Sweden, shipped to Germany: the order's country is the
    // destination, the customer's the billing country beside the address.
    enqueueOrder({ ...addressedRow(), customer_country: 'DE', customer_country_taxed: true, customer_address_country: 'SE' })
    enqueue({ data: null }) // email match: none
    enqueue({ data: null }) // the company default for the new card
    enqueue({ data: { id: 'cust-new', name: 'Testbolaget AB', customer_type: 'swedish_business', default_payment_terms: 30 } }) // customers insert
    enqueueInvoiceWrites()

    expect((await parseJsonResponse(await postCreate())).status).toBe(200)
    expect(findCall('customers', 'insert')![0]).toMatchObject({
      country: 'SE',
      customer_type: 'swedish_business',
      address_line1: 'Storgatan 1',
    })
  })

  it('reads the billing country from customer_country on a row synced before it was stored apart', async () => {
    enqueueOrder({ ...addressedRow(), customer_country: 'DK', customer_address_country: null })
    enqueue({ data: null }) // email match: none
    enqueue({ data: null }) // the company default for the new card
    enqueue({ data: { id: 'cust-new', name: 'Testbolaget AB', customer_type: 'eu_business', default_payment_terms: 30 } }) // customers insert
    enqueueInvoiceWrites()

    expect((await parseJsonResponse(await postCreate())).status).toBe(200)
    expect(findCall('customers', 'insert')![0]).toMatchObject({ country: 'DK', customer_type: 'eu_business' })
  })

  it('leaves a customer matched by email as it is', async () => {
    enqueueOrder(addressedRow()) // order fetch
    enqueue({ data: { id: 'cust-1', ...cardWithAddress } }) // email match
    enqueueInvoiceWrites()

    expect((await parseJsonResponse(await postCreate())).status).toBe(200)
    expect(findCall('customers', 'insert')).toBeUndefined()
    expect(findCall('customers', 'update')).toBeUndefined()
    expect(mockBuildInvoiceWriteData).toHaveBeenCalledWith(
      expect.objectContaining({
        customer: expect.objectContaining({ id: 'cust-1', address_line1: 'Gamla vägen 5', city: 'Lund' }),
      }),
    )
  })

  it('leaves a customer chosen in the dialog as it is', async () => {
    enqueueOrder(addressedRow()) // order fetch
    enqueue({ data: { id: CHOSEN_ID, ...cardWithAddress } }) // customer by id
    enqueueInvoiceWrites()

    expect((await parseJsonResponse(await postCreate({ customer_id: CHOSEN_ID }))).status).toBe(200)
    expect(findCall('customers', 'insert')).toBeUndefined()
    expect(findCall('customers', 'update')).toBeUndefined()
    expect(mockBuildInvoiceWriteData).toHaveBeenCalledWith(
      expect.objectContaining({
        customer: expect.objectContaining({ id: CHOSEN_ID, address_line1: 'Gamla vägen 5', city: 'Lund' }),
      }),
    )
  })
})

/**
 * The VAT number the buyer gave at the store's checkout goes onto an EU
 * business customer the route creates, or, when the call asks for it, one in
 * the register that has no number, once VIES confirms it, and the draft
 * then states where the goods go (delivery_country), so the invoice rules
 * make it an unionsintern varuleverans, or Swedish VAT for goods that stay in
 * Sweden, never the customer card's services rule. The same buyer's card on
 * a later order, matched or chosen, gets the destination stated too. A number
 * VIES rejects or cannot check, a seller outside the VAT register, an order
 * without an EU destination, goods sent abroad that the store charged Swedish
 * VAT on, and any other customer get nothing from it.
 */
describe("POST /api/webshop-orders/[id]/create-invoice: the buyer's VAT number", () => {
  const germanRow = (overrides: Record<string, unknown> = {}) =>
    makeOrderRow({
      platform: 'woocommerce',
      customer_company: 'Beispiel GmbH',
      customer_orgnr: null,
      customer_country: 'DE',
      customer_country_taxed: true,
      customer_address_country: 'DE',
      customer_vat_number: 'DE123456789',
      vat_breakdown: [{ rate: 0, net: 500, tax: 0 }],
      line_items: [{ name: 'Produkt A', quantity: 2, total: 500, total_tax: 0, vat_rate: 0 }],
      total_tax: 0,
      ...overrides,
    })

  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    eventBus.clear()
    requireAuthMock.mockResolvedValue({ user: { id: 'user-1', email: 'test@test.se' }, supabase: mockSupabase })
    requireWriteMock.mockResolvedValue({ ok: true })
    mockBuildInvoiceWriteData.mockResolvedValue(okBuild)
    mockValidateVatNumber.mockResolvedValue({ valid: true, country_code: 'DE', vat_number: 'DE123456789' })
  })

  /** The same order where the store charged Swedish VAT (its plugin did not accept the number). */
  const swedishVat = {
    vat_breakdown: [{ rate: 25, net: 500, tax: 125 }],
    line_items: [{ name: 'Produkt A', quantity: 2, total: 500, total_tax: 125, vat_rate: 25 }],
    total_tax: 125,
  }
  /** The card as the insert returns it when it got the confirmed number. */
  const confirmedCard = { vat_number: 'DE123456789', vat_number_validated: true }

  /**
   * A new customer; `vatRegistered` queues the seller's VAT registration read
   * (a failed read for 'unreadable'), made only for a candidate number, and
   * `card` is what the insert returns.
   */
  function enqueueNewCustomer(
    row: Record<string, unknown>,
    vatRegistered?: boolean | null | 'unreadable',
    card: Record<string, unknown> = {},
  ) {
    enqueueOrder(row) // order fetch
    enqueue({ data: null }) // email match: none
    enqueue({ data: null }) // the company default for the new card
    if (vatRegistered === 'unreadable') enqueue({ data: null, error: { message: 'connection reset' } }) // company_settings
    else if (vatRegistered !== undefined) enqueue({ data: { vat_registered: vatRegistered } }) // company_settings
    enqueue({
      data: {
        id: 'cust-new',
        name: 'Beispiel GmbH',
        customer_type: 'eu_business',
        default_payment_terms: 30,
        vat_number: null,
        vat_number_validated: false,
        ...card,
      },
    }) // customers insert
    enqueue({ data: { id: 'inv-1', status: 'draft', invoice_number: null } }) // invoices insert
    enqueue({ data: null }) // invoice_items insert
    enqueue({ data: [{ id: 'order-1' }] }) // order link-back matched
  }

  const builtInput = () => (mockBuildInvoiceWriteData.mock.calls[0][0] as { input: Record<string, unknown> }).input

  it('leaves the number out for a new customer too when the box was cleared', async () => {
    enqueueNewCustomer(germanRow())

    expect((await parseJsonResponse(await postCreate({ fill_customer_vat_number: false }))).status).toBe(200)
    expect(mockValidateVatNumber).not.toHaveBeenCalled()
    expect(findCall('customers', 'insert')![0]).toMatchObject({ vat_number: null })
  })

  it('puts a number VIES confirms on the EU business it creates and states where the goods go', async () => {
    enqueueNewCustomer(germanRow(), true, confirmedCard)

    expect((await parseJsonResponse(await postCreate())).status).toBe(200)
    expect(mockValidateVatNumber).toHaveBeenCalledWith('DE123456789')
    const inserted = findCall('customers', 'insert')![0] as Record<string, unknown>
    expect(inserted).toMatchObject({
      customer_type: 'eu_business',
      country: 'DE',
      vat_number: 'DE123456789',
      vat_number_validated: true,
    })
    expect(typeof inserted.vat_number_validated_at).toBe('string')
    expect(builtInput().delivery_country).toBe('DE')
  })

  it('states Sweden for goods shipped here that the store charged Swedish VAT on', async () => {
    enqueueNewCustomer(germanRow({ ...swedishVat, customer_country: 'SE' }), true, confirmedCard)

    expect((await parseJsonResponse(await postCreate())).status).toBe(200)
    expect(findCall('customers', 'insert')![0]).toMatchObject({ country: 'DE', vat_number: 'DE123456789' })
    expect(builtInput().delivery_country).toBe('SE')
  })

  it.each([
    ['VIES gives no verdict', { valid: false, unavailable: true, country_code: 'DE', vat_number: 'DE123456789' }],
    ['VIES does not know it', { valid: false, country_code: 'DE', vat_number: 'DE123456789' }],
  ])('leaves the number off when %s', async (_label, verdict) => {
    mockValidateVatNumber.mockResolvedValue(verdict)
    enqueueNewCustomer(germanRow(), true)

    expect((await parseJsonResponse(await postCreate())).status).toBe(200)
    expect(findCall('customers', 'insert')![0]).toMatchObject({
      vat_number: null,
      vat_number_validated: false,
      vat_number_validated_at: null,
    })
    expect(builtInput()).not.toHaveProperty('delivery_country')
  })

  it('leaves it off for a seller outside the VAT register, without asking VIES', async () => {
    enqueueNewCustomer(germanRow(), false)

    expect((await parseJsonResponse(await postCreate())).status).toBe(200)
    expect(mockValidateVatNumber).not.toHaveBeenCalled()
    expect(findCall('customers', 'insert')![0]).toMatchObject({ vat_number: null, vat_number_validated: false })
    expect(builtInput()).not.toHaveProperty('delivery_country')
  })

  it.each([
    ['unknown', null],
    ['unreadable', 'unreadable'],
  ] as const)('leaves it off when the seller\'s VAT registration is %s, without asking VIES', async (_label, registration) => {
    enqueueNewCustomer(germanRow(), registration)

    expect((await parseJsonResponse(await postCreate())).status).toBe(200)
    expect(mockValidateVatNumber).not.toHaveBeenCalled()
    expect(findCall('customers', 'insert')![0]).toMatchObject({ vat_number: null, vat_number_validated: false })
    expect(builtInput()).not.toHaveProperty('delivery_country')
  })

  it.each([
    ['a local pickup (no destination)', { customer_country: null }],
    ['a row synced before the destination was read', { customer_country_taxed: false }],
    ['goods leaving the EU', { customer_country: 'NO' }],
  ])('leaves it off for %s', async (_label, overrides) => {
    enqueueNewCustomer(germanRow(overrides))

    expect((await parseJsonResponse(await postCreate())).status).toBe(200)
    expect(mockValidateVatNumber).not.toHaveBeenCalled()
    expect(findCall('customers', 'insert')![0]).toMatchObject({ customer_type: 'eu_business', vat_number: null })
    expect(builtInput()).not.toHaveProperty('delivery_country')
  })

  it('leaves it off goods sent abroad that the store charged Swedish VAT on, without asking VIES', async () => {
    enqueueNewCustomer(germanRow(swedishVat))

    expect((await parseJsonResponse(await postCreate())).status).toBe(200)
    expect(mockValidateVatNumber).not.toHaveBeenCalled()
    expect(findCall('customers', 'insert')![0]).toMatchObject({ customer_type: 'eu_business', vat_number: null })
    expect(builtInput()).not.toHaveProperty('delivery_country')
  })

  it("leaves it off when its prefix does not name the customer's country", async () => {
    enqueueNewCustomer(germanRow({ customer_address_country: 'DK', customer_country: 'DK' }))

    expect((await parseJsonResponse(await postCreate())).status).toBe(200)
    expect(mockValidateVatNumber).not.toHaveBeenCalled()
    expect(findCall('customers', 'insert')![0]).toMatchObject({
      customer_type: 'eu_business',
      country: 'DK',
      vat_number: null,
      vat_number_validated: false,
    })
  })

  it('leaves it off a Swedish business', async () => {
    enqueueNewCustomer(
      germanRow({ customer_address_country: 'SE', customer_country: 'SE', customer_vat_number: 'SE556677889901' }),
    )

    expect((await parseJsonResponse(await postCreate())).status).toBe(200)
    expect(mockValidateVatNumber).not.toHaveBeenCalled()
    expect(findCall('customers', 'insert')![0]).toMatchObject({
      customer_type: 'swedish_business',
      vat_number: null,
    })
  })

  it('leaves it off a private customer (no company on the order)', async () => {
    enqueueNewCustomer(germanRow({ customer_company: null }))

    expect((await parseJsonResponse(await postCreate())).status).toBe(200)
    expect(mockValidateVatNumber).not.toHaveBeenCalled()
    expect(findCall('customers', 'insert')![0]).toMatchObject({ customer_type: 'individual', vat_number: null })
  })

  const repeatCard = {
    id: 'cust-1',
    name: 'Beispiel GmbH',
    email: 'kund@example.se',
    customer_type: 'eu_business',
    country: 'DE',
    vat_number: 'DE 123 456 789',
    vat_number_validated: true,
    default_payment_terms: 30,
  }
  const CHOSEN_ID = '7c9e6679-7425-40de-944b-e07fc1f90ae7'

  describe('a customer already in the register, without a number, when it is asked for', () => {
    const FILL = { fill_customer_vat_number: true }
    const READ_AT = '2026-08-01T10:00:00.123456+00:00'
    const emptyCard = { ...repeatCard, vat_number: null as string | null, vat_number_validated: false, updated_at: READ_AT }
    const filledCard = { ...repeatCard, vat_number: 'DE123456789' }

    function enqueueInvoiceWrites() {
      enqueue({ data: { id: 'inv-1', status: 'draft', invoice_number: null } }) // invoices insert
      enqueue({ data: null }) // invoice_items insert
      enqueue({ data: [{ id: 'order-1' }] }) // order link-back matched
    }

    /** No draft, recurring invoice, open sales order or proposal for the customer. */
    function enqueueNothingElse() {
      enqueue({ data: [] })
      enqueue({ data: [] })
      enqueue({ data: [] })
      enqueue({ data: [] })
    }

    it.each([
      ['nobody asked for it', {}],
      ['the box was cleared', { fill_customer_vat_number: false }],
    ])('is left as it is, without asking VIES, when %s', async (_label, body) => {
      enqueueOrder(germanRow()) // order fetch
      enqueue({ data: emptyCard }) // email match
      enqueueInvoiceWrites()

      expect(await parseJsonResponse(await postCreate(body))).toMatchObject({ status: 200, body: { customer_vat_number_filled: false } })
      expect(mockValidateVatNumber).not.toHaveBeenCalled()
      expect(findCall('customers', 'update')).toBeUndefined()
      expect(builtInput()).not.toHaveProperty('delivery_country')
    })

    it.each([
      ['matched by email', {}, 'cust-1', null],
      ['chosen in the dialog', { customer_id: CHOSEN_ID }, CHOSEN_ID, ''],
    ])('gets the confirmed number, %s, and the draft states where the goods go', async (_label, body, id, empty) => {
      enqueueOrder(germanRow()) // order fetch
      enqueue({ data: { ...emptyCard, id, vat_number: empty } }) // the card
      enqueue({ data: { vat_registered: true } }) // company_settings
      enqueueNothingElse()
      enqueue({ data: { ...filledCard, id } }) // customers update
      enqueueInvoiceWrites()

      expect(await parseJsonResponse(await postCreate({ ...body, ...FILL }))).toMatchObject({ status: 200, body: { customer_vat_number_filled: true } })
      expect(mockValidateVatNumber).toHaveBeenCalledExactlyOnceWith('DE123456789')
      // The number and its check, nothing else on the card.
      expect(findCalls('customers', 'update')).toEqual([
        [{ vat_number: 'DE123456789', vat_number_validated: true, vat_number_validated_at: expect.any(String) }],
      ])
      expect(findCalls('customers', 'eq')).toContainEqual(['updated_at', READ_AT])
      // Everything of this customer whose VAT the number would change was asked for.
      expect(findCalls('invoices', 'eq')).toEqual(expect.arrayContaining([['company_id', 'company-1'], ['customer_id', id], ['status', 'draft']]))
      expect(findCalls('recurring_invoice_schedules', 'eq')).toEqual([['company_id', 'company-1'], ['customer_id', id]])
      expect(findCalls('sales_orders', 'eq')).toEqual([['company_id', 'company-1'], ['customer_id', id]])
      expect(findCalls('sales_orders', 'in')).toEqual([['status', ['draft', 'confirmed']]])
      expect(findCalls('pending_operations', 'eq')).toEqual([['company_id', 'company-1'], ['params->>customer_id', id], ['status', 'pending']])
      expect(findCall('customers', 'insert')).toBeUndefined()
      expect(builtInput().delivery_country).toBe('DE')
      expect(mockBuildInvoiceWriteData).toHaveBeenCalledWith(
        expect.objectContaining({ customer: expect.objectContaining({ id, vat_number: 'DE123456789' }) }),
      )
    })

    it.each([
      ['another draft', 0],
      ['a recurring invoice', 1],
      ['an open sales order', 2],
      ['a proposal waiting for approval', 3],
    ])('is left as it is when the customer has %s, whose VAT the number would change', async (_label, at) => {
      enqueueOrder(germanRow()) // order fetch
      enqueue({ data: emptyCard }) // email match
      enqueue({ data: { vat_registered: true } }) // company_settings
      for (const nth of [0, 1, 2, 3]) enqueue({ data: nth === at ? [{ id: 'other-1' }] : [] })
      enqueueInvoiceWrites()

      expect(await parseJsonResponse(await postCreate(FILL))).toMatchObject({ status: 200, body: { customer_vat_number_filled: false, customer_has_vat_number: false } })
      expect(findCall('customers', 'update')).toBeUndefined()
      expect(builtInput()).not.toHaveProperty('delivery_country')
    })

    it.each([
      ['VIES gives no verdict', { valid: false, unavailable: true, country_code: 'DE', vat_number: 'DE123456789' }],
      ['VIES does not know it', { valid: false, country_code: 'DE', vat_number: 'DE123456789' }],
    ])('is left as it is when %s', async (_label, verdict) => {
      mockValidateVatNumber.mockResolvedValue(verdict)
      enqueueOrder(germanRow()) // order fetch
      enqueue({ data: emptyCard }) // email match
      enqueue({ data: { vat_registered: true } }) // company_settings
      enqueueInvoiceWrites()

      expect((await parseJsonResponse(await postCreate(FILL))).status).toBe(200)
      expect(findCall('customers', 'update')).toBeUndefined()
      expect(builtInput()).not.toHaveProperty('delivery_country')
    })

    it.each([
      ['another company is on the order', { customer_company: 'Anderes Haus GmbH' }, {}],
      ['no company is on the order', { customer_company: null }, {}],
      ["the number is of another country than the card's", {}, { country: 'AT' }],
      ['the card is a Swedish business', {}, { customer_type: 'swedish_business', country: 'SE' }],
      ['the card is a private person', {}, { customer_type: 'individual' }],
      ['the store charged Swedish VAT on goods sent abroad', swedishVat, {}],
      ['the goods stay in Sweden', { ...swedishVat, customer_country: 'SE' }, {}],
      ['it has another number, not confirmed', {}, { vat_number: 'DE999999999' }],
      ['it has the number, not confirmed', {}, { vat_number: 'DE123456789' }],
    ])('is left as it is, without asking VIES, when %s', async (_label, row, card) => {
      enqueueOrder(germanRow(row)) // order fetch
      enqueue({ data: { ...emptyCard, ...card } }) // email match
      enqueueInvoiceWrites()

      expect((await parseJsonResponse(await postCreate(FILL))).status).toBe(200)
      expect(mockValidateVatNumber).not.toHaveBeenCalled()
      expect(findCall('customers', 'update')).toBeUndefined()
      expect(builtInput()).not.toHaveProperty('delivery_country')
    })

    it('is left as it is for a seller outside the VAT register, without asking VIES', async () => {
      enqueueOrder(germanRow()) // order fetch
      enqueue({ data: emptyCard }) // email match
      enqueue({ data: { vat_registered: false } }) // company_settings
      enqueueInvoiceWrites()

      expect((await parseJsonResponse(await postCreate(FILL))).status).toBe(200)
      expect(mockValidateVatNumber).not.toHaveBeenCalled()
      expect(findCall('customers', 'update')).toBeUndefined()
    })

    it('keeps a number somebody saved on the card meanwhile', async () => {
      enqueueOrder(germanRow()) // order fetch
      enqueue({ data: emptyCard }) // email match
      enqueue({ data: { vat_registered: true } }) // company_settings
      enqueueNothingElse()
      enqueue({ data: null }) // customers update: saved since it was read
      enqueue({ data: { ...emptyCard, vat_number: 'DE999999999' } }) // the card as it is now
      enqueueInvoiceWrites()

      expect((await parseJsonResponse(await postCreate(FILL))).status).toBe(200)
      expect(mockBuildInvoiceWriteData).toHaveBeenCalledWith(
        expect.objectContaining({ customer: expect.objectContaining({ vat_number: 'DE999999999' }) }),
      )
      expect(builtInput()).not.toHaveProperty('delivery_country')
    })

    it("makes no draft when the customer's other invoices could not be read", async () => {
      enqueueOrder(germanRow()) // order fetch
      enqueue({ data: emptyCard }) // email match
      enqueue({ data: { vat_registered: true } }) // company_settings
      enqueue({ data: null, error: { message: 'connection reset' } }) // the customer's drafts
      enqueue({ data: [] })
      enqueue({ data: [] })
      enqueue({ data: [] })

      expect((await parseJsonResponse(await postCreate(FILL))).status).toBe(500)
      expect(findCall('invoices', 'insert')).toBeUndefined()
    })

    it('makes no draft when the number could not be saved', async () => {
      enqueueOrder(germanRow()) // order fetch
      enqueue({ data: emptyCard }) // email match
      enqueue({ data: { vat_registered: true } }) // company_settings
      enqueueNothingElse()
      enqueue({ data: null, error: { message: 'connection reset' } }) // customers update

      expect((await parseJsonResponse(await postCreate(FILL))).status).toBe(500)
      expect(findCall('invoices', 'insert')).toBeUndefined()
    })
  })

  it("states where the goods go on the same buyer's later order, matched by email", async () => {
    enqueueOrder(germanRow()) // order fetch
    enqueue({ data: repeatCard }) // email match
    enqueue({ data: { vat_registered: true } }) // company_settings
    enqueue({ data: { id: 'inv-1', status: 'draft', invoice_number: null } }) // invoices insert
    enqueue({ data: null }) // invoice_items insert
    enqueue({ data: [{ id: 'order-1' }] }) // order link-back matched

    expect((await parseJsonResponse(await postCreate())).status).toBe(200)
    expect(mockValidateVatNumber).not.toHaveBeenCalled()
    expect(findCall('customers', 'insert')).toBeUndefined()
    expect(findCall('customers', 'update')).toBeUndefined()
    expect(builtInput().delivery_country).toBe('DE')
  })

  it('states it for a card chosen in the dialog with the same confirmed number', async () => {
    enqueueOrder(germanRow()) // order fetch
    enqueue({ data: { ...repeatCard, id: CHOSEN_ID } }) // customer by id
    enqueue({ data: { vat_registered: true } }) // company_settings
    enqueue({ data: { id: 'inv-1', status: 'draft', invoice_number: null } }) // invoices insert
    enqueue({ data: null }) // invoice_items insert
    enqueue({ data: [{ id: 'order-1' }] }) // order link-back matched

    expect((await parseJsonResponse(await postCreate({ customer_id: CHOSEN_ID }))).status).toBe(200)
    expect(findCall('customers', 'update')).toBeUndefined()
    expect(builtInput().delivery_country).toBe('DE')
  })

  it('states nothing for a seller outside the VAT register: its draft stays momsfri', async () => {
    enqueueOrder(germanRow()) // order fetch
    enqueue({ data: repeatCard }) // email match
    enqueue({ data: { vat_registered: false } }) // company_settings
    enqueue({ data: { id: 'inv-1', status: 'draft', invoice_number: null } }) // invoices insert
    enqueue({ data: null }) // invoice_items insert
    enqueue({ data: [{ id: 'order-1' }] }) // order link-back matched

    expect((await parseJsonResponse(await postCreate())).status).toBe(200)
    expect(builtInput()).not.toHaveProperty('delivery_country')
  })

  it.each([
    ['unknown', { data: { vat_registered: null } }],
    ['unreadable', { data: null, error: { message: 'connection reset' } }],
  ])("states nothing on the same buyer's later order when the seller's VAT registration is %s", async (_label, settings) => {
    enqueueOrder(germanRow()) // order fetch
    enqueue({ data: repeatCard }) // email match
    enqueue(settings) // company_settings
    enqueue({ data: { id: 'inv-1', status: 'draft', invoice_number: null } }) // invoices insert
    enqueue({ data: null }) // invoice_items insert
    enqueue({ data: [{ id: 'order-1' }] }) // order link-back matched

    expect((await parseJsonResponse(await postCreate())).status).toBe(200)
    expect(builtInput()).not.toHaveProperty('delivery_country')
  })

  it.each([
    ['another confirmed number', { vat_number: 'DE999999999' }],
    ['an unconfirmed number', { vat_number_validated: false }],
  ])('states nothing for a matched card with %s', async (_label, cardOverrides) => {
    enqueueOrder(germanRow()) // order fetch
    enqueue({ data: { ...repeatCard, ...cardOverrides } }) // email match
    enqueue({ data: { id: 'inv-1', status: 'draft', invoice_number: null } }) // invoices insert
    enqueue({ data: null }) // invoice_items insert
    enqueue({ data: [{ id: 'order-1' }] }) // order link-back matched

    expect((await parseJsonResponse(await postCreate())).status).toBe(200)
    expect(builtInput()).not.toHaveProperty('delivery_country')
  })
})

/**
 * Skapa kontantfaktura (crm#2322): the draft for a cash invoice is dated the
 * day the order was paid, the day Bokför books the same order, so the sale
 * and its VAT land on the day the customer paid (founder decision
 * 2026-11-27). Only a paid order gets one.
 */
describe('POST /api/webshop-orders/[id]/create-invoice: a kontantfaktura', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    requireAuthMock.mockResolvedValue({ user: { id: 'user-1', email: 'test@test.se' }, supabase: mockSupabase })
    requireWriteMock.mockResolvedValue({ ok: true })
    mockBuildInvoiceWriteData.mockResolvedValue(okBuild)
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-11-27T10:00:00Z'))
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  const paidOrder = () =>
    makeOrderRow({ is_paid: true, order_date: '2026-11-19', paid_date: '2026-11-20', payment_method: 'klarna' })

  it('dates the draft the day the order was paid, not today', async () => {
    enqueue({ data: paidOrder() }) // order fetch
    enqueue({ data: { id: 'cust-1', name: 'Testbolaget AB', email: 'kund@example.se', customer_type: 'swedish_business', default_payment_terms: 30 } }) // email match
    enqueue({ data: { id: 'inv-1', status: 'draft', invoice_number: null } }) // invoices insert
    enqueue({ data: null }) // invoice_items insert
    enqueue({ data: [{ id: 'order-1' }] }) // order link-back matched

    const { status, body } = await parseJsonResponse<{ invoice_id: string }>(await postCreate({ paid_at_issue: true }))

    expect(status).toBe(200)
    expect(body.invoice_id).toBe('inv-1')
    expect(mockBuildInvoiceWriteData).toHaveBeenCalledWith(
      expect.objectContaining({ input: expect.objectContaining({ invoice_date: '2026-11-20' }) }),
    )
  })

  it('keeps today for a plain Skapa faktura on the same order', async () => {
    enqueue({ data: paidOrder() }) // order fetch
    enqueue({ data: { id: 'cust-1', name: 'Testbolaget AB', email: 'kund@example.se', customer_type: 'swedish_business', default_payment_terms: 30 } }) // email match
    enqueue({ data: { id: 'inv-1', status: 'draft', invoice_number: null } }) // invoices insert
    enqueue({ data: null }) // invoice_items insert
    enqueue({ data: [{ id: 'order-1' }] }) // order link-back matched

    const { status } = await parseJsonResponse(await postCreate())

    expect(status).toBe(200)
    expect(mockBuildInvoiceWriteData).toHaveBeenCalledWith(
      expect.objectContaining({ input: expect.objectContaining({ invoice_date: '2026-11-27' }) }),
    )
  })

  it('refuses an unpaid order with 409 WEBSHOP_ORDER_NOT_PAID before any customer or invoice is written', async () => {
    enqueue({ data: makeOrderRow({ is_paid: false }) }) // order fetch

    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(await postCreate({ paid_at_issue: true }))

    expect(status).toBe(409)
    expect(body.error.code).toBe('WEBSHOP_ORDER_NOT_PAID')
    expect(findCall('invoices', 'insert')).toBeUndefined()
    expect(findCall('customers', 'insert')).toBeUndefined()
  })

  it('returns 400 for a paid_at_issue that is not a boolean', async () => {
    const { status } = await parseJsonResponse(await postCreate({ paid_at_issue: 'yes' }))

    expect(status).toBe(400)
    expect(findCall('webshop_orders', 'select')).toBeUndefined()
  })
})

/**
 * VAT of another country never goes on the draft: an invoice states Swedish
 * VAT, so a Danish order at 25 % became a Swedish sale (ruta 05 and 10) and
 * left the OSS underlag without a word. Bokför books it on the accounts the
 * store chose. The rule is tested in lib/webshop-orders/__tests__/order-vat-abroad.test.ts.
 */
describe("POST /api/webshop-orders/[id]/create-invoice: another country's VAT", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    eventBus.clear()
    requireAuthMock.mockResolvedValue({ user: { id: 'user-1', email: 'test@test.se' }, supabase: mockSupabase })
    requireWriteMock.mockResolvedValue({ ok: true })
    mockBuildInvoiceWriteData.mockResolvedValue(okBuild)
  })

  const ossStore = { country_account_rules: [{ country: 'EU', vat_rate: null, mode: 'accounts', revenue_account: '3106', vat_account: '2670' }] }
  const abroad = (customer_country: string, rate: number) =>
    makeOrderRow({
      platform: 'woocommerce',
      customer_country,
      customer_country_taxed: true,
      is_paid: true,
      paid_date: '2026-08-01',
      currency: 'EUR',
      vat_breakdown: [{ rate, net: 400, tax: 100 }],
      line_items: [{ name: 'Produkt A', quantity: 2, total: 400, total_tax: 100, vat_rate: rate }],
      customer_company: null,
    })
  const nothingWritten = () => {
    expect(findCall('customers', 'insert')).toBeUndefined()
    expect(findCall('invoices', 'insert')).toBeUndefined()
    expect(mockBuildInvoiceWriteData).not.toHaveBeenCalled()
  }

  it.each([
    ['Danish VAT at 25 %, a rate Sweden has too', 'DK', 25, []],
    ['Finnish VAT at 25.5 %', 'FI', 25.5, [25.5]],
  ])('refuses %s in a store that reports OSS, before any customer or invoice is written', async (_what, country, rate, vat_rates) => {
    enqueue({ data: abroad(country, rate) })
    enqueue({ data: ossStore }) // the store's settings

    const { status, body } = await parseJsonResponse<{ error: { code: string; details: unknown } }>(await postCreate({ paid_at_issue: true }))

    expect(status).toBe(422)
    expect(body.error.code).toBe('WEBSHOP_ORDER_VAT_ABROAD')
    expect(body.error.details).toEqual({ country, vat_rates, oss: true })
    nothingWritten()
  })

  const card = (customer_type: string) => ({ id: 'cust-1', email: 'kund@example.se', name: 'Eksempel', customer_type, default_payment_terms: 30 })
  const CARD_ID = '3f1b8a52-6c1e-4a57-9d8e-0b7a4c2d1e90'
  // A Shopify row says neither who bought nor whether it is a business: the call does.
  const typed = { customer: { name: null, company: 'Eksempel ApS', email: 'kund@example.se' } }
  it.each([
    ['a business in the customer register', { customer_id: CARD_ID }],
    ["a business found by the order's email", {}],
    ['a business found by the email typed with it', typed],
  ])('makes the draft for %s, at a rate Sweden has too', async (_what, body) => {
    enqueue({ data: abroad('DK', 25) })
    enqueue({ data: ossStore })
    enqueue({ data: card('eu_business') })

    await postCreate(body)

    expect(mockBuildInvoiceWriteData).toHaveBeenCalled()
  })

  it('makes the draft for a company typed for a new customer', async () => {
    enqueue({ data: abroad('DK', 25) })
    enqueue({ data: ossStore })
    enqueue({ data: null }) // email match: none
    enqueue({ data: null }) // the company default for the new card
    enqueue({ data: card('eu_business') }) // customer insert

    await postCreate(typed)

    expect(findCall('customers', 'insert')?.[0]).toMatchObject({ name: 'Eksempel ApS', customer_type: 'eu_business' })
    expect(mockBuildInvoiceWriteData).toHaveBeenCalled()
  })

  // The draft would be for the person on the card, not for the company typed.
  it.each([
    ["the order's email", {}],
    ['the email typed with a company', typed],
  ])('refuses when %s finds a consumer in the customer register', async (_what, body) => {
    enqueue({ data: abroad('DK', 25) })
    enqueue({ data: ossStore })
    enqueue({ data: card('individual') })

    const res = await parseJsonResponse<{ error: { code: string; message: string } }>(await postCreate(body))

    expect(res.body.error.code).toBe('WEBSHOP_ORDER_VAT_ABROAD')
    // Whose card is in the way, and what to do when the buyer is a business.
    expect(res.body.error.message).toContain('upplagd som privatperson')
    expect(res.body.error.message).toContain('välj företaget som kund')
    nothingWritten()
  })

  it('does not advise a business customer for a rate no invoice can have', async () => {
    enqueue({ data: abroad('FI', 25.5) })
    enqueue({ data: ossStore })
    enqueue({ data: card('individual') })

    const { body } = await parseJsonResponse<{ error: { code: string; message: string } }>(await postCreate())

    expect(body.error.code).toBe('WEBSHOP_ORDER_VAT_ABROAD')
    expect(body.error.message).not.toContain('välj företaget som kund')
  })

  it.each([
    ['a business, for a rate Sweden does not have', 'FI', 25.5, 'eu_business'],
    ['a consumer in the customer register', 'DK', 25, 'individual'],
  ])('still refuses %s', async (_what, country, rate, type) => {
    enqueue({ data: abroad(country, rate) })
    enqueue({ data: ossStore })
    enqueue({ data: card(type) })

    const { body } = await parseJsonResponse<{ error: { code: string } }>(await postCreate({ customer_id: CARD_ID }))

    expect(body.error.code).toBe('WEBSHOP_ORDER_VAT_ABROAD')
    nothingWritten()
  })

  it("reads the order's own store", async () => {
    enqueue({ data: abroad('DK', 25) })
    enqueue({ data: ossStore })
    await postCreate()
    expect(findCalls('webshop_store_settings', 'eq')).toEqual([
      ['company_id', 'company-1'],
      ['platform', 'woocommerce'],
      ['store_scope', 'butik.example.se'],
    ])
  })

  it('makes no draft when the store could not be read', async () => {
    enqueue({ data: abroad('DK', 25) })
    enqueue({ data: null, error: { message: 'connection reset' } })

    const { status } = await parseJsonResponse(await postCreate())

    expect(status).toBe(500)
    nothingWritten()
  })

  it('still makes the draft for a store that charges Swedish VAT on EU sales', async () => {
    enqueue({ data: abroad('DK', 25) })
    enqueue({ data: { country_account_rules: [{ country: 'EU', vat_rate: null, mode: 'swedish' }] } })
    enqueue({ data: { id: 'cust-1', email: 'kund@example.se', name: 'Testbolaget AB', customer_type: 'eu_business' } })
    enqueue({ data: null }) // company default terms
    enqueue({ data: { id: 'invoice-1', status: 'draft' } })
    enqueue({ data: null })
    enqueue({ data: [{ id: 'order-1' }] })

    await postCreate()

    expect(mockBuildInvoiceWriteData).toHaveBeenCalled()
  })
})
