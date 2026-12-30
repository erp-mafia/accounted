/**
 * Integration tests for PATCH /api/v1/companies/:companyId/invoices/:id,
 * focused on the optional `items` full-replace path (metadata-only updates
 * keep their original behaviour and get a regression case here).
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

beforeAll(() => {
  if (process.env.NODE_ENV !== 'test') {
    throw new Error(
      `invoice PATCH route tests require NODE_ENV=test (got ${process.env.NODE_ENV ?? 'undefined'})`,
    )
  }
  process.env.NEXT_PUBLIC_SUPABASE_URL ||= 'http://localhost:54321'
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||= 'test-anon-key'
})

vi.mock('@/lib/auth/api-keys', async () => {
  const actual = await vi.importActual<typeof import('@/lib/auth/api-keys')>('@/lib/auth/api-keys')
  return {
    ...actual,
    validateApiKey: vi.fn(),
    createServiceClientNoCookies: vi.fn(),
  }
})

vi.mock('@supabase/supabase-js', async () => {
  const actual = await vi.importActual<typeof import('@supabase/supabase-js')>('@supabase/supabase-js')
  return { ...actual, createClient: vi.fn().mockReturnValue({}) }
})

// The reveal record a claim on the card's personnummer writes: a spy over
// the real helper.
vi.mock('@/lib/customers/protect-personal-number', async () => {
  const actual = await vi.importActual<typeof import('@/lib/customers/protect-personal-number')>(
    '@/lib/customers/protect-personal-number',
  )
  return { ...actual, logCustomerPersonalNumberReveal: vi.fn() }
})

const mockFetchExchangeRate = vi.fn()
vi.mock('@/lib/currency/riksbanken', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/currency/riksbanken')>()),
  fetchExchangeRate: (...args: unknown[]) => mockFetchExchangeRate(...args),
}))

import { validateApiKey, createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { logCustomerPersonalNumberReveal } from '@/lib/customers/protect-personal-number'
import { encryptPersonnummer } from '@/lib/salary/personnummer'
import { eventBus } from '@/lib/events'
import { DELETE as deleteInvoice, GET as getInvoice, PATCH as patchInvoice } from '../route'

const mockValidate = validateApiKey as ReturnType<typeof vi.fn>
const mockServiceClient = createServiceClientNoCookies as ReturnType<typeof vi.fn>
const mockRevealLog = logCustomerPersonalNumberReveal as ReturnType<typeof vi.fn>

type MockResult = { data?: unknown; error?: unknown }
type Capture = { table: string; op: 'update' | 'insert' | 'delete'; payload: unknown }

/**
 * Keep only the columns a flat select() asked for, as PostgREST would.
 * '*' (or no select at all) returns the row untouched.
 */
function projectRow(data: unknown, columns: string | null): unknown {
  if (!columns || columns.trim() === '*') return data
  if (data === null || typeof data !== 'object' || Array.isArray(data)) return data
  const row = data as Record<string, unknown>
  const wanted = columns.split(',').map((column) => column.trim()).filter(Boolean)
  return Object.fromEntries(wanted.filter((column) => column in row).map((column) => [column, row[column]]))
}

/**
 * Per-table result queues (arrays pop in order; single values repeat) plus a
 * capture log of update/insert payloads so totals recomputation is assertable.
 *
 * The `customers` chain honours select(): the resolved row carries only the
 * requested columns. It used to hand back the whole fixture whatever was
 * selected, so a route that forgot a column the VAT rule reads still saw it
 * and the test passed on broken code. That is how #2783 hid: `country` was
 * never selected here, yet a fixture carrying it reached the builder anyway.
 */
function makeFlexibleSupabase(
  byTable: Record<string, MockResult | MockResult[]>,
  captures: Capture[] = [],
) {
  const queues = new Map<string, MockResult[]>()
  for (const [t, val] of Object.entries(byTable)) {
    queues.set(t, Array.isArray(val) ? [...val] : [val])
  }
  const buildChain = (table: string, columns: string | null): unknown => {
    const handler: ProxyHandler<object> = {
      get(_target, prop) {
        if (prop === 'then') {
          return (resolve: (v: unknown) => void) => {
            // The read of the invoice's own payment reference facts
            // (withPaymentReference) is a second read of `invoices`: it has
            // its own queue, `invoice_reference_facts`, and answers no rows
            // when a test names none.
            const key = table === 'invoices' && columns?.includes('autogiro_payer_number') ? 'invoice_reference_facts' : table
            const q = queues.get(key)
            const fallback = key === table ? { data: null, error: null } : { data: [], error: null }
            const next = q && q.length > 1 ? q.shift()! : (q?.[0] ?? fallback)
            resolve(table === 'customers' ? { ...next, data: projectRow(next.data, columns) } : next)
          }
        }
        if (prop === 'select') {
          return (requested?: unknown) =>
            buildChain(table, typeof requested === 'string' ? requested : columns)
        }
        if (prop === 'update' || prop === 'insert') {
          return (payload: unknown) => {
            captures.push({ table, op: prop, payload })
            return buildChain(table, columns)
          }
        }
        if (prop === 'delete') {
          return () => {
            captures.push({ table, op: 'delete', payload: undefined })
            return buildChain(table, columns)
          }
        }
        return (..._args: unknown[]) => buildChain(table, columns)
      },
    }
    return new Proxy({}, handler)
  }
  return { from: vi.fn((table: string) => buildChain(table, null)) }
}

const COMPANY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const INVOICE_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const CUSTOMER_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const USER_ID = 'user-1'

const DRAFT_INVOICE = {
  id: INVOICE_ID,
  invoice_number: null,
  customer_id: CUSTOMER_ID,
  invoice_date: '2026-07-01',
  due_date: '2026-07-31',
  delivery_date: null,
  status: 'draft',
  currency: 'SEK',
  subtotal: 10000,
  vat_amount: 2500,
  total: 12500,
  vat_treatment: 'standard_25',
  document_type: 'invoice',
  your_reference: null,
  our_reference: null,
  notes: null,
  payment_link_url: null,
  payment_link_auto: true,
  default_dimensions: {},
  remaining_amount: 12500,
  created_at: '2026-07-01T09:00:00Z',
}

const INTERNAL_COLUMNS = {
  ore_rounding: null,
  deduction_personnummer_encrypted: null,
  deduction_personnummer_last4: null,
}

const NEW_ITEMS = [
  { description: 'Konsultation', quantity: 2, unit: 'tim', unit_price: 1000, vat_rate: 25 },
]

// No vat_rate: the line takes the customer default the VAT rule decides.
const ITEMS_WITHOUT_RATE = [{ description: 'Konsultation', quantity: 2, unit: 'tim', unit_price: 1000 }]

