/**
 * Integration tests for GET /api/v1/companies/:companyId/customers and
 * /api/v1/companies/:companyId/customers/:id.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

beforeAll(() => {
  // Belt-and-braces: ensure we never reach a real DB from this test suite.
  // Supabase clients are mocked, but if a future test refactor accidentally
  // bypassed the mock, this assertion fails the run rather than silently
  // touching production. (Compliance: ISO 27001:2022 A.8.33: test data
  // separation.)
  if (process.env.NODE_ENV !== 'test') {
    throw new Error(
      `customers route tests require NODE_ENV=test (got ${process.env.NODE_ENV ?? 'undefined'})`,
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

// Mock VIES validation so customer-write tests never make a real network
// call. Tests can override per-case via mockResolvedValueOnce.
vi.mock('@/lib/vat/vies-client', () => ({
  validateVatNumber: vi.fn().mockResolvedValue({ valid: false }),
}))

import { validateApiKey, createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { decryptPersonnummer } from '@/lib/salary/personnummer'
import { GET as listCustomers, POST as createCustomer } from '../route'
import { CUSTOMER_RECORD_COLUMNS } from '@/lib/customers/customer-record'
import {
  GET as getCustomer,
  PATCH as updateCustomer,
  DELETE as deleteCustomer,
} from '../[id]/route'

const mockValidate = validateApiKey as ReturnType<typeof vi.fn>
const mockServiceClient = createServiceClientNoCookies as ReturnType<typeof vi.fn>

function makeFlexibleSupabase(byTable: Record<string, { data?: unknown; error?: unknown }>) {
  // Records insert/update payloads and .select() projection strings so
  // tests can assert what the route writes and which columns it fetches.
  const captured: {
    insert: unknown[]
    update: unknown[]
    selects: Record<string, string[]>
    filters: Record<string, unknown[][]>
  } = { insert: [], update: [], selects: {}, filters: {} }
  const buildChain = (table: string): unknown => {
    const handler: ProxyHandler<object> = {
      get(_target, prop) {
        if (prop === 'then') {
          return (resolve: (v: unknown) => void) =>
            resolve(byTable[table] ?? { data: null, error: null })
        }
        return (...args: unknown[]) => {
          if (prop === 'insert') captured.insert.push(args[0])
          if (prop === 'update') captured.update.push(args[0])
          if (prop === 'select' && typeof args[0] === 'string') {
            ;(captured.selects[table] ??= []).push(args[0])
          }
          ;(captured.filters[table] ??= []).push([prop, ...args])
          return buildChain(table)
        }
      },
    }
    return new Proxy({}, handler)
  }
  return { from: vi.fn((table: string) => buildChain(table)), captured }
}

const COMPANY_ID = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
const CUSTOMER_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const USER_ID = 'user-1'

function makeRequest(url: string, init?: RequestInit): Request {
  return new Request(url, {
    ...init,
    headers: { Authorization: 'Bearer test-fixture-not-a-real-key', ...(init?.headers ?? {}) },
  })
}

function companyParams(companyId: string) {
  return { params: Promise.resolve({ companyId }) }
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
    scopes: ['customers:read'],
    mode: 'live',
  })
})

// Deliberately fake org_number / vat_number: cannot be confused with real
// Bolagsverket-registered entities and cannot pass VIES validation. The
// 'TEST-' prefix makes it obvious to log scrapers and secret scanners that
// these are test fixtures.
const SAMPLE_CUSTOMER = {
  id: CUSTOMER_ID,
  name: 'Acme AB',
  customer_type: 'swedish_business',
  email: 'a@acme.test',
  phone: null,
  address_line1: null,
  address_line2: null,
  postal_code: null,
  city: null,
  country: 'Sweden',
  org_number: 'TEST-0000-0001',
  vat_number: 'SETEST00000001',
  vat_number_validated: true,
  vat_number_validated_at: '2025-04-12T09:00:00Z',
  default_payment_terms: 30,
  notes: null,
  archived_at: null,
  created_at: '2025-04-12T08:30:00Z',
  updated_at: '2026-04-30T11:22:09Z',
}

describe('GET /api/v1/companies/:companyId/customers', () => {
  it('returns a paginated customer list, excluding archived rows by default', async () => {
    mockServiceClient.mockReturnValue(
      makeFlexibleSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        customers: { data: [SAMPLE_CUSTOMER], error: null },
      }),
    )

    const res = await listCustomers(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/customers`),
      companyParams(COMPANY_ID),
    )

    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data).toHaveLength(1)
    expect(body.data[0].name).toBe('Acme AB')
    expect(body.data[0].org_number).toBe('TEST-0000-0001')
  })

  it('masks org_number and vat_number in the list response for individual customer_types', async () => {
    const individual = {
      ...SAMPLE_CUSTOMER,
      id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
      customer_type: 'individual',
      org_number: '195512319876', // would be a personnummer in real life
      vat_number: null,
    }
    const business = {
      ...SAMPLE_CUSTOMER,
      customer_type: 'swedish_business',
    }
    mockServiceClient.mockReturnValue(
      makeFlexibleSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        customers: { data: [individual, business], error: null },
      }),
    )

    const res = await listCustomers(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/customers`),
      companyParams(COMPANY_ID),
    )

    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data).toHaveLength(2)
    // Individual: org_number & vat_number masked to null in the list.
    const individualRow = body.data.find((c: { customer_type: string }) => c.customer_type === 'individual')
    expect(individualRow.org_number).toBeNull()
    expect(individualRow.vat_number).toBeNull()
    // Business: Bolagsverket-public org_number remains visible.
    const businessRow = body.data.find((c: { customer_type: string }) => c.customer_type === 'swedish_business')
    expect(businessRow.org_number).toBe('TEST-0000-0001')
    expect(businessRow.vat_number).toBe('SETEST00000001')
  })

  // #2367: an enskild firma's org_number IS its owner's personnummer, so the
  // list masks it on the same GDPR art. 5.1 c grounds as an individual's,
  // even though the row is customer_type='swedish_business'.
  it('masks org_number and vat_number for a sole trader stored as swedish_business', async () => {
    const soleTrader = {
      ...SAMPLE_CUSTOMER,
      id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      name: 'Bertil Bengtsson Bygg',
      customer_type: 'swedish_business',
      org_number: '195512319876', // synthetic personnummer-shaped org number
      vat_number: 'SE195512319601',
    }
    const business = { ...SAMPLE_CUSTOMER, customer_type: 'swedish_business' }
    mockServiceClient.mockReturnValue(
      makeFlexibleSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        customers: { data: [soleTrader, business], error: null },
      }),
    )

    const res = await listCustomers(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/customers`),
      companyParams(COMPANY_ID),
    )

    expect(res.status).toBe(200)
    const body = await res.json()
    const soleTraderRow = body.data.find((c: { id: string }) => c.id === soleTrader.id)
    expect(soleTraderRow.org_number).toBeNull()
    expect(soleTraderRow.vat_number).toBeNull()
    const legalEntityRow = body.data.find((c: { id: string }) => c.id === SAMPLE_CUSTOMER.id)
    expect(legalEntityRow.org_number).toBe('TEST-0000-0001')
  })

  // #95: rows filed as a foreign business before the write paths refused a
  // personnummer there still hold one; the list masks it whatever the type.
  it('masks a personnummer-shaped org_number on a legacy foreign-business row', async () => {
    const legacy = {
      ...SAMPLE_CUSTOMER,
      id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
      customer_type: 'non_eu_business',
      org_number: '195512319876', // synthetic personnummer-shaped value
    }
    mockServiceClient.mockReturnValue(
      makeFlexibleSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        customers: { data: [legacy], error: null },
      }),
    )

    const res = await listCustomers(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/customers`),
      companyParams(COMPANY_ID),
    )

    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data[0].org_number).toBeNull()
  })

  it('accepts include_archived=true', async () => {
    const archived = { ...SAMPLE_CUSTOMER, archived_at: '2026-01-01T00:00:00Z' }
    mockServiceClient.mockReturnValue(
      makeFlexibleSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        customers: { data: [SAMPLE_CUSTOMER, archived], error: null },
      }),
    )

    const res = await listCustomers(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/customers?include_archived=true`),
      companyParams(COMPANY_ID),
    )

    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data).toHaveLength(2)
  })

  it('rejects an invalid customer_type filter', async () => {
    mockServiceClient.mockReturnValue(
      makeFlexibleSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      }),
    )

    const res = await listCustomers(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/customers?customer_type=alien`),
      companyParams(COMPANY_ID),
    )

    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('VALIDATION_ERROR')
  })

  it('emits a next_cursor when the page is full', async () => {
    mockServiceClient.mockReturnValue(
      makeFlexibleSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        customers: {
          data: [
            SAMPLE_CUSTOMER,
            { ...SAMPLE_CUSTOMER, id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' },
          ],
          error: null,
        },
      }),
    )

    const res = await listCustomers(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/customers?limit=1`),
      companyParams(COMPANY_ID),
    )

    const body = await res.json()
    expect(body.data).toHaveLength(1)
    expect(body.meta.next_cursor).toBeTruthy()
  })
})

describe('GET /api/v1/companies/:companyId/customers/:id', () => {
  it('returns the customer record', async () => {
    const supabaseMock = makeFlexibleSupabase({
      company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      customers: { data: SAMPLE_CUSTOMER, error: null },
    })
    mockServiceClient.mockReturnValue(supabaseMock)

    const res = await getCustomer(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/customers/${CUSTOMER_ID}`),
      detailParams(COMPANY_ID, CUSTOMER_ID),
    )

    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.id).toBe(CUSTOMER_ID)
    expect(body.data.name).toBe('Acme AB')
    // Default response MUST NOT include the invoices expansion.
    expect(body.data.invoices).toBeUndefined()
    // The projection is the shared record, the one MCP's
    // gnubok_get_customer reads (crm#1061): language and notes included.
    expect(supabaseMock.captured.selects.customers).toEqual([CUSTOMER_RECORD_COLUMNS])
    expect(CUSTOMER_RECORD_COLUMNS).toContain('language')
    expect(CUSTOMER_RECORD_COLUMNS).toContain('notes')
  })

  it('soft-degrades and signals partial_expansions when the invoices subquery fails', async () => {
    // Custom mock: customers succeeds, invoices subquery returns an error.
    const supabaseMock = {
      from: vi.fn((table: string) => {
        const result =
          table === 'company_members'
            ? { data: { company_id: COMPANY_ID, role: 'owner' }, error: null }
            : table === 'customers'
              ? { data: SAMPLE_CUSTOMER, error: null }
              : table === 'invoices'
                ? { data: null, error: { code: '42501', message: 'permission denied for table invoices' } }
                : { data: null, error: null }
        const handler: ProxyHandler<object> = {
          get(_t, prop) {
            if (prop === 'then') {
              return (resolve: (v: unknown) => void) => resolve(result)
            }
            return (..._args: unknown[]) => new Proxy({}, handler)
          },
        }
        return new Proxy({}, handler)
      }),
    }
    mockServiceClient.mockReturnValue(supabaseMock)

    const res = await getCustomer(
      makeRequest(
        `https://x.test/api/v1/companies/${COMPANY_ID}/customers/${CUSTOMER_ID}?expand=invoices`,
      ),
      detailParams(COMPANY_ID, CUSTOMER_ID),
    )

    expect(res.status).toBe(200)
    const body = await res.json()
    // Primary resource still returns.
    expect(body.data.id).toBe(CUSTOMER_ID)
    // Failed expansion falls back to an empty array …
    expect(body.data.invoices).toEqual([])
    // … and the caller is signalled via meta so they can detect the
    // degraded response without re-parsing the body.
    expect(body.meta.partial_expansions).toEqual(['invoices'])
  })

  it('embeds open invoices when ?expand=invoices is requested', async () => {
    const openInvoice = {
      id: 'inv-open-1',
      invoice_number: '2026-0001',
      invoice_date: '2026-04-01',
      due_date: '2026-04-30',
      status: 'sent',
      currency: 'SEK',
      total: 5000,
      remaining_amount: 5000,
    }
    mockServiceClient.mockReturnValue(
      makeFlexibleSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        customers: { data: SAMPLE_CUSTOMER, error: null },
        invoices: { data: [openInvoice], error: null },
      }),
    )

    const res = await getCustomer(
      makeRequest(
        `https://x.test/api/v1/companies/${COMPANY_ID}/customers/${CUSTOMER_ID}?expand=invoices`,
      ),
      detailParams(COMPANY_ID, CUSTOMER_ID),
    )

    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.invoices).toHaveLength(1)
    expect(body.data.invoices[0].id).toBe('inv-open-1')
    // Successful expansion MUST NOT set the partial flag.
    expect(body.meta.partial_expansions).toBeUndefined()
  })

  // A sent credit note carries status 'sent' and nothing remaining: it read as
  // an open invoice here, where the other readers of what is owed left it out.
  it('reads the open invoices through the one owed filter', async () => {
    const supabase = makeFlexibleSupabase({
      company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      customers: { data: SAMPLE_CUSTOMER, error: null },
      invoices: { data: [], error: null },
    })
    mockServiceClient.mockReturnValue(supabase)

    const res = await getCustomer(
      makeRequest(
        `https://x.test/api/v1/companies/${COMPANY_ID}/customers/${CUSTOMER_ID}?expand=invoices`,
      ),
      detailParams(COMPANY_ID, CUSTOMER_ID),
    )

    expect(res.status).toBe(200)
    expect(supabase.captured.filters.invoices).toEqual(
      expect.arrayContaining([
        ['in', 'status', ['sent', 'overdue', 'partially_paid']],
        ['eq', 'document_type', 'invoice'],
        ['is', 'credited_invoice_id', null],
        ['gte', 'total', 0],
        ['gt', 'remaining_amount', 0],
      ]),
    )
  })

  // crm#1568: the open invoices carried the exact total only, so an
  // integration read 3116,25 kr where the invoice asks for 3116 kr.
  it('embeds what each open invoice asks for, as the invoice endpoints report it', async () => {
    const supabase = makeFlexibleSupabase({
      company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      customers: { data: SAMPLE_CUSTOMER, error: null },
      company_settings: { data: { ore_rounding: true }, error: null },
      invoices: {
        data: [
          { id: 'inv-up', invoice_number: 'F-1001', invoice_date: '2026-10-31', due_date: '2026-11-30', status: 'sent', currency: 'SEK', total: 4312.5, remaining_amount: 4312.5, ore_rounding: true, deduction_total: 0, credited_invoice_id: null },
          { id: 'inv-null', invoice_number: 'F-0900', invoice_date: '2026-03-31', due_date: '2026-04-30', status: 'sent', currency: 'SEK', total: 3116.25, remaining_amount: 3116.25, ore_rounding: null, deduction_total: 0, credited_invoice_id: null },
        ],
        error: null,
      },
    })
    mockServiceClient.mockReturnValue(supabase)

    const res = await getCustomer(
      makeRequest(
        `https://x.test/api/v1/companies/${COMPANY_ID}/customers/${CUSTOMER_ID}?expand=invoices`,
      ),
      detailParams(COMPANY_ID, CUSTOMER_ID),
    )

    expect(res.status).toBe(200)
    const body = await res.json()
    expect(supabase.captured.selects.invoices?.[0]).toContain('ore_rounding')
    expect(body.data.invoices[0]).toMatchObject({ total: 4312.5, amount_to_pay: 4313, ore_rounding_amount: 0.5, remaining_amount: 4312.5 })
    // A row without its own choice follows the company setting.
    expect(body.data.invoices[1]).toMatchObject({ total: 3116.25, amount_to_pay: 3116, ore_rounding_amount: -0.25 })
    // The columns the figures are derived from are not part of the shape.
    expect(body.data.invoices[0]).not.toHaveProperty('ore_rounding')
    expect(body.data.invoices[0]).not.toHaveProperty('deduction_total')
    expect(body.meta.partial_expansions).toBeUndefined()
  })

  // Overdue is derived, never stored (lib/invoices/overdue.ts): the expansion
  // returned the stored status, so an invoice v1 /invoices reported as overdue
  // read sent here.
  it('reports each open invoice with the status the invoice endpoints report', async () => {
    const open = { invoice_date: '2020-01-01', currency: 'SEK', total: 1000, remaining_amount: 1000, ore_rounding: false, deduction_total: 0, credited_invoice_id: null }
    mockServiceClient.mockReturnValue(
      makeFlexibleSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        customers: { data: SAMPLE_CUSTOMER, error: null },
        invoices: {
          data: [
            { ...open, id: 'inv-past-due', invoice_number: 'F-1', due_date: '2020-01-31', status: 'sent' },
            { ...open, id: 'inv-not-due', invoice_number: 'F-2', due_date: '2999-12-31', status: 'sent' },
            { ...open, id: 'inv-moved', invoice_number: 'F-3', due_date: '2999-12-31', status: 'overdue' },
            { ...open, id: 'inv-partly', invoice_number: 'F-4', due_date: '2020-01-31', status: 'partially_paid', remaining_amount: 400 },
          ],
          error: null,
        },
      }),
    )

    const res = await getCustomer(
      makeRequest(
        `https://x.test/api/v1/companies/${COMPANY_ID}/customers/${CUSTOMER_ID}?expand=invoices`,
      ),
      detailParams(COMPANY_ID, CUSTOMER_ID),
    )

    expect(res.status).toBe(200)
    const body = await res.json()
    const statusOf = Object.fromEntries(
      (body.data.invoices as Array<{ id: string; status: string }>).map((invoice) => [invoice.id, invoice.status]),
    )
    expect(statusOf).toEqual({
      // Stored as sent, past due with money left: overdue, as v1 /invoices says.
      'inv-past-due': 'overdue',
      'inv-not-due': 'sent',
      // A stored overdue whose due date moved is no longer overdue.
      'inv-moved': 'sent',
      // Partly paid stays partly paid, overdue or not.
      'inv-partly': 'partially_paid',
    })
    // The response shape is unchanged.
    expect(Object.keys(body.data.invoices[0]).sort()).toEqual(
      ['amount_to_pay', 'currency', 'due_date', 'id', 'invoice_date', 'invoice_number', 'ore_rounding_amount', 'remaining_amount', 'status', 'total'],
    )
    expect(body.meta.partial_expansions).toBeUndefined()
  })

  it('degrades the expansion, never a guessed figure, when the company setting cannot be read', async () => {
    mockServiceClient.mockReturnValue(
      makeFlexibleSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        customers: { data: SAMPLE_CUSTOMER, error: null },
        company_settings: { data: null, error: { message: 'permission denied' } },
        invoices: {
          data: [{ id: 'inv-null', invoice_number: 'F-0900', invoice_date: '2026-03-31', due_date: '2026-04-30', status: 'sent', currency: 'SEK', total: 3116.25, remaining_amount: 3116.25, ore_rounding: null, deduction_total: 0, credited_invoice_id: null }],
          error: null,
        },
      }),
    )

    const res = await getCustomer(
      makeRequest(
        `https://x.test/api/v1/companies/${COMPANY_ID}/customers/${CUSTOMER_ID}?expand=invoices`,
      ),
      detailParams(COMPANY_ID, CUSTOMER_ID),
    )

    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.invoices).toEqual([])
    expect(body.meta.partial_expansions).toEqual(['invoices'])
  })

  it('returns 404 when the customer does not exist for the company', async () => {
    mockServiceClient.mockReturnValue(
      makeFlexibleSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        customers: { data: null, error: null },
      }),
    )

    const res = await getCustomer(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/customers/${CUSTOMER_ID}`),
      detailParams(COMPANY_ID, CUSTOMER_ID),
    )

    expect(res.status).toBe(404)
    const body = await res.json()
    expect(body.error.code).toBe('NOT_FOUND')
  })

  it('returns 400 VALIDATION_ERROR when :id is not a UUID', async () => {
    mockServiceClient.mockReturnValue(
      makeFlexibleSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      }),
    )

    const res = await getCustomer(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/customers/not-a-uuid`),
      detailParams(COMPANY_ID, 'not-a-uuid'),
    )

    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('VALIDATION_ERROR')
    expect(body.error.details.field).toBe('id')
  })

  it('does not echo the queried id on 404 (enumeration hardening)', async () => {
    mockServiceClient.mockReturnValue(
      makeFlexibleSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        customers: { data: null, error: null },
      }),
    )

    const res = await getCustomer(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/customers/${CUSTOMER_ID}`),
      detailParams(COMPANY_ID, CUSTOMER_ID),
    )

    expect(res.status).toBe(404)
    const body = await res.json()
    expect(body.error.code).toBe('NOT_FOUND')
    expect(body.error.details).toEqual({ resource: 'customer' })
    expect(body.error.details.id).toBeUndefined()
  })
})

// ──────────────────────────────────────────────────────────────────
// POST /api/v1/companies/:companyId/customers
// ──────────────────────────────────────────────────────────────────

function withWriteScope() {
  mockValidate.mockResolvedValue({
    userId: USER_ID,
    companyId: COMPANY_ID,
    apiKeyId: 'ak_1',
    apiKeyName: 'CI key',
    scopes: ['customers:write'],
    mode: 'live',
  })
}

function makePostRequest(url: string, body: unknown, extraHeaders: Record<string, string> = {}): Request {
  return new Request(url, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer test-fixture-not-a-real-key',
      'Content-Type': 'application/json',
      'Idempotency-Key': 'abcd1234-1111-4abc-8def-1234567890ab',
      ...extraHeaders,
    },
    body: JSON.stringify(body),
  })
}

function makePatchRequest(url: string, body: unknown, extraHeaders: Record<string, string> = {}): Request {
  return new Request(url, {
    method: 'PATCH',
    headers: {
      Authorization: 'Bearer test-fixture-not-a-real-key',
      'Content-Type': 'application/json',
      'Idempotency-Key': 'abcd1234-2222-4abc-8def-1234567890ab',
      ...extraHeaders,
    },
    body: JSON.stringify(body),
  })
}

function makeDeleteRequest(url: string, extraHeaders: Record<string, string> = {}): Request {
  return new Request(url, {
    method: 'DELETE',
    headers: {
      Authorization: 'Bearer test-fixture-not-a-real-key',
      'Idempotency-Key': 'abcd1234-3333-4abc-8def-1234567890ab',
      ...extraHeaders,
    },
  })
}

describe('POST /api/v1/companies/:companyId/customers', () => {
  it('creates a customer and returns 201 with the new record', async () => {
    withWriteScope()
    mockServiceClient.mockReturnValue(
      makeFlexibleSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        customers: { data: { ...SAMPLE_CUSTOMER, name: 'New Co AB' }, error: null },
      }),
    )

    const res = await createCustomer(
      makePostRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/customers`, {
        name: 'New Co AB',
        customer_type: 'swedish_business',
        email: 'a@newco.test',
      }),
      companyParams(COMPANY_ID),
    )

    expect(res.status).toBe(201)
    const body = await res.json()
    expect(body.data.name).toBe('New Co AB')
  })

  it('rejects requests without an Idempotency-Key header', async () => {
    withWriteScope()
    mockServiceClient.mockReturnValue(
      makeFlexibleSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      }),
    )

    const req = new Request(`https://x.test/api/v1/companies/${COMPANY_ID}/customers`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-fixture-not-a-real-key',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ name: 'X', customer_type: 'swedish_business' }),
    })

    const res = await createCustomer(req, companyParams(COMPANY_ID))
    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('VALIDATION_ERROR')
  })

  it('returns 400 when body is missing required fields', async () => {
    withWriteScope()
    mockServiceClient.mockReturnValue(
      makeFlexibleSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      }),
    )

    const res = await createCustomer(
      makePostRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/customers`, {
        email: 'no@name.test',
      }),
      companyParams(COMPANY_ID),
    )

    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('VALIDATION_ERROR')
  })

  it('returns 409 on duplicate org_number', async () => {
    withWriteScope()
    mockServiceClient.mockReturnValue(
      makeFlexibleSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        customers: { data: null, error: { code: '23505', message: 'duplicate key' } },
      }),
    )

    const res = await createCustomer(
      makePostRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/customers`, {
        name: 'Dupe AB',
        customer_type: 'swedish_business',
        org_number: 'TEST-0000-0001',
      }),
      companyParams(COMPANY_ID),
    )

    expect(res.status).toBe(409)
    const body = await res.json()
    expect(body.error.code).toBe('CUSTOMER_DUPLICATE_ORG_NUMBER')
  })

  it('dry-run returns 200 with X-Dry-Run header and preview shape; no insert', async () => {
    withWriteScope()
    const supabaseMock = makeFlexibleSupabase({
      company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
    })
    mockServiceClient.mockReturnValue(supabaseMock)

    const res = await createCustomer(
      makePostRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/customers?dry_run=true`, {
        name: 'Preview AB',
        customer_type: 'swedish_business',
        email: 'p@preview.test',
      }),
      companyParams(COMPANY_ID),
    )

    expect(res.status).toBe(200)
    expect(res.headers.get('X-Dry-Run')).toBe('true')
    const body = await res.json()
    expect(body.data.dry_run).toBe(true)
    expect(body.data.preview.name).toBe('Preview AB')
    expect(body.data.preview.id).toBeNull()
    expect(body.data.preview.created_at).toBeNull()
    // The `customers` table was never queried for an insert/select.
    const inserted = supabaseMock.from.mock.calls.some((c) => c[0] === 'customers')
    expect(inserted).toBe(false)
  })

  it('rejects keys without customers:write scope', async () => {
    mockValidate.mockResolvedValue({
      userId: USER_ID,
      companyId: COMPANY_ID,
      scopes: ['customers:read'],
      mode: 'live',
    })
    mockServiceClient.mockReturnValue(makeFlexibleSupabase({}))

    const res = await createCustomer(
      makePostRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/customers`, {
        name: 'X',
        customer_type: 'swedish_business',
      }),
      companyParams(COMPANY_ID),
    )

    expect(res.status).toBe(403)
    const body = await res.json()
    expect(body.error.code).toBe('INSUFFICIENT_SCOPE')
  })

  it('round-trips customer_number: persisted in the insert and selected back in the response', async () => {
    withWriteScope()
    const supabaseMock = makeFlexibleSupabase({
      company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      customers: { data: { ...SAMPLE_CUSTOMER, customer_number: '1001' }, error: null },
    })
    mockServiceClient.mockReturnValue(supabaseMock)

    const res = await createCustomer(
      makePostRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/customers`, {
        name: 'Acme AB',
        customer_type: 'swedish_business',
        customer_number: '1001',
      }),
      companyParams(COMPANY_ID),
    )

    expect(res.status).toBe(201)
    const body = await res.json()
    expect(body.data.customer_number).toBe('1001')
    // The insert payload carries the field (not silently dropped) …
    const insertPayload = supabaseMock.captured.insert[0] as { customer_number?: string | null }
    expect(insertPayload.customer_number).toBe('1001')
    // … and the response (the customer record) carries it back.
  })

  it('normalizes an empty customer_number to null on create', async () => {
    withWriteScope()
    const supabaseMock = makeFlexibleSupabase({
      company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      customers: { data: { ...SAMPLE_CUSTOMER, customer_number: null }, error: null },
    })
    mockServiceClient.mockReturnValue(supabaseMock)

    const res = await createCustomer(
      makePostRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/customers`, {
        name: 'Acme AB',
        customer_type: 'swedish_business',
        customer_number: '',
      }),
      companyParams(COMPANY_ID),
    )

    expect(res.status).toBe(201)
    const insertPayload = supabaseMock.captured.insert[0] as { customer_number?: string | null }
    expect(insertPayload.customer_number).toBeNull()
  })
})

// ──────────────────────────────────────────────────────────────────
// PATCH /api/v1/companies/:companyId/customers/:id
// ──────────────────────────────────────────────────────────────────

describe('PATCH /api/v1/companies/:companyId/customers/:id', () => {
  it('updates a customer and returns the new record', async () => {
    withWriteScope()
    mockServiceClient.mockReturnValue(
      makeFlexibleSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        customers: {
          data: { ...SAMPLE_CUSTOMER, default_payment_terms: 14 },
          error: null,
        },
      }),
    )

    const res = await updateCustomer(
      makePatchRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/customers/${CUSTOMER_ID}`, {
        default_payment_terms: 14,
      }),
      detailParams(COMPANY_ID, CUSTOMER_ID),
    )

    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.default_payment_terms).toBe(14)
  })

  it('rejects an empty body', async () => {
    withWriteScope()
    mockServiceClient.mockReturnValue(
      makeFlexibleSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      }),
    )

    const res = await updateCustomer(
      makePatchRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/customers/${CUSTOMER_ID}`, {}),
      detailParams(COMPANY_ID, CUSTOMER_ID),
    )

    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('VALIDATION_ERROR')
  })

  it('returns 400 VALIDATION_ERROR when :id is not a UUID', async () => {
    withWriteScope()
    mockServiceClient.mockReturnValue(
      makeFlexibleSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      }),
    )

    const res = await updateCustomer(
      makePatchRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/customers/not-a-uuid`, {
        name: 'X',
      }),
      detailParams(COMPANY_ID, 'not-a-uuid'),
    )

    expect(res.status).toBe(400)
  })

  it('dry-run merges the proposed changes with the current record', async () => {
    withWriteScope()
    mockServiceClient.mockReturnValue(
      makeFlexibleSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        customers: { data: SAMPLE_CUSTOMER, error: null },
      }),
    )

    const res = await updateCustomer(
      makePatchRequest(
        `https://x.test/api/v1/companies/${COMPANY_ID}/customers/${CUSTOMER_ID}?dry_run=true`,
        { default_payment_terms: 7 },
      ),
      detailParams(COMPANY_ID, CUSTOMER_ID),
    )

    expect(res.status).toBe(200)
    expect(res.headers.get('X-Dry-Run')).toBe('true')
    const body = await res.json()
    expect(body.data.dry_run).toBe(true)
    expect(body.data.preview.default_payment_terms).toBe(7)
    // Unchanged fields from the current record are preserved.
    expect(body.data.preview.name).toBe(SAMPLE_CUSTOMER.name)
  })

  it('returns 404 when the customer does not exist', async () => {
    withWriteScope()
    mockServiceClient.mockReturnValue(
      makeFlexibleSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        customers: { data: null, error: null },
      }),
    )

    const res = await updateCustomer(
      makePatchRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/customers/${CUSTOMER_ID}`, {
        name: 'New name',
      }),
      detailParams(COMPANY_ID, CUSTOMER_ID),
    )

    expect(res.status).toBe(404)
  })

  it('accepts archived_at: null for un-archive', async () => {
    withWriteScope()
    mockServiceClient.mockReturnValue(
      makeFlexibleSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        customers: { data: { ...SAMPLE_CUSTOMER, archived_at: null }, error: null },
      }),
    )

    const res = await updateCustomer(
      makePatchRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/customers/${CUSTOMER_ID}`, {
        archived_at: null,
      }),
      detailParams(COMPANY_ID, CUSTOMER_ID),
    )

    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.archived_at).toBeNull()
  })

  it('round-trips customer_number: persisted in the update and selected back in the response', async () => {
    withWriteScope()
    const supabaseMock = makeFlexibleSupabase({
      company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      customers: { data: { ...SAMPLE_CUSTOMER, customer_number: 'K-42' }, error: null },
    })
    mockServiceClient.mockReturnValue(supabaseMock)

    const res = await updateCustomer(
      makePatchRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/customers/${CUSTOMER_ID}`, {
        customer_number: 'K-42',
      }),
      detailParams(COMPANY_ID, CUSTOMER_ID),
    )

    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.customer_number).toBe('K-42')
    const updatePayload = supabaseMock.captured.update[0] as { customer_number?: string | null }
    expect(updatePayload.customer_number).toBe('K-42')
  })

  it('clears customer_number when an empty string is sent', async () => {
    withWriteScope()
    const supabaseMock = makeFlexibleSupabase({
      company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      customers: { data: { ...SAMPLE_CUSTOMER, customer_number: null }, error: null },
    })
    mockServiceClient.mockReturnValue(supabaseMock)

    const res = await updateCustomer(
      makePatchRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/customers/${CUSTOMER_ID}`, {
        customer_number: '',
      }),
      detailParams(COMPANY_ID, CUSTOMER_ID),
    )

    expect(res.status).toBe(200)
    const updatePayload = supabaseMock.captured.update[0] as { customer_number?: string | null }
    expect(updatePayload.customer_number).toBeNull()
  })

  it('rejects an archived_at value that is not null', async () => {
    withWriteScope()
    mockServiceClient.mockReturnValue(
      makeFlexibleSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      }),
    )

    const res = await updateCustomer(
      makePatchRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/customers/${CUSTOMER_ID}`, {
        archived_at: '2026-05-12T00:00:00Z',
      }),
      detailParams(COMPANY_ID, CUSTOMER_ID),
    )

    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('VALIDATION_ERROR')
  })
})

// ──────────────────────────────────────────────────────────────────
// DELETE /api/v1/companies/:companyId/customers/:id
// ──────────────────────────────────────────────────────────────────

describe('DELETE /api/v1/companies/:companyId/customers/:id', () => {
  it('soft-deletes the customer and returns 204', async () => {
    withWriteScope()
    mockServiceClient.mockReturnValue(
      makeFlexibleSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        customers: { data: { id: CUSTOMER_ID }, error: null },
      }),
    )

    const res = await deleteCustomer(
      makeDeleteRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/customers/${CUSTOMER_ID}`),
      detailParams(COMPANY_ID, CUSTOMER_ID),
    )

    expect(res.status).toBe(204)
  })

  it('dry-run previews the archived state without modifying the customer', async () => {
    withWriteScope()
    const supabaseMock = makeFlexibleSupabase({
      company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      customers: { data: SAMPLE_CUSTOMER, error: null },
    })
    mockServiceClient.mockReturnValue(supabaseMock)

    const res = await deleteCustomer(
      makeDeleteRequest(
        `https://x.test/api/v1/companies/${COMPANY_ID}/customers/${CUSTOMER_ID}?dry_run=true`,
      ),
      detailParams(COMPANY_ID, CUSTOMER_ID),
    )

    expect(res.status).toBe(200)
    expect(res.headers.get('X-Dry-Run')).toBe('true')
    const body = await res.json()
    expect(body.data.dry_run).toBe(true)
    expect(body.data.preview.archived_at).toMatch(/^\d{4}-\d{2}-\d{2}T/)
  })

  it('returns 404 when the customer does not exist', async () => {
    withWriteScope()
    mockServiceClient.mockReturnValue(
      makeFlexibleSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        customers: { data: null, error: null },
      }),
    )

    const res = await deleteCustomer(
      makeDeleteRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/customers/${CUSTOMER_ID}`),
      detailParams(COMPANY_ID, CUSTOMER_ID),
    )

    expect(res.status).toBe(404)
  })

  it('refuses to archive a customer with open invoices', async () => {
    withWriteScope()
    mockServiceClient.mockReturnValue(
      makeFlexibleSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        // The open-invoice pre-flight query returns count > 0.
        invoices: { data: [], error: null, count: 3 },
      }),
    )

    const res = await deleteCustomer(
      makeDeleteRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/customers/${CUSTOMER_ID}`),
      detailParams(COMPANY_ID, CUSTOMER_ID),
    )

    expect(res.status).toBe(409)
    const body = await res.json()
    expect(body.error.code).toBe('CUSTOMER_HAS_INVOICES')
    expect(body.error.details.open_invoice_count).toBe(3)
  })

  it('refuses to archive a customer with an active recurring invoice, counting only active schedules', async () => {
    withWriteScope()
    const supabaseMock = makeFlexibleSupabase({
      company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      invoices: { data: [], error: null, count: 0 },
      recurring_invoice_schedules: { data: [], error: null, count: 1 },
    } as never)
    mockServiceClient.mockReturnValue(supabaseMock)

    const res = await deleteCustomer(
      makeDeleteRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/customers/${CUSTOMER_ID}`),
      detailParams(COMPANY_ID, CUSTOMER_ID),
    )

    expect(res.status).toBe(409)
    const body = await res.json()
    expect(body.error.code).toBe('CUSTOMER_HAS_ACTIVE_RECURRING_INVOICES')
    expect(body.error.details.active_recurring_schedule_count).toBe(1)
    expect(supabaseMock.captured.filters.recurring_invoice_schedules).toEqual(
      expect.arrayContaining([['eq', 'company_id', COMPANY_ID], ['eq', 'customer_id', CUSTOMER_ID], ['eq', 'status', 'active']]),
    )
    expect(supabaseMock.captured.update).toEqual([])
  })

  it('refuses to archive a customer with an active autogiro mandate', async () => {
    withWriteScope()
    const supabaseMock = makeFlexibleSupabase({
      company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      invoices: { data: [], error: null, count: 0 },
      autogiro_mandates: { data: [], error: null, count: 1 },
    } as never)
    mockServiceClient.mockReturnValue(supabaseMock)

    const res = await deleteCustomer(
      makeDeleteRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/customers/${CUSTOMER_ID}`),
      detailParams(COMPANY_ID, CUSTOMER_ID),
    )

    expect(res.status).toBe(409)
    const body = await res.json()
    expect(body.error.code).toBe('CUSTOMER_HAS_ACTIVE_AUTOGIRO_MANDATE')
    expect(body.error.details.active_mandate_count).toBe(1)
    expect(supabaseMock.captured.filters.autogiro_mandates).toEqual(
      expect.arrayContaining([['eq', 'customer_id', CUSTOMER_ID], ['eq', 'status', 'active']]),
    )
    expect(supabaseMock.captured.update).toEqual([])
  })

  it('returns 400 VALIDATION_ERROR when :id is not a UUID', async () => {
    withWriteScope()
    mockServiceClient.mockReturnValue(
      makeFlexibleSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      }),
    )

    const res = await deleteCustomer(
      makeDeleteRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/customers/not-a-uuid`),
      detailParams(COMPANY_ID, 'not-a-uuid'),
    )

    expect(res.status).toBe(400)
  })
})

// The archive pre-flight counts what the customer still owes, not every row
// in an owed status (PH 226): an issued credit note stays 'sent' and the
// original it fully credits turns 'credited'. The invoices table here holds
// rows and applies the route's filters to them, so the count is the one the
// query would return.
describe('DELETE /api/v1/companies/:companyId/customers/:id: what blocks archiving', () => {
  type InvoiceRow = {
    id?: string
    company_id: string
    customer_id: string
    document_type: string
    status: string
    credited_invoice_id: string | null
    total: number
    remaining_amount: number
  }
  const ORIGINAL_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
  const row = (over: Partial<InvoiceRow>): InvoiceRow => ({
    company_id: COMPANY_ID,
    customer_id: CUSTOMER_ID,
    document_type: 'invoice',
    status: 'sent',
    credited_invoice_id: null,
    total: 1000,
    remaining_amount: 1000,
    ...over,
  })

  function makeInvoiceRowsSupabase(rows: InvoiceRow[]) {
    const base = makeFlexibleSupabase({
      company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      customers: { data: { id: CUSTOMER_ID }, error: null },
    })
    type Pred = (r: Record<string, unknown>, col: string, val: unknown) => boolean
    const ops: Record<string, Pred> = {
      eq: (r, c, v) => r[c] === v,
      in: (r, c, v) => (v as unknown[]).includes(r[c]),
      is: (r, c, v) => r[c] === v,
      gte: (r, c, v) => Number(r[c]) >= Number(v),
      gt: (r, c, v) => Number(r[c]) > Number(v),
    }
    const invoices = (filters: Array<(r: Record<string, unknown>) => boolean>): unknown =>
      new Proxy({}, {
        get(_target, prop) {
          if (typeof prop === 'symbol') return undefined
          if (prop === 'then') {
            const count = rows.filter((r) => filters.every((f) => f(r))).length
            return (resolve: (v: unknown) => void) => resolve({ data: null, error: null, count })
          }
          return (...args: unknown[]) => {
            if (prop === 'select') return invoices(filters)
            const op = ops[prop]
            if (!op) throw new Error(`invoice rows mock: unsupported filter ${prop}`)
            const [col, val] = args as [string, unknown]
            return invoices([...filters, (r) => op(r, col, val)])
          }
        },
      })
    return {
      from: vi.fn((table: string) => (table === 'invoices' ? invoices([]) : base.from(table))),
      captured: base.captured,
    }
  }

  async function archive(rows: InvoiceRow[]) {
    withWriteScope()
    const supabaseMock = makeInvoiceRowsSupabase(rows)
    mockServiceClient.mockReturnValue(supabaseMock)
    const res = await deleteCustomer(
      makeDeleteRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/customers/${CUSTOMER_ID}`),
      detailParams(COMPANY_ID, CUSTOMER_ID),
    )
    return { res, updates: supabaseMock.captured.update }
  }

  it('archives a customer whose only invoice is fully credited (regression, PH 226)', async () => {
    const { res, updates } = await archive([
      row({ id: ORIGINAL_ID, status: 'credited' }),
      row({ status: 'sent', credited_invoice_id: ORIGINAL_ID, total: -1000, remaining_amount: 0 }),
    ])

    expect(res.status).toBe(204)
    expect(updates).toEqual([{ archived_at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/) }])
  })

  it('does not count an imported credit note without a link, nor a sent quote', async () => {
    const { res } = await archive([
      row({ status: 'overdue', total: -500, remaining_amount: 0 }),
      row({ document_type: 'quote', status: 'sent' }),
    ])

    expect(res.status).toBe(204)
  })

  it('still refuses a customer with a genuinely open invoice', async () => {
    const { res, updates } = await archive([row({ status: 'sent' })])

    expect(res.status).toBe(409)
    const body = await res.json()
    expect(body.error.code).toBe('CUSTOMER_HAS_INVOICES')
    expect(body.error.details.open_invoice_count).toBe(1)
    expect(updates).toEqual([])
  })

  it('still refuses a partially credited invoice with an amount remaining, counting only the original', async () => {
    const { res, updates } = await archive([
      row({ id: ORIGINAL_ID, status: 'sent', total: 1000, remaining_amount: 400 }),
      row({ status: 'sent', credited_invoice_id: ORIGINAL_ID, total: -600, remaining_amount: 0 }),
    ])

    expect(res.status).toBe(409)
    const body = await res.json()
    expect(body.error.code).toBe('CUSTOMER_HAS_INVOICES')
    expect(body.error.details.open_invoice_count).toBe(1)
    expect(updates).toEqual([])
  })

  it("does not count another customer's open invoice", async () => {
    const { res } = await archive([
      row({ customer_id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', status: 'overdue' }),
    ])

    expect(res.status).toBe(204)
  })
})

// ──────────────────────────────────────────────────────────────────
// personal_number handling + company payment-terms default (#1707, #1708)
// ──────────────────────────────────────────────────────────────────

// Synthetic personnummer, never a real one.
const TEST_PERSONAL_NUMBER = '19900101-1234'
const MASKED_PERSONAL_NUMBER = '********-1234'
// Ciphertext shape enforced by customers_personal_number_check (20260726110000).
const CIPHERTEXT_SHAPE = /^[0-9a-f]{76,255}$/

describe('personal_number on the v1 customer surface', () => {
  it('POST rejects a personnummer-shaped org_number on a foreign business customer', async () => {
    withWriteScope()
    const supabaseMock = makeFlexibleSupabase({
      company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
    })
    mockServiceClient.mockReturnValue(supabaseMock)

    const res = await createCustomer(
      makePostRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/customers`, {
        name: 'Auslandsfirma GmbH',
        customer_type: 'eu_business',
        country: 'DE',
        org_number: TEST_PERSONAL_NUMBER,
      }),
      companyParams(COMPANY_ID),
    )

    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('VALIDATION_ERROR')
    expect(JSON.stringify(body.error.details)).toContain('org_number')
    // The customers table was never touched (idempotency bookkeeping may be).
    expect(supabaseMock.from.mock.calls.some((c) => c[0] === 'customers')).toBe(false)
  })

  // #2367: a Swedish enskild firma has no org number of its own, so its
  // owner's personnummer is the firm's identifier. It is stored as given and
  // masked by the list endpoint, not refused.
  it('POST accepts a personnummer-shaped org_number on swedish_business', async () => {
    withWriteScope()
    const supabaseMock = makeFlexibleSupabase({
      company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      customers: {
        data: { ...SAMPLE_CUSTOMER, name: 'Enskild Firma X', org_number: TEST_PERSONAL_NUMBER },
        error: null,
      },
    })
    mockServiceClient.mockReturnValue(supabaseMock)

    const res = await createCustomer(
      makePostRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/customers`, {
        name: 'Enskild Firma X',
        customer_type: 'swedish_business',
        org_number: TEST_PERSONAL_NUMBER,
      }),
      companyParams(COMPANY_ID),
    )

    expect(res.status).toBe(201)
    const inserted = supabaseMock.captured.insert[0] as Record<string, unknown>
    expect(inserted.org_number).toBe(TEST_PERSONAL_NUMBER)
    expect(inserted.personal_number ?? null).toBeNull()
  })

  it('POST stores personal_number encrypted and returns it masked', async () => {
    withWriteScope()
    const supabaseMock = makeFlexibleSupabase({
      company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      customers: {
        data: {
          ...SAMPLE_CUSTOMER,
          customer_type: 'individual',
          org_number: null,
          vat_number: null,
          personal_number: TEST_PERSONAL_NUMBER,
        },
        error: null,
      },
    })
    mockServiceClient.mockReturnValue(supabaseMock)

    const res = await createCustomer(
      makePostRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/customers`, {
        name: 'Anna Andersson',
        customer_type: 'individual',
        personal_number: TEST_PERSONAL_NUMBER,
      }),
      companyParams(COMPANY_ID),
    )

    expect(res.status).toBe(201)
    const inserted = supabaseMock.captured.insert[0] as { personal_number?: string | null }
    expect(inserted.personal_number).toMatch(CIPHERTEXT_SHAPE)
    expect(decryptPersonnummer(inserted.personal_number!)).toBe(TEST_PERSONAL_NUMBER)
    const body = await res.json()
    expect(body.data.personal_number).toBe(MASKED_PERSONAL_NUMBER)
  })

  it('GET returns personal_number masked, never the stored value', async () => {
    const supabaseMock = makeFlexibleSupabase({
      company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      customers: {
        data: { ...SAMPLE_CUSTOMER, customer_type: 'individual', personal_number: TEST_PERSONAL_NUMBER },
        error: null,
      },
    })
    mockServiceClient.mockReturnValue(supabaseMock)

    const res = await getCustomer(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/customers/${CUSTOMER_ID}`),
      detailParams(COMPANY_ID, CUSTOMER_ID),
    )

    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.personal_number).toBe(MASKED_PERSONAL_NUMBER)
  })

  it('PATCH stores a plaintext personal_number encrypted and returns it masked', async () => {
    withWriteScope()
    const supabaseMock = makeFlexibleSupabase({
      company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      customers: {
        data: { ...SAMPLE_CUSTOMER, customer_type: 'individual', personal_number: TEST_PERSONAL_NUMBER },
        error: null,
      },
    })
    mockServiceClient.mockReturnValue(supabaseMock)

    const res = await updateCustomer(
      makePatchRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/customers/${CUSTOMER_ID}`, {
        personal_number: TEST_PERSONAL_NUMBER,
      }),
      detailParams(COMPANY_ID, CUSTOMER_ID),
    )

    expect(res.status).toBe(200)
    const updated = supabaseMock.captured.update[0] as { personal_number?: string | null }
    expect(updated.personal_number).toMatch(CIPHERTEXT_SHAPE)
    expect(decryptPersonnummer(updated.personal_number!)).toBe(TEST_PERSONAL_NUMBER)
    const body = await res.json()
    expect(body.data.personal_number).toBe(MASKED_PERSONAL_NUMBER)
  })

  it('PATCH treats the masked form as "leave unchanged"', async () => {
    withWriteScope()
    const supabaseMock = makeFlexibleSupabase({
      company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      customers: {
        data: { ...SAMPLE_CUSTOMER, customer_type: 'individual', personal_number: TEST_PERSONAL_NUMBER },
        error: null,
      },
    })
    mockServiceClient.mockReturnValue(supabaseMock)

    const res = await updateCustomer(
      makePatchRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/customers/${CUSTOMER_ID}`, {
        personal_number: MASKED_PERSONAL_NUMBER,
        notes: 'still here',
      }),
      detailParams(COMPANY_ID, CUSTOMER_ID),
    )

    expect(res.status).toBe(200)
    const updated = supabaseMock.captured.update[0] as Record<string, unknown>
    expect('personal_number' in updated).toBe(false)
    expect(updated.notes).toBe('still here')
  })

  // Judged on the row as it will END UP: a type change alone carries no
  // org_number, so checking only the body would move a stored personnummer
  // onto a foreign type, the one place the list surfaces do not mask it.
  it('PATCH refuses a type change that would move a stored personnummer to a foreign type', async () => {
    withWriteScope()
    const supabaseMock = makeFlexibleSupabase({
      company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      customers: { data: { ...SAMPLE_CUSTOMER, org_number: TEST_PERSONAL_NUMBER }, error: null },
    })
    mockServiceClient.mockReturnValue(supabaseMock)

    // country moves with the type so the earlier country-vs-type rule passes
    // and the org-number guard is the one that answers.
    const res = await updateCustomer(
      makePatchRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/customers/${CUSTOMER_ID}`, {
        customer_type: 'eu_business',
        country: 'DE',
        vat_number: 'DE811234567',
      }),
      detailParams(COMPANY_ID, CUSTOMER_ID),
    )

    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('CUSTOMER_ORG_NUMBER_IS_PERSONAL')
    expect(supabaseMock.captured.update).toHaveLength(0)
  })

  it('PATCH rejects a personnummer-shaped org_number on a stored foreign business customer', async () => {
    withWriteScope()
    const supabaseMock = makeFlexibleSupabase({
      company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      customers: { data: { ...SAMPLE_CUSTOMER, customer_type: 'eu_business' }, error: null },
    })
    mockServiceClient.mockReturnValue(supabaseMock)

    const res = await updateCustomer(
      makePatchRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/customers/${CUSTOMER_ID}`, {
        org_number: TEST_PERSONAL_NUMBER,
      }),
      detailParams(COMPANY_ID, CUSTOMER_ID),
    )

    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('CUSTOMER_ORG_NUMBER_IS_PERSONAL')
    expect(supabaseMock.captured.update).toHaveLength(0)
  })

  it('PATCH accepts a personnummer-shaped org_number on a stored swedish_business row (#2367)', async () => {
    withWriteScope()
    const supabaseMock = makeFlexibleSupabase({
      company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      customers: { data: { ...SAMPLE_CUSTOMER, org_number: TEST_PERSONAL_NUMBER }, error: null },
    })
    mockServiceClient.mockReturnValue(supabaseMock)

    const res = await updateCustomer(
      makePatchRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/customers/${CUSTOMER_ID}`, {
        org_number: TEST_PERSONAL_NUMBER,
      }),
      detailParams(COMPANY_ID, CUSTOMER_ID),
    )

    expect(res.status).toBe(200)
    const updated = supabaseMock.captured.update[0] as Record<string, unknown>
    expect(updated.org_number).toBe(TEST_PERSONAL_NUMBER)
  })
})

describe('company payment-terms default on create', () => {
  it('falls back to company_settings.invoice_default_days when default_payment_terms is omitted', async () => {
    withWriteScope()
    const supabaseMock = makeFlexibleSupabase({
      company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      company_settings: { data: { invoice_default_days: 10 }, error: null },
      customers: { data: { ...SAMPLE_CUSTOMER, default_payment_terms: 10 }, error: null },
    })
    mockServiceClient.mockReturnValue(supabaseMock)

    const res = await createCustomer(
      makePostRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/customers`, {
        name: 'Terms AB',
        customer_type: 'swedish_business',
      }),
      companyParams(COMPANY_ID),
    )

    expect(res.status).toBe(201)
    const inserted = supabaseMock.captured.insert[0] as { default_payment_terms?: number }
    expect(inserted.default_payment_terms).toBe(10)
  })

  it('an explicit default_payment_terms wins over the company setting', async () => {
    withWriteScope()
    const supabaseMock = makeFlexibleSupabase({
      company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      company_settings: { data: { invoice_default_days: 10 }, error: null },
      customers: { data: { ...SAMPLE_CUSTOMER, default_payment_terms: 45 }, error: null },
    })
    mockServiceClient.mockReturnValue(supabaseMock)

    const res = await createCustomer(
      makePostRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/customers`, {
        name: 'Terms AB',
        customer_type: 'swedish_business',
        default_payment_terms: 45,
      }),
      companyParams(COMPANY_ID),
    )

    expect(res.status).toBe(201)
    const inserted = supabaseMock.captured.insert[0] as { default_payment_terms?: number }
    expect(inserted.default_payment_terms).toBe(45)
  })

  it('dry-run previews the company default without inserting', async () => {
    withWriteScope()
    const supabaseMock = makeFlexibleSupabase({
      company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      company_settings: { data: { invoice_default_days: 10 }, error: null },
    })
    mockServiceClient.mockReturnValue(supabaseMock)

    const res = await createCustomer(
      makePostRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/customers?dry_run=true`, {
        name: 'Preview AB',
        customer_type: 'swedish_business',
      }),
      companyParams(COMPANY_ID),
    )

    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.dry_run).toBe(true)
    expect(body.data.preview.default_payment_terms).toBe(10)
    expect(supabaseMock.from.mock.calls.some((c) => c[0] === 'customers')).toBe(false)
  })
})

// A personnummer submitted as org_number on an individual is the personnummer
// in the wrong field: stored encrypted in personal_number, org_number left
// empty, on create and on update alike. (The pre-2026-08-21 docs told callers
// org_number was accepted for individuals; it still is, it just lands right.)
describe('personnummer submitted as org_number on an individual (v1)', () => {
  it('POST stores it encrypted as personal_number and returns org_number empty', async () => {
    withWriteScope()
    const supabaseMock = makeFlexibleSupabase({
      company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      customers: {
        data: {
          ...SAMPLE_CUSTOMER,
          customer_type: 'individual',
          org_number: null,
          vat_number: null,
          personal_number: TEST_PERSONAL_NUMBER,
        },
        error: null,
      },
    })
    mockServiceClient.mockReturnValue(supabaseMock)

    const res = await createCustomer(
      makePostRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/customers`, {
        name: 'Bertil Bengtsson',
        customer_type: 'individual',
        org_number: TEST_PERSONAL_NUMBER,
      }),
      companyParams(COMPANY_ID),
    )

    expect(res.status).toBe(201)
    const inserted = supabaseMock.captured.insert[0] as { org_number?: string | null; personal_number?: string | null }
    expect(inserted.org_number ?? null).toBeNull()
    expect(inserted.personal_number).toMatch(CIPHERTEXT_SHAPE)
    expect(decryptPersonnummer(inserted.personal_number!)).toBe(TEST_PERSONAL_NUMBER)
    expect(JSON.stringify(inserted)).not.toContain(TEST_PERSONAL_NUMBER)
    const body = await res.json()
    expect(body.data.personal_number).toBe(MASKED_PERSONAL_NUMBER)
    expect(body.data.org_number).toBeNull()
  })

  it('PATCH stores it encrypted as personal_number and clears org_number', async () => {
    withWriteScope()
    const supabaseMock = makeFlexibleSupabase({
      company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      customers: {
        data: { ...SAMPLE_CUSTOMER, customer_type: 'individual', org_number: null, personal_number: TEST_PERSONAL_NUMBER },
        error: null,
      },
    })
    mockServiceClient.mockReturnValue(supabaseMock)

    const res = await updateCustomer(
      makePatchRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/customers/${CUSTOMER_ID}`, {
        org_number: TEST_PERSONAL_NUMBER,
      }),
      detailParams(COMPANY_ID, CUSTOMER_ID),
    )

    expect(res.status).toBe(200)
    const updated = supabaseMock.captured.update[0] as { org_number?: string | null; personal_number?: string | null }
    expect(updated.org_number).toBeNull()
    expect(updated.personal_number).toMatch(CIPHERTEXT_SHAPE)
    expect(decryptPersonnummer(updated.personal_number!)).toBe(TEST_PERSONAL_NUMBER)
  })

  it('PATCH refuses an org_number that is a different personnummer than personal_number', async () => {
    withWriteScope()
    const supabaseMock = makeFlexibleSupabase({
      company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      customers: {
        data: { ...SAMPLE_CUSTOMER, customer_type: 'individual' },
        error: null,
      },
    })
    mockServiceClient.mockReturnValue(supabaseMock)

    const res = await updateCustomer(
      makePatchRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/customers/${CUSTOMER_ID}`, {
        org_number: '19850505-5555',
        personal_number: TEST_PERSONAL_NUMBER,
      }),
      detailParams(COMPANY_ID, CUSTOMER_ID),
    )

    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('CUSTOMER_PERSONAL_NUMBER_CONFLICT')
    expect(supabaseMock.captured.update).toHaveLength(0)
  })
})

// ------------------------------------------------------------------
// country: ISO 3166-1 alpha-2, consistent with customer_type (#2025, #2028)
// ------------------------------------------------------------------

describe('country on POST /api/v1/companies/:companyId/customers', () => {
  it('stores a country name as its ISO code (#2028)', async () => {
    withWriteScope()
    const client = makeFlexibleSupabase({
      company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      customers: { data: { ...SAMPLE_CUSTOMER, customer_type: 'eu_business', country: 'DE' }, error: null },
    })
    mockServiceClient.mockReturnValue(client)

    const res = await createCustomer(
      makePostRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/customers`, {
        name: 'Muster Handels GmbH',
        customer_type: 'eu_business',
        country: 'Germany',
        vat_number: 'DE811234567',
      }),
      companyParams(COMPANY_ID),
    )

    expect(res.status).toBe(201)
    expect((client.captured.insert[0] as { country: string }).country).toBe('DE')
  })

  it('derives the EU country from the VAT prefix when none is given', async () => {
    withWriteScope()
    const client = makeFlexibleSupabase({
      company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      customers: { data: { ...SAMPLE_CUSTOMER, customer_type: 'eu_business', country: 'DE' }, error: null },
    })
    mockServiceClient.mockReturnValue(client)

    const res = await createCustomer(
      makePostRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/customers`, {
        name: 'Muster Handels GmbH',
        customer_type: 'eu_business',
        vat_number: 'DE811234567',
      }),
      companyParams(COMPANY_ID),
    )

    expect(res.status).toBe(201)
    expect((client.captured.insert[0] as { country: string }).country).toBe('DE')
  })

  it('previews SE for a Swedish business in dry-run, never the name Sweden', async () => {
    withWriteScope()
    mockServiceClient.mockReturnValue(
      makeFlexibleSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      }),
    )

    const res = await createCustomer(
      makePostRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/customers?dry_run=true`, {
        name: 'Acme AB',
        customer_type: 'swedish_business',
      }),
      companyParams(COMPANY_ID),
    )

    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.dry_run).toBe(true)
    expect(body.data.preview.country).toBe('SE')
  })

  it('rejects an EU business with land Sverige (#2025)', async () => {
    withWriteScope()
    const client = makeFlexibleSupabase({
      company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
    })
    mockServiceClient.mockReturnValue(client)

    const res = await createCustomer(
      makePostRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/customers`, {
        name: 'Muster Handels GmbH',
        customer_type: 'eu_business',
        country: 'SE',
        vat_number: 'DE811234567',
      }),
      companyParams(COMPANY_ID),
    )

    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('VALIDATION_ERROR')
    expect(JSON.stringify(body.error)).toMatch(/country/)
    // Only the idempotency-key row may have been written, never the customer.
    expect(client.captured.insert.filter((row) => 'customer_type' in (row as object))).toHaveLength(0)
  })

  it('rejects a country it cannot read as a code', async () => {
    withWriteScope()
    mockServiceClient.mockReturnValue(
      makeFlexibleSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      }),
    )

    const res = await createCustomer(
      makePostRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/customers`, {
        name: 'Acme AB',
        customer_type: 'swedish_business',
        country: 'Atlantis',
      }),
      companyParams(COMPANY_ID),
    )

    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('VALIDATION_ERROR')
  })
})

describe('country on PATCH /api/v1/companies/:companyId/customers/:id', () => {
  it('normalises a country name before writing it', async () => {
    withWriteScope()
    const client = makeFlexibleSupabase({
      company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      customers: { data: { ...SAMPLE_CUSTOMER, country: 'SE' }, error: null },
    })
    mockServiceClient.mockReturnValue(client)

    const res = await updateCustomer(
      makePatchRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/customers/${CUSTOMER_ID}`, {
        country: 'Sverige',
      }),
      detailParams(COMPANY_ID, CUSTOMER_ID),
    )

    expect(res.status).toBe(200)
    expect((client.captured.update[0] as { country: string }).country).toBe('SE')
  })

  it('refuses a type change that contradicts the stored country', async () => {
    withWriteScope()
    const client = makeFlexibleSupabase({
      company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      customers: { data: { ...SAMPLE_CUSTOMER, country: 'SE' }, error: null },
    })
    mockServiceClient.mockReturnValue(client)

    const res = await updateCustomer(
      makePatchRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/customers/${CUSTOMER_ID}`, {
        customer_type: 'eu_business',
      }),
      detailParams(COMPANY_ID, CUSTOMER_ID),
    )

    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('CUSTOMER_COUNTRY_MISMATCH')
    expect(body.error.details.issue).toBe('EU_BUSINESS_COUNTRY_IS_SE')
    expect(client.captured.update).toHaveLength(0)
  })

  it('refuses a country change that contradicts the stored VAT prefix', async () => {
    withWriteScope()
    const client = makeFlexibleSupabase({
      company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      customers: {
        data: { ...SAMPLE_CUSTOMER, customer_type: 'eu_business', country: 'DE', vat_number: 'DE811234567' },
        error: null,
      },
    })
    mockServiceClient.mockReturnValue(client)

    const res = await updateCustomer(
      makePatchRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/customers/${CUSTOMER_ID}`, {
        country: 'FR',
      }),
      detailParams(COMPANY_ID, CUSTOMER_ID),
    )

    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('CUSTOMER_COUNTRY_MISMATCH')
    expect(body.error.details.issue).toBe('VAT_PREFIX_COUNTRY_MISMATCH')
    expect(client.captured.update).toHaveLength(0)
  })
})