// An eu_business row with a VIES-validated German number whose country is
// Sweden: the contradiction #2025 refuses reverse charge for. The fixture
// carries MORE columns than the route may select (name, personal_number), so a
// test only sees `country` when the route actually asks for it.
const EU_BUSINESS_VALIDATED_COUNTRY_SE = {
  id: CUSTOMER_ID,
  name: 'Nordisk Filial GmbH',
  customer_type: 'eu_business',
  vat_number: 'DE123456789',
  vat_number_validated: true,
  country: 'SE',
  personal_number: null,
}

function makePatchRequest(body: unknown, opts: { idempotencyKey?: boolean; auth?: boolean; dryRun?: boolean } = {}) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (opts.auth !== false) headers.Authorization = 'Bearer test-fixture-not-a-real-key'
  if (opts.idempotencyKey !== false) headers['Idempotency-Key'] = 'idem1234-7777-4abc-8def-1234567890ab'
  const url = `https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}${opts.dryRun ? '?dry_run=true' : ''}`
  return new Request(url, {
    method: 'PATCH',
    headers,
    body: JSON.stringify(body),
  })
}

function detailParams(companyId: string, id: string) {
  return { params: Promise.resolve({ companyId, id }) }
}

beforeEach(() => {
  vi.clearAllMocks()
  mockValidate.mockResolvedValue({
    userId: USER_ID,
    companyId: COMPANY_ID,
    apiKeyId: 'ak_1',
    apiKeyName: 'CI key',
    scopes: ['invoices:write'],
    mode: 'live',
  })
})

describe('PATCH /api/v1/companies/:companyId/invoices/:id', () => {
  it('returns 401 without a bearer token', async () => {
    mockServiceClient.mockReturnValue(makeFlexibleSupabase({}))

    const res = await patchInvoice(
      makePatchRequest({ notes: 'x' }, { auth: false }),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(401)
    const body = await res.json()
    expect(body.error.code).toBe('UNAUTHORIZED')
  })

  it('returns 400 VALIDATION_ERROR for an empty items array', async () => {
    mockServiceClient.mockReturnValue(
      makeFlexibleSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      }),
    )

    const res = await patchInvoice(
      makePatchRequest({ items: [] }),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('VALIDATION_ERROR')
  })

  it('returns 404 when the invoice does not belong to the company', async () => {
    mockServiceClient.mockReturnValue(
      makeFlexibleSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        invoices: { data: null, error: null },
      }),
    )

    const res = await patchInvoice(
      makePatchRequest({ items: NEW_ITEMS }),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(404)
    const body = await res.json()
    expect(body.error.code).toBe('NOT_FOUND')
  })

  it('returns 409 INVOICE_UPDATE_NOT_DRAFT when replacing items on a sent invoice', async () => {
    mockServiceClient.mockReturnValue(
      makeFlexibleSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        invoices: { data: { ...DRAFT_INVOICE, status: 'sent', invoice_number: '2026-0042' }, error: null },
      }),
    )

    const res = await patchInvoice(
      makePatchRequest({ items: NEW_ITEMS }),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(409)
    const body = await res.json()
    expect(body.error.code).toBe('INVOICE_UPDATE_NOT_DRAFT')
    expect(body.error.details.current_status).toBe('sent')
  })

  it('replaces the items and recomputes totals against the existing customer', async () => {
    const captures: Capture[] = []
    const COMPLETE = {
      ...DRAFT_INVOICE,
      subtotal: 2000,
      vat_amount: 500,
      total: 2500,
      items: [
        {
          id: 'iiiiiiii-iiii-4iii-8iii-iiiiiiiiiiii',
          sort_order: 0,
          description: 'Konsultation',
          quantity: 2,
          unit: 'tim',
          unit_price: 1000,
          line_total: 2000,
          vat_rate: 25,
          vat_amount: 500,
        },
      ],
    }
    mockServiceClient.mockReturnValue(
      makeFlexibleSupabase(
        {
          company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
          invoices: [
            { data: DRAFT_INVOICE, error: null }, // pre-flight
            { data: INTERNAL_COLUMNS, error: null }, // internal-only columns
            { data: { ...DRAFT_INVOICE, subtotal: 2000, vat_amount: 500, total: 2500 }, error: null }, // update
            { data: COMPLETE, error: null }, // refetch with items
          ],
          customers: {
            data: { id: CUSTOMER_ID, customer_type: 'swedish_business', vat_number_validated: true },
            error: null,
          },
          company_settings: { data: { vat_registered: true }, error: null },
          // replaceInvoiceItems snapshots the current rows before deleting and
          // refuses (fails closed) when the snapshot is unreadable, so the
          // mock must answer with a real (empty) row set.
          invoice_items: { data: [], error: null },
        },
        captures,
      ),
    )

    const res = await patchInvoice(
      makePatchRequest({ items: NEW_ITEMS }),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.total).toBe(2500)
    expect(body.data.items).toHaveLength(1)

    // The update payload carries recomputed money math (2 x 1000 + 25% VAT)
    // built against the EXISTING customer_id.
    const invoiceUpdate = captures.find((c) => c.table === 'invoices' && c.op === 'update')
    expect(invoiceUpdate).toBeDefined()
    expect(invoiceUpdate!.payload).toMatchObject({
      customer_id: CUSTOMER_ID,
      subtotal: 2000,
      vat_amount: 500,
      total: 2500,
      // Not editable here: written back, it would undo a link a send had just
      // given the draft.
      payment_link_url: undefined,
    })

    // Full replace: one insert with the new line set, invoice_id stamped on.
    const itemsInsert = captures.find((c) => c.table === 'invoice_items' && c.op === 'insert')
    expect(itemsInsert).toBeDefined()
    expect(itemsInsert!.payload).toEqual([
      expect.objectContaining({
        invoice_id: INVOICE_ID,
        description: 'Konsultation',
        line_total: 2000,
        vat_amount: 500,
      }),
    ])
  })

  it('explains in meta.warnings why replaced lines to an unvalidated EU business carry Swedish VAT (#2749)', async () => {
    mockServiceClient.mockReturnValue(
      makeFlexibleSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        invoices: [
          { data: DRAFT_INVOICE, error: null }, // pre-flight
          { data: INTERNAL_COLUMNS, error: null }, // internal-only columns
          { data: { ...DRAFT_INVOICE, subtotal: 2000, vat_amount: 500, total: 2500 }, error: null }, // update
          { data: { ...DRAFT_INVOICE, total: 2500, items: [] }, error: null }, // refetch with items
        ],
        customers: {
          data: {
            id: CUSTOMER_ID,
            customer_type: 'eu_business',
            vat_number: 'DE123456789',
            vat_number_validated: false,
            country: 'DE',
          },
          error: null,
        },
        company_settings: { data: { vat_registered: true }, error: null },
        invoice_items: { data: [], error: null },
      }),
    )

    const res = await patchInvoice(
      makePatchRequest({ items: NEW_ITEMS }),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    // Warn, never refuse: the update goes through with 25 %.
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.total).toBe(2500)
    expect(body.meta.warnings.map((w: { code: string }) => w.code)).toEqual([
      'EU_BUSINESS_VAT_NUMBER_NOT_VALIDATED',
    ])
  })

  // #2783: the country-SE rule (#2025) on PATCH. A buyer established in Sweden
  // owes Swedish VAT whatever foreign VAT number it holds (huvudregeln, ML 6
  // kap. 34 §: a B2B service is taxed where the buyer is established). The
  // lines omit vat_rate on purpose, so the rate is the customer default the
  // rule decides, not one the caller typed.
  it('replaced lines to a validated eu_business whose country is SE get Swedish VAT, not reverse charge, and say why (#2783)', async () => {
    mockServiceClient.mockReturnValue(
      makeFlexibleSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        invoices: [
          { data: DRAFT_INVOICE, error: null },
          { data: INTERNAL_COLUMNS, error: null },
        ],
        customers: { data: EU_BUSINESS_VALIDATED_COUNTRY_SE, error: null },
        company_settings: { data: { vat_registered: true }, error: null },
      }),
    )

    const res = await patchInvoice(
      makePatchRequest({ items: ITEMS_WITHOUT_RATE }, { dryRun: true }),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.preview).toMatchObject({
      vat_treatment: 'standard_25',
      moms_ruta: '05',
      reverse_charge_text: null,
      vat_rate: 25,
      subtotal: 2000,
      vat_amount: 500,
      total: 2500,
    })
    expect(body.data.preview.items[0]).toMatchObject({ vat_rate: 25, vat_amount: 500 })
    expect(body.meta.warnings).toHaveLength(1)
    expect(body.meta.warnings[0]).toMatchObject({
      code: 'EU_BUSINESS_COUNTRY_IS_SE',
      remediation: { tool: 'gnubok_update_customer', args: { customer_id: CUSTOMER_ID } },
    })
    expect(body.meta.warnings[0].message_en).toMatch(/customer's country is Sweden/)
  })

  it('writes the SE-country replacement with Swedish VAT and returns the warning on the live update too (#2783)', async () => {
    const captures: Capture[] = []
    mockServiceClient.mockReturnValue(
      makeFlexibleSupabase(
        {
          company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
          invoices: [
            { data: DRAFT_INVOICE, error: null }, // pre-flight
            { data: INTERNAL_COLUMNS, error: null }, // internal-only columns
            { data: DRAFT_INVOICE, error: null }, // update
            { data: { ...DRAFT_INVOICE, items: [] }, error: null }, // refetch with items
          ],
          customers: { data: EU_BUSINESS_VALIDATED_COUNTRY_SE, error: null },
          company_settings: { data: { vat_registered: true }, error: null },
          invoice_items: { data: [], error: null },
        },
        captures,
      ),
    )

    const res = await patchInvoice(
      makePatchRequest({ items: ITEMS_WITHOUT_RATE }),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    // Warn, never refuse.
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.meta.warnings.map((w: { code: string }) => w.code)).toEqual(['EU_BUSINESS_COUNTRY_IS_SE'])

    // What actually lands in the tables, not the mocked row echoed back.
    const invoiceUpdate = captures.find((c) => c.table === 'invoices' && c.op === 'update')?.payload
    expect(invoiceUpdate).toMatchObject({
      vat_treatment: 'standard_25',
      moms_ruta: '05',
      reverse_charge_text: null,
      vat_amount: 500,
      total: 2500,
    })
    const itemInsert = captures.find((c) => c.table === 'invoice_items' && c.op === 'insert')?.payload as Array<{
      vat_rate: number
    }>
    expect(itemInsert.map((row) => row.vat_rate)).toEqual([25])
  })

  it('still reverse-charges replaced lines to a genuinely foreign validated eu_business, silently (#2783)', async () => {
    mockServiceClient.mockReturnValue(
      makeFlexibleSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        invoices: [
          { data: DRAFT_INVOICE, error: null },
          { data: INTERNAL_COLUMNS, error: null },
        ],
        customers: { data: { ...EU_BUSINESS_VALIDATED_COUNTRY_SE, country: 'DE' }, error: null },
        company_settings: { data: { vat_registered: true }, error: null },
      }),
    )

    const res = await patchInvoice(
      makePatchRequest({ items: ITEMS_WITHOUT_RATE }, { dryRun: true }),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.preview).toMatchObject({
      vat_treatment: 'reverse_charge',
      moms_ruta: '39',
      vat_rate: 0,
      vat_amount: 0,
      total: 2000,
    })
    expect(body.data.preview.reverse_charge_text).toMatch(/Reverse charge/)
    expect(body.data.preview.items[0]).toMatchObject({ vat_rate: 0, vat_amount: 0 })
    // 0 % to a reverse-charge customer is the rule: nothing to explain.
    expect(body.meta.warnings).toBeUndefined()
  })

  it('dry-run previews the replaced items without writing', async () => {
    const captures: Capture[] = []
    mockServiceClient.mockReturnValue(
      makeFlexibleSupabase(
        {
          company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
          invoices: [
            { data: DRAFT_INVOICE, error: null },
            { data: INTERNAL_COLUMNS, error: null },
          ],
          customers: {
            data: { id: CUSTOMER_ID, customer_type: 'swedish_business', vat_number_validated: true },
            error: null,
          },
          company_settings: { data: { vat_registered: true }, error: null },
        },
        captures,
      ),
    )

    const res = await patchInvoice(
      makePatchRequest({ items: NEW_ITEMS }, { dryRun: true }),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(200)
    expect(res.headers.get('X-Dry-Run')).toBe('true')
    const body = await res.json()
    expect(body.data.dry_run).toBe(true)
    expect(body.data.preview.total).toBe(2500)
    expect(body.data.preview.items).toHaveLength(1)
    // The encrypted personnummer blob never appears in a preview.
    expect(body.data.preview).not.toHaveProperty('deduction_personnummer_encrypted')
    // No writes happened.
    expect(captures).toEqual([])
  })

  it('still performs a metadata-only update when items are omitted', async () => {
    const captures: Capture[] = []
    mockServiceClient.mockReturnValue(
      makeFlexibleSupabase(
        {
          company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
          invoices: [
            { data: DRAFT_INVOICE, error: null },
            { data: { ...DRAFT_INVOICE, due_date: '2026-08-15' }, error: null },
          ],
        },
        captures,
      ),
    )

    const res = await patchInvoice(
      makePatchRequest({ due_date: '2026-08-15' }),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.due_date).toBe('2026-08-15')
    // The same shape as GET (crm#1487).
    expect(body.data.amount_to_pay).toBe(12500)
    expect(body.data.ore_rounding_amount).toBe(0)
    // No line changed, so there is no rate to explain.
    expect(body.meta.warnings).toBeUndefined()
    // No items were touched.
    expect(captures.filter((c) => c.table === 'invoice_items')).toEqual([])
  })

  describe('a foreign draft saved without its items', () => {
    // Dated Christmas Eve, which has no rate, so at the 23rd's. The 21st has its own.
    const EURO_DRAFT = {
      ...DRAFT_INVOICE,
      currency: 'EUR',
      invoice_date: '2026-12-24',
      exchange_rate: 11.2235,
      exchange_rate_date: '2026-12-23',
      subtotal_sek: 112235,
      vat_amount_sek: 28058.75,
      total_sek: 140293.75,
    }
    const ofThe21st = { exchange_rate: 11.2465, exchange_rate_date: '2026-12-21', subtotal_sek: 112465, vat_amount_sek: 28116.25, total_sek: 140581.25 }

    async function save(body: Record<string, unknown>, found: Record<string, unknown> | null, opts: { dryRun?: boolean } = {}) {
      mockFetchExchangeRate.mockResolvedValueOnce(found)
      const captures: Capture[] = []
      mockServiceClient.mockReturnValue(
        makeFlexibleSupabase(
          {
            company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
            invoices: [
              { data: EURO_DRAFT, error: null }, // pre-flight
              { data: { ...EURO_DRAFT, ...body }, error: null }, // update
              { data: [{ id: INVOICE_ID }], error: null }, // the rate
            ],
          },
          captures,
        ),
      )
      const res = await patchInvoice(makePatchRequest(body, opts), detailParams(COMPANY_ID, INVOICE_ID))
      expect(res.status).toBe(200)
      return { body: await res.json(), written: captures.filter((c) => c.table === 'invoices').map((c) => c.payload) }
    }

    const moved = { invoice_date: '2026-12-21' }
    const itsRate = { currency: 'EUR', rate: 11.2465, date: '2026-12-21' }

    it('takes the rate of the day it was moved to', async () => {
      const { body, written } = await save(moved, itsRate)

      expect((mockFetchExchangeRate.mock.calls[0]![1] as Date).toISOString().slice(0, 10)).toBe('2026-12-21')
      expect(written).toEqual([expect.objectContaining({ invoice_date: '2026-12-21' }), ofThe21st])
      expect(body.data).toMatchObject(ofThe21st)
    })

    it('loses the rate of its old day when none can be read for the new one', async () => {
      const none = { exchange_rate: null, exchange_rate_date: null, subtotal_sek: null, vat_amount_sek: null, total_sek: null }

      expect((await save(moved, null)).written[1]).toEqual(none)
      expect((await save(moved, null, { dryRun: true })).body.data.preview).toMatchObject(none)
    })

    it('keeps its rate when only a note changed and none can be read', async () => {
      const { body, written } = await save({ notes: 'Tack' }, null)

      expect(written).toHaveLength(1)
      expect(body.data).toMatchObject({ exchange_rate: 11.2235, exchange_rate_date: '2026-12-23' })
    })

    it('previews it in a dry run, which stores nothing', async () => {
      const { body, written } = await save(moved, itsRate, { dryRun: true })

      expect(body.data.preview).toMatchObject({ invoice_date: '2026-12-21', ...ofThe21st })
      expect(written).toEqual([])
    })
  })

  it('sets and clears the invoice QR mode as a header field', async () => {
    for (const qrMode of ['swish', null] as const) {
      const captures: Capture[] = []
      mockServiceClient.mockReturnValue(
        makeFlexibleSupabase(
          {
            company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
            invoices: [
              { data: DRAFT_INVOICE, error: null },
              { data: { ...DRAFT_INVOICE, qr_mode: qrMode }, error: null },
            ],
          },
          captures,
        ),
      )

      const res = await patchInvoice(
        makePatchRequest({ qr_mode: qrMode }),
        detailParams(COMPANY_ID, INVOICE_ID),
      )

      expect(res.status, String(qrMode)).toBe(200)
      const update = captures.find((c) => c.table === 'invoices' && c.op === 'update')
      expect(update?.payload).toMatchObject({ qr_mode: qrMode })
    }
  })

  it('returns 400 VALIDATION_ERROR for a QR mode that is not a mode', async () => {
    mockServiceClient.mockReturnValue(
      makeFlexibleSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      }),
    )

    const res = await patchInvoice(
      makePatchRequest({ qr_mode: 'all_three' }),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('VALIDATION_ERROR')
  })

  it('rejects a write without an Idempotency-Key', async () => {
    mockServiceClient.mockReturnValue(
      makeFlexibleSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      }),
    )

    const res = await patchInvoice(
      makePatchRequest({ items: NEW_ITEMS }, { idempotencyKey: false }),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('VALIDATION_ERROR')
  })
})

function makeDeleteRequest(opts: { idempotencyKey?: boolean; auth?: boolean; dryRun?: boolean; id?: string } = {}) {
  const headers: Record<string, string> = {}
  if (opts.auth !== false) headers.Authorization = 'Bearer test-fixture-not-a-real-key'
  if (opts.idempotencyKey !== false) headers['Idempotency-Key'] = 'idemdele-7777-4abc-8def-1234567890ab'
  const id = opts.id ?? INVOICE_ID
  const url = `https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${id}${opts.dryRun ? '?dry_run=true' : ''}`
  return new Request(url, { method: 'DELETE', headers })
}

function makeGetRequest() {
  return new Request(`https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}`, {
    method: 'GET',
    headers: { Authorization: 'Bearer test-fixture-not-a-real-key' },
  })
}

// crm#1487: total is the exact amount the books carry; an integration had to
// guess the company setting to know what the invoice asked for.
describe('PATCH /api/v1/companies/:companyId/invoices/:id: ROT/RUT personnummer from the customer card', () => {
  // Skatteverket test personnummer. The customers mock honours select(), so
  // the card's value only reaches the builder when the route reads it.
  const CARD_PNR = '198406012388'
  const RUT_ITEMS = [
    {
      description: 'Städning',
      quantity: 4,
      unit: 'tim',
      unit_price: 500,
      vat_rate: 25,
      deduction_type: 'rut',
      labor_hours: 4,
      work_type: 'STAD',
      housing_designation: 'Almgren 1:23',
    },
  ]

  async function previewRutLines(personalNumber: string | null, stored: Record<string, unknown> = INTERNAL_COLUMNS) {
    const captures: Capture[] = []
    mockServiceClient.mockReturnValue(
      makeFlexibleSupabase(
        {
          company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
          invoices: [
            { data: DRAFT_INVOICE, error: null },
            { data: stored, error: null },
          ],
          customers: {
            data: {
              id: CUSTOMER_ID,
              name: 'Privatkund',
              customer_type: 'individual',
              vat_number: null,
              vat_number_validated: false,
              country: 'SE',
              personal_number: personalNumber,
            },
            error: null,
          },
          company_settings: { data: { vat_registered: true }, error: null },
        },
        captures,
      ),
    )
    const res = await patchInvoice(
      makePatchRequest({ items: RUT_ITEMS }, { dryRun: true }),
      detailParams(COMPANY_ID, INVOICE_ID),
    )
    expect(captures).toEqual([])
    return res
  }

  it('claims on the card\'s personnummer when the draft has none, and shows only its last four digits', async () => {
    const res = await previewRutLines(encryptPersonnummer(CARD_PNR))

    expect(res.status).toBe(200)
    const text = await res.text()
    expect(text).not.toContain(CARD_PNR.slice(2))
    const body = JSON.parse(text)
    // RUT = 50 % of the labor incl. moms: 50 % x 2 500 = 1 250.
    expect(body.data.preview.deduction_total).toBe(1250)
    expect(body.data.preview.deduction_personnummer_last4).toBe('2388')
    expect(body.data.preview).not.toHaveProperty('deduction_personnummer_encrypted')
    // Logged once as a reveal, as the app logs one.
    expect(mockRevealLog).toHaveBeenCalledTimes(1)
    expect(mockRevealLog).toHaveBeenCalledWith(expect.anything(), {
      purpose: 'v1_api_rot_rut_fallback',
      customerId: CUSTOMER_ID,
      userId: USER_ID,
      companyId: COMPANY_ID,
    })
  })

  it('keeps the personnummer stored on the draft over the card\'s, and logs no reveal', async () => {
    const res = await previewRutLines(encryptPersonnummer(CARD_PNR), {
      ...INTERNAL_COLUMNS,
      deduction_personnummer_encrypted: encryptPersonnummer('199001012385'),
      deduction_personnummer_last4: '2385',
    })

    expect(res.status).toBe(200)
    expect((await res.json()).data.preview.deduction_personnummer_last4).toBe('2385')
    expect(mockRevealLog).not.toHaveBeenCalled()
  })

  it('still asks for a personnummer when neither the draft nor the card has one', async () => {
    const res = await previewRutLines(null)

    expect(res.status).toBe(400)
    expect((await res.json()).error.code).toBe('INVOICE_CREATE_ROT_RUT_VALIDATION')
    expect(mockRevealLog).not.toHaveBeenCalled()
  })
})

describe('GET /api/v1/companies/:companyId/invoices/:id: amount_to_pay', () => {
  const ISSUED = {
    ...DRAFT_INVOICE,
    status: 'sent',
    invoice_number: '2026-0042',
    subtotal: 3.5,
    vat_amount: 0.88,
    total: 4.38,
    remaining_amount: 4.38,
    due_date: '2999-12-31',
    deduction_total: 0,
    credited_invoice_id: null,
  }

  beforeEach(() => {
    mockValidate.mockResolvedValue({
      userId: USER_ID,
      companyId: COMPANY_ID,
      apiKeyId: 'ak_1',
      apiKeyName: 'CI key',
      scopes: ['invoices:read'],
      mode: 'live',
    })
  })

  it('returns 401 without a bearer token', async () => {
    mockServiceClient.mockReturnValue(makeFlexibleSupabase({}))
    const res = await getInvoice(
      new Request(`https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}`),
      detailParams(COMPANY_ID, INVOICE_ID),
    )
    expect(res.status).toBe(401)
  })

  it('returns 404 for an invoice outside the company', async () => {
    mockServiceClient.mockReturnValue(
      makeFlexibleSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        invoices: { data: null, error: null },
      }),
    )
    const res = await getInvoice(makeGetRequest(), detailParams(COMPANY_ID, INVOICE_ID))
    expect(res.status).toBe(404)
  })

  it("reports the invoice's own rounding, whatever the company setting says", async () => {
    mockServiceClient.mockReturnValue(
      makeFlexibleSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        invoices: { data: { ...ISSUED, ore_rounding: false }, error: null },
        company_settings: { data: { ore_rounding: true }, error: null },
      }),
    )
    const res = await getInvoice(makeGetRequest(), detailParams(COMPANY_ID, INVOICE_ID))
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.total).toBe(4.38)
    expect(body.data.amount_to_pay).toBe(4.38)
    expect(body.data.ore_rounding_amount).toBe(0)
  })

  it('prints the öresavrundning an issued invoice was issued with', async () => {
    mockServiceClient.mockReturnValue(
      makeFlexibleSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        invoices: { data: { ...ISSUED, ore_rounding: true }, error: null },
        company_settings: { data: { ore_rounding: false }, error: null },
      }),
    )
    const res = await getInvoice(makeGetRequest(), detailParams(COMPANY_ID, INVOICE_ID))
    const body = await res.json()
    expect(body.data.amount_to_pay).toBe(4)
    expect(body.data.ore_rounding_amount).toBe(-0.38)
  })

  it('computes a draft without its own choice with the company setting', async () => {
    mockServiceClient.mockReturnValue(
      makeFlexibleSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        invoices: { data: { ...ISSUED, status: 'draft', invoice_number: null, ore_rounding: null }, error: null },
        company_settings: { data: { ore_rounding: false }, error: null },
      }),
    )
    const res = await getInvoice(makeGetRequest(), detailParams(COMPANY_ID, INVOICE_ID))
    const body = await res.json()
    expect(body.data.amount_to_pay).toBe(4.38)
    expect(body.data.ore_rounding_amount).toBe(0)
  })
})

describe('DELETE /api/v1/companies/:companyId/invoices/:id', () => {
  it('returns 401 without a bearer token', async () => {
    mockServiceClient.mockReturnValue(makeFlexibleSupabase({}))

    const res = await deleteInvoice(
      makeDeleteRequest({ auth: false }),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(401)
    const body = await res.json()
    expect(body.error.code).toBe('UNAUTHORIZED')
  })

  it('returns 400 VALIDATION_ERROR for a non-UUID id', async () => {
    mockServiceClient.mockReturnValue(
      makeFlexibleSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      }),
    )

    const res = await deleteInvoice(
      makeDeleteRequest({ id: 'not-a-uuid' }),
      detailParams(COMPANY_ID, 'not-a-uuid'),
    )

    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('VALIDATION_ERROR')
  })

  it('rejects a delete without an Idempotency-Key', async () => {
    mockServiceClient.mockReturnValue(
      makeFlexibleSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      }),
    )

    const res = await deleteInvoice(
      makeDeleteRequest({ idempotencyKey: false }),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('VALIDATION_ERROR')
  })

  it('returns 404 when the invoice does not belong to the company', async () => {
    mockServiceClient.mockReturnValue(
      makeFlexibleSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        // A foreign or nonexistent id reads as no row.
        invoices: { data: null, error: null },
      }),
    )

    const res = await deleteInvoice(makeDeleteRequest(), detailParams(COMPANY_ID, INVOICE_ID))

    expect(res.status).toBe(404)
    const body = await res.json()
    expect(body.error.code).toBe('NOT_FOUND')
  })

  it('returns 409 INVOICE_DELETE_NOT_DRAFT for a sent invoice', async () => {
    const captures: Capture[] = []
    mockServiceClient.mockReturnValue(
      makeFlexibleSupabase(
        {
          company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
          invoices: {
            data: { ...DRAFT_INVOICE, status: 'sent', invoice_number: '2026-0042' },
            error: null,
          },
        },
        captures,
      ),
    )

    const res = await deleteInvoice(makeDeleteRequest(), detailParams(COMPANY_ID, INVOICE_ID))

    expect(res.status).toBe(409)
    const body = await res.json()
    expect(body.error.code).toBe('INVOICE_DELETE_NOT_DRAFT')
    expect(body.error.details.current_status).toBe('sent')
    // Nothing was written to the invoice.
    expect(captures.filter((c) => c.table === 'invoices')).toEqual([])
  })

  it('hard deletes an unnumbered draft and emits the audit event', async () => {
    const captures: Capture[] = []
    mockServiceClient.mockReturnValue(
      makeFlexibleSupabase(
        {
          company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
          invoices: [
            { data: DRAFT_INVOICE, error: null }, // fetch: draft, invoice_number null
            { data: [{ id: INVOICE_ID }], error: null }, // delete().select('id')
          ],
        },
        captures,
      ),
    )
    const emitSpy = vi.spyOn(eventBus, 'emit')

    const res = await deleteInvoice(makeDeleteRequest(), detailParams(COMPANY_ID, INVOICE_ID))

    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.deleted).toBe(true)
    // The event-log handler may add its own event_log insert via the same
    // mocked service client: scope the assertion to the invoices table.
    expect(captures.filter((c) => c.table === 'invoices')).toEqual([
      { table: 'invoices', op: 'delete', payload: undefined },
    ])
    // The hard delete leaves no journal trace: the audit event must carry the
    // EXPLICIT actor from the API-key context (auth.uid() is null here).
    expect(emitSpy).toHaveBeenCalledWith({
      type: 'invoice.draft_deleted',
      payload: { invoiceId: INVOICE_ID, companyId: COMPANY_ID, userId: USER_ID },
    })
  })

  it('cancels a numbered draft, retaining the F-series number', async () => {
    const captures: Capture[] = []
    mockServiceClient.mockReturnValue(
      makeFlexibleSupabase(
        {
          company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
          invoices: [
            { data: { ...DRAFT_INVOICE, invoice_number: '2026-0042' }, error: null }, // fetch
            { data: [{ id: INVOICE_ID }], error: null }, // update().select('id')
          ],
        },
        captures,
      ),
    )

    const res = await deleteInvoice(makeDeleteRequest(), detailParams(COMPANY_ID, INVOICE_ID))

    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.cancelled).toBe(true)
    expect(body.data.invoice_number).toBe('2026-0042')
    // The row survives as makulerad: an update, never a delete.
    const update = captures.find((c) => c.table === 'invoices' && c.op === 'update')
    expect(update).toBeDefined()
    expect(update!.payload).toMatchObject({ status: 'cancelled' })
    expect(captures.filter((c) => c.op === 'delete')).toEqual([])
    // A producing webshop order is released by the DB inside the cancel
    // statement (crm#56), never by a second write from here.
    expect(captures.filter((c) => c.table === 'webshop_orders')).toEqual([])
  })

  it('returns 409 INVOICE_CANCEL_RACE when the draft is finalized concurrently', async () => {
    mockServiceClient.mockReturnValue(
      makeFlexibleSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        invoices: [
          { data: DRAFT_INVOICE, error: null }, // fetch: unnumbered draft
          { data: [], error: null }, // delete matched 0 rows: finalized meanwhile
        ],
      }),
    )

    const res = await deleteInvoice(makeDeleteRequest(), detailParams(COMPANY_ID, INVOICE_ID))

    expect(res.status).toBe(409)
    const body = await res.json()
    expect(body.error.code).toBe('INVOICE_CANCEL_RACE')
  })

  it('dry-run previews the outcome without writing', async () => {
    const captures: Capture[] = []
    mockServiceClient.mockReturnValue(
      makeFlexibleSupabase(
        {
          company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
          invoices: { data: { ...DRAFT_INVOICE, invoice_number: '2026-0042' }, error: null },
        },
        captures,
      ),
    )

    const res = await deleteInvoice(
      makeDeleteRequest({ dryRun: true }),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(200)
    expect(res.headers.get('X-Dry-Run')).toBe('true')
    const body = await res.json()
    expect(body.data.dry_run).toBe(true)
    expect(body.data.preview).toEqual({ cancelled: true, invoice_number: '2026-0042' })
    expect(captures.filter((c) => c.table === 'invoices')).toEqual([])
  })

  it('returns 409 INVOICE_UPDATE_NOT_DRAFT for an accepted quote: a recorded decision is not editable', async () => {
    mockServiceClient.mockReturnValue(
      makeFlexibleSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        invoices: {
          data: {
            ...DRAFT_INVOICE,
            invoice_number: 'OF-003',
            document_type: 'quote',
            valid_until: '2026-07-31',
            quote_status: 'accepted',
          },
          error: null,
        },
      }),
    )

    const res = await patchInvoice(
      makePatchRequest({ items: NEW_ITEMS }),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(409)
    const body = await res.json()
    expect(body.error.code).toBe('INVOICE_UPDATE_NOT_DRAFT')
    expect(body.error.details.quote_status).toBe('accepted')
  })
})

// ──────────────────────────────────────────────────────────────────
// Per-invoice VAT treatment on a draft (#2906)
// ──────────────────────────────────────────────────────────────────

describe('PATCH /api/v1/companies/:companyId/invoices/:id: per-invoice VAT treatment (#2906)', () => {
  const SWEDISH_BUYER = {
    id: CUSTOMER_ID,
    customer_type: 'swedish_business',
    vat_number: 'SE556677889901',
    vat_number_validated: true,
    country: 'SE',
  }
  // What the draft's lines look like when read back for a header-only rebuild.
  const storedLine = (vatRate: number) => ({
    line_type: 'product',
    description: 'Pallställ',
    quantity: 2,
    unit: 'st',
    unit_price: 5000,
    discount_percent: 0,
    vat_rate: vatRate,
    article_id: null,
    revenue_account: null,
    sales_order_item_id: null,
    deduction_type: null,
    labor_hours: null,
    work_type: null,
    housing_designation: null,
    apartment_number: null,
    brf_org_number: null,
    accrual_period_start: null,
    accrual_period_end: null,
    accrual_balance_account: null,
    dimensions: {},
  })

  it('re-decides the current lines when only vat_treatment + delivery_country are sent (dry run)', async () => {
    mockServiceClient.mockReturnValue(
      makeFlexibleSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        invoices: [
          { data: { ...DRAFT_INVOICE, vat_amount: 0, total: 10000, invoice_marking: 'PO-77' }, error: null }, // pre-flight
          { data: INTERNAL_COLUMNS, error: null }, // internal-only columns
        ],
        invoice_items: { data: [storedLine(0)], error: null },
        customers: { data: SWEDISH_BUYER, error: null },
        company_settings: { data: { vat_registered: true }, error: null },
      }),
    )

    const res = await patchInvoice(
      makePatchRequest({ vat_treatment: 'export', delivery_country: 'no' }, { dryRun: true }),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.preview).toMatchObject({
      vat_treatment: 'export',
      moms_ruta: '36',
      vat_treatment_override: 'export',
      delivery_country: 'NO',
      subtotal: 10000,
      vat_amount: 0,
      total: 10000,
      // A header the caller did not send survives the rebuild.
      invoice_marking: 'PO-77',
    })
    expect(body.data.preview.items[0]).toMatchObject({ vat_rate: 0, vat_amount: 0 })
    expect(body.meta.warnings).toBeUndefined()
  })

  it('refuses to turn a draft whose lines carry 25 % into a goods export without new lines', async () => {
    mockServiceClient.mockReturnValue(
      makeFlexibleSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        invoices: [
          { data: DRAFT_INVOICE, error: null },
          { data: INTERNAL_COLUMNS, error: null },
        ],
        invoice_items: { data: [storedLine(25)], error: null },
        customers: { data: SWEDISH_BUYER, error: null },
        company_settings: { data: { vat_registered: true }, error: null },
      }),
    )

    const res = await patchInvoice(
      makePatchRequest({ vat_treatment: 'export', delivery_country: 'NO' }),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('INVOICE_CREATE_VAT_RULE_VIOLATION')
    expect(body.error.details).toMatchObject({ attempted_rate: 25, allowed_rates: [0] })
  })

  it('refuses an export to an EU country (400 INVOICE_VAT_TREATMENT_DELIVERY_COUNTRY_MISMATCH)', async () => {
    const captures: Capture[] = []
    mockServiceClient.mockReturnValue(
      makeFlexibleSupabase(
        {
          company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
          invoices: [
            { data: DRAFT_INVOICE, error: null },
            { data: INTERNAL_COLUMNS, error: null },
          ],
          invoice_items: { data: [storedLine(0)], error: null },
          customers: { data: SWEDISH_BUYER, error: null },
          company_settings: { data: { vat_registered: true }, error: null },
        },
        captures,
      ),
    )

    const res = await patchInvoice(
      makePatchRequest({ vat_treatment: 'export', delivery_country: 'DE' }),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('INVOICE_VAT_TREATMENT_DELIVERY_COUNTRY_MISMATCH')
    expect(body.error.details).toMatchObject({ vat_treatment: 'export', delivery_country: 'DE', required: 'outside_eu' })
    expect(captures.filter((c) => c.op !== 'delete' && c.table === 'invoices')).toEqual([])
  })

  it('rejects a delivery_country that is not an ISO alpha-2 code (400 VALIDATION_ERROR)', async () => {
    mockServiceClient.mockReturnValue(
      makeFlexibleSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      }),
    )

    const res = await patchInvoice(
      makePatchRequest({ vat_treatment: 'export', delivery_country: 'Norway' }),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(400)
    expect((await res.json()).error.code).toBe('VALIDATION_ERROR')
  })

  it('returns 404 for an invoice outside the company', async () => {
    mockServiceClient.mockReturnValue(
      makeFlexibleSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        invoices: { data: null, error: null },
      }),
    )

    const res = await patchInvoice(
      makePatchRequest({ vat_treatment: 'export', delivery_country: 'NO' }),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(404)
  })

  it('keeps a stated export when a later edit replaces only the items', async () => {
    const captures: Capture[] = []
    mockServiceClient.mockReturnValue(
      makeFlexibleSupabase(
        {
          company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
          invoices: [
            { data: DRAFT_INVOICE, error: null }, // pre-flight
            { data: { ...INTERNAL_COLUMNS, vat_treatment_override: 'export', delivery_country: 'NO' }, error: null },
            { data: DRAFT_INVOICE, error: null }, // update
            { data: { ...DRAFT_INVOICE, items: [] }, error: null }, // refetch with items
          ],
          customers: { data: SWEDISH_BUYER, error: null },
          company_settings: { data: { vat_registered: true }, error: null },
          invoice_items: { data: [], error: null },
        },
        captures,
      ),
    )

    const res = await patchInvoice(
      makePatchRequest({ items: ITEMS_WITHOUT_RATE }),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(200)
    const invoiceUpdate = captures.find((c) => c.table === 'invoices' && c.op === 'update')?.payload
    expect(invoiceUpdate).toMatchObject({
      vat_treatment: 'export',
      moms_ruta: '36',
      vat_amount: 0,
      vat_treatment_override: 'export',
      delivery_country: 'NO',
    })
    const itemInsert = captures.find((c) => c.table === 'invoice_items' && c.op === 'insert')?.payload as Array<{
      vat_rate: number
    }>
    expect(itemInsert[0].vat_rate).toBe(0)
  })
})

describe('/api/v1/companies/:companyId/invoices/:id: buyers who share the skattereduktion', () => {
  const buyer = (id: string, name: string, number: string, share_bp: number) => ({
    id,
    name,
    personnummer_encrypted: encryptPersonnummer(number),
    personnummer_last4: number.slice(-4),
    share_bp,
  })
  const BUYERS = [
    buyer('11111111-1111-4111-8111-111111111111', 'Kim', '199001012385', 6000),
    buyer('22222222-2222-4222-8222-222222222222', 'Alex', '199604102393', 4000),
  ]
  const shown = [
    expect.objectContaining({ name: 'Kim', personnummer_last4: '2385', share_percent: 60 }),
    expect.objectContaining({ name: 'Alex', personnummer_last4: '2393', share_percent: 40 }),
  ]
  const member = { data: { company_id: COMPANY_ID, role: 'owner' }, error: null }

  it('GET answers them with their kronor, and leaves the field out for one buyer', async () => {
    mockValidate.mockResolvedValue({
      userId: USER_ID,
      companyId: COMPANY_ID,
      apiKeyId: 'ak_1',
      apiKeyName: 'CI key',
      scopes: ['invoices:read'],
      mode: 'live',
    })
    const row = { ...DRAFT_INVOICE, deduction_total: 3750, deduction_personnummer_last4: null, ore_rounding: false }
    mockServiceClient.mockReturnValue(
      makeFlexibleSupabase({
        company_members: member,
        invoices: [{ data: row, error: null }, { data: { deduction_buyers: BUYERS }, error: null }],
        invoice_items: {
          data: [{ line_type: 'product', deduction_type: 'rot', work_type: 'BYGG', line_total: 10000, vat_amount: 2500, deduction_amount: 3750 }],
          error: null,
        },
      }),
    )
    const res = await getInvoice(makeGetRequest(), detailParams(COMPANY_ID, INVOICE_ID))
    const text = await res.text()
    expect(res.status).toBe(200)
    expect(JSON.parse(text).data.deduction_buyers).toEqual(shown)
    expect(JSON.parse(text).data.deduction_buyers.map((b: { amount: number }) => b.amount)).toEqual([2250, 1500])
    expect(text).not.toContain('encrypted')

    mockServiceClient.mockReturnValue(
      makeFlexibleSupabase({
        company_members: member,
        invoices: { data: { ...row, deduction_personnummer_last4: '2385' }, error: null },
      }),
    )
    const single = await getInvoice(makeGetRequest(), detailParams(COMPANY_ID, INVOICE_ID))
    expect((await single.json()).data).not.toHaveProperty('deduction_buyers')
  })

  it('PATCH keeps them when the lines change, split on the new lines', async () => {
    mockServiceClient.mockReturnValue(
      makeFlexibleSupabase({
        company_members: member,
        invoices: [
          { data: DRAFT_INVOICE, error: null },
          { data: { ...INTERNAL_COLUMNS, deduction_total: 3750 }, error: null },
          { data: { deduction_buyers: BUYERS }, error: null },
        ],
        customers: { data: { id: CUSTOMER_ID, customer_type: 'individual', country: 'SE', personal_number: null }, error: null },
        company_settings: { data: { vat_registered: true }, error: null },
      }),
    )
    const res = await patchInvoice(
      makePatchRequest(
        {
          items: [
            { description: 'Takarbete', quantity: 5, unit: 'tim', unit_price: 1000, vat_rate: 25, deduction_type: 'rot', labor_hours: 5, work_type: 'BYGG', housing_designation: 'Almgren 1:23' },
          ],
        },
        { dryRun: true },
      ),
      detailParams(COMPANY_ID, INVOICE_ID),
    )
    const text = await res.text()
    expect(res.status).toBe(200)
    const { preview } = JSON.parse(text).data
    expect(preview.deduction_buyers).toEqual(shown)
    expect(preview.deduction_buyers.map((b: { amount: number }) => b.amount)).toEqual([1125, 750])
    expect(text).not.toContain('encrypted')
  })
})

describe('/api/v1/companies/:companyId/invoices/:id: a lower ROT than the lines give', () => {
  const ROW = {
    line_type: 'product',
    description: 'Takarbete',
    quantity: 10,
    unit: 'tim',
    unit_price: 1000,
    line_total: 10000,
    vat_rate: 25,
    vat_amount: 2500,
    deduction_type: 'rot',
    deduction_amount: 1200,
    labor_hours: 10,
    work_type: 'BYGG',
    housing_designation: 'Almgren 1:23',
  }
  const { line_type: _type, line_total: _net, vat_amount: _vat, deduction_amount: _own, ...ITEM } = ROW

  /** Dry-runs `body` on a draft whose one ROT line carries 1 200 kr of its 3 750. */
  async function patchDraft(body: unknown) {
    mockServiceClient.mockReturnValue(
      makeFlexibleSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        invoices: [
          { data: DRAFT_INVOICE, error: null },
          {
            data: {
              ...INTERNAL_COLUMNS,
              deduction_total: 1200,
              deduction_personnummer_encrypted: encryptPersonnummer('199001012385'),
              deduction_personnummer_last4: '2385',
            },
            error: null,
          },
          { data: { deduction_own_amount: 1200 }, error: null },
        ],
        invoice_items: { data: [ROW], error: null },
        customers: { data: { id: CUSTOMER_ID, customer_type: 'individual', country: 'SE', personal_number: null }, error: null },
        company_settings: { data: { vat_registered: true }, error: null },
      }),
    )
    const res = await patchInvoice(makePatchRequest(body, { dryRun: true }), detailParams(COMPANY_ID, INVOICE_ID))
    return { status: res.status, body: await res.json() }
  }

  it('is set on its own: the draft keeps its lines', async () => {
    const { status, body } = await patchDraft({ deduction_amount: 900 })
    expect(status).toBe(200)
    expect(body.data.preview).toMatchObject({ deduction_total: 900, total: 12500 })
  })

  it('is kept when only the lines change, and null is the full deduction', async () => {
    const kept = await patchDraft({ items: [{ ...ITEM, quantity: 5 }] })
    expect(kept.body.data.preview).toMatchObject({ deduction_total: 1200, total: 6250 })
    const full = await patchDraft({ deduction_amount: null })
    expect(full.body.data.preview.deduction_total).toBe(3750)
  })

  it('returns 400 when the new lines give less, and for an amount that is not whole kronor', async () => {
    const { status, body } = await patchDraft({ items: [{ ...ITEM, quantity: 1 }] })
    expect(status).toBe(400)
    expect(body.error.code).toBe('INVOICE_CREATE_ROT_RUT_VALIDATION')
    expect((await patchDraft({ deduction_amount: 0 })).body.error.code).toBe('VALIDATION_ERROR')
  })
})
