/**
 * Integration tests for the v1 supplier-invoices vertical (Phase 4 PR-1).
 *
 * Coverage: list, get, create (incl. period-lock + strict-mode), patch,
 * approve, mark-paid, credit. Same Proxy-mock pattern as the suppliers
 * tests: we test outcomes, not query shape.
 */

import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

beforeAll(() => {
  if (process.env.NODE_ENV !== 'test') {
    throw new Error(
      `supplier-invoices route tests require NODE_ENV=test (got ${process.env.NODE_ENV ?? 'undefined'})`,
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

// Mock the engine so JE creation succeeds without hitting Postgres.
const mockedReg = vi.fn()
const mockedPayment = vi.fn()
const mockedCash = vi.fn()
const mockedCredit = vi.fn()
vi.mock('@/lib/bookkeeping/supplier-invoice-entries', async () => {
  // The pure line builders (buildSupplierInvoicePrivatelyPaidLines,
  // largestExpenseAccount) stay real: the utlägg path hands their output to
  // the claims writer, and the tests pin that kontering.
  const actual = await vi.importActual<typeof import('@/lib/bookkeeping/supplier-invoice-entries')>(
    '@/lib/bookkeeping/supplier-invoice-entries',
  )
  return {
    ...actual,
    createSupplierInvoiceRegistrationEntry: (...args: unknown[]) => mockedReg(...args),
    createSupplierInvoicePaymentEntry: (...args: unknown[]) => mockedPayment(...args),
    createSupplierInvoiceCashEntry: (...args: unknown[]) => mockedCash(...args),
    createSupplierCreditNoteEntry: (...args: unknown[]) => mockedCredit(...args),
  }
})

// The underlag, utlägg and periodisering collaborators of the create
// service. Spread the real modules so unrelated exports stay intact.
const mockLinkToJournalEntry = vi.fn()
vi.mock('@/lib/core/documents/document-service', async () => {
  const actual = await vi.importActual<typeof import('@/lib/core/documents/document-service')>(
    '@/lib/core/documents/document-service',
  )
  return { ...actual, linkToJournalEntry: (...args: unknown[]) => mockLinkToJournalEntry(...args) }
})
const mockRegisterExpenseClaim = vi.fn()
vi.mock('@/lib/expenses/expense-claims-service', async () => {
  const actual = await vi.importActual<typeof import('@/lib/expenses/expense-claims-service')>(
    '@/lib/expenses/expense-claims-service',
  )
  return { ...actual, registerExpenseClaim: (...args: unknown[]) => mockRegisterExpenseClaim(...args) }
})
const mockCreateSchedules = vi.fn()
vi.mock('@/lib/bookkeeping/accruals/from-invoices', async () => {
  const actual = await vi.importActual<typeof import('@/lib/bookkeeping/accruals/from-invoices')>(
    '@/lib/bookkeeping/accruals/from-invoices',
  )
  return {
    ...actual,
    createSchedulesForSupplierInvoice: (...args: unknown[]) => mockCreateSchedules(...args),
  }
})

// Riksbanken feeds the new server-side rate lookup on the create path.
// Spread the real module so unrelated exports stay intact.
const mockFetchExchangeRate = vi.fn()
vi.mock('@/lib/currency/riksbanken', async () => {
  const actual =
    await vi.importActual<typeof import('@/lib/currency/riksbanken')>('@/lib/currency/riksbanken')
  return { ...actual, fetchExchangeRate: (...args: unknown[]) => mockFetchExchangeRate(...args) }
})

// reverseEntry is dynamically imported in the route file for orphan storno:
// stub it so the import resolves quickly without exercising the real engine.
vi.mock('@/lib/bookkeeping/engine', async () => {
  const actual = await vi.importActual<typeof import('@/lib/bookkeeping/engine')>(
    '@/lib/bookkeeping/engine',
  )
  return {
    ...actual,
    reverseEntry: vi.fn().mockResolvedValue({ id: 'storno-1' }),
  }
})

// The advice a registration carries (crm#2253): the payment reference on
// another invoice of the supplier (lib/supplier-invoices/reference-reuse-notice.ts)
// and a momsdeklaration already filed (lib/vat/voucher-filed-period-warning.ts),
// each tested there; nothing to say by default.
const advice = vi.hoisted(() => ({ referenceReuseNotice: vi.fn(), filedPeriodVoucherWarning: vi.fn() }))
vi.mock('@/lib/supplier-invoices/reference-reuse-notice', () => ({ referenceReuseNotice: advice.referenceReuseNotice }))
vi.mock('@/lib/vat/voucher-filed-period-warning', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/vat/voucher-filed-period-warning')>()),
  filedPeriodVoucherWarning: advice.filedPeriodVoucherWarning,
}))

import { validateApiKey, createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { GET as listSIs, POST as createSI } from '../route'
import { GET as getSI, PATCH as updateSI } from '../[id]/route'
import { POST as approveSI } from '../[id]/approve/route'
import { POST as markPaidSI } from '../[id]/mark-paid/route'
import { POST as creditSI } from '../[id]/credit/route'
import { createTableMockSupabase, type TableMockResolver } from '@/tests/helpers'
import { createIdempotencyKeysFake } from '@/tests/idempotency-fake'
import { listEndpoints, responseJsonSchema } from '@/lib/api/v1/registry'
import { peppolGoodsInvoiceJson } from '@/lib/documents/reading/__tests__/fixtures'

const mockValidate = validateApiKey as ReturnType<typeof vi.fn>
const mockServiceClient = createServiceClientNoCookies as ReturnType<typeof vi.fn>

interface TableResp {
  data?: unknown
  error?: unknown
  count?: number | null
}

// Every client here also answers the arrival-number RPC the create path claims.
function supabaseFor(byTable: Record<string, TableResp | TableResp[] | TableMockResolver>) {
  return createTableMockSupabase({
    'rpc:get_next_arrival_number': { data: 42, error: null },
    ...byTable,
  })
}

/** First single-row payload `.insert()` got on `table` (a batch insert is an array). */
function insertedRow(mock: ReturnType<typeof supabaseFor>, table: string) {
  return mock
    .payloads(table, 'insert')
    .find((p): p is Record<string, unknown> => !!p && typeof p === 'object' && !Array.isArray(p))
}

/**
 * The `.select()` projection a route asked `table` for. The mock returns
 * fixture rows whatever the projection, so a column dropped from a SELECT
 * never fails a test by itself: asserting the projection is the only way to
 * pin "this route must fetch column X".
 */
function selectedColumns(mock: ReturnType<typeof supabaseFor>, table: string) {
  return mock.payloads(table, 'select').find((c): c is string => typeof c === 'string')
}

const COMPANY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const SUPPLIER_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const SI_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const JE_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const USER_ID = 'user-1'

// An open fiscal year: the dry run's registration builder lists periods
// (findFiscalPeriod, .limit), the period-lock check reads one row.
const OPEN_PERIOD: TableMockResolver = (chain) =>
  chain.some((c) => c.method === 'limit')
    ? { data: [{ id: 'fp-1' }] }
    : { data: { id: 'fp-1', is_closed: false, locked_at: null } }

/** The active chart holds `active`; `inactive` rows exist but are deactivated. */
function chart(active: string[], inactive: string[] = []): TableMockResolver {
  return (chain) => {
    const asked = (chain.find((c) => c.method === 'in')?.args[1] as string[] | undefined) ?? []
    const activeOnly = chain.some((c) => c.method === 'eq' && c.args[0] === 'is_active' && c.args[1] === true)
    const rows = activeOnly ? active : [...active, ...inactive]
    return { data: asked.filter((n) => rows.includes(n)).map((account_number) => ({ account_number })) }
  }
}

function makeRequest(url: string, init?: RequestInit): Request {
  return new Request(url, {
    ...init,
    headers: {
      Authorization: 'Bearer test-fixture-not-a-real-key',
      'Idempotency-Key': 'b1aaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      ...(init?.headers ?? {}),
    },
  })
}

function companyParams(companyId: string) {
  return { params: Promise.resolve({ companyId }) }
}

function detailParams(companyId: string, id: string) {
  return { params: Promise.resolve({ companyId, id }) }
}

const SAMPLE_SUPPLIER = {
  id: SUPPLIER_ID,
  name: 'Office Depot AB',
  supplier_type: 'swedish_business',
  archived_at: null,
}

const SAMPLE_SI = {
  id: SI_ID,
  supplier_id: SUPPLIER_ID,
  arrival_number: 42,
  supplier_invoice_number: '2026-1234',
  invoice_date: '2026-05-10',
  due_date: '2026-06-09',
  received_date: '2026-05-10',
  delivery_date: null,
  status: 'registered',
  currency: 'SEK',
  exchange_rate: null,
  exchange_rate_date: null,
  subtotal: 1000,
  subtotal_sek: null,
  vat_amount: 250,
  vat_amount_sek: null,
  total: 1250,
  total_sek: null,
  vat_treatment: 'standard_25',
  reverse_charge: false,
  payment_reference: null,
  paid_at: null,
  paid_amount: 0,
  remaining_amount: 1250,
  is_credit_note: false,
  credited_invoice_id: null,
  registration_journal_entry_id: null,
  payment_journal_entry_id: null,
  transaction_id: null,
  document_id: null,
  notes: null,
  reversed_at: null,
  created_at: '2026-05-13T15:00:00Z',
  updated_at: '2026-05-13T15:00:00Z',
}

beforeEach(() => {
  vi.clearAllMocks()
  advice.referenceReuseNotice.mockResolvedValue(null)
  advice.filedPeriodVoucherWarning.mockResolvedValue(null)
  mockedReg.mockResolvedValue({ id: 'je-reg-1' })
  mockedPayment.mockResolvedValue({ id: 'je-pay-1' })
  mockedCash.mockResolvedValue({ id: 'je-cash-1' })
  mockedCredit.mockResolvedValue({ id: 'je-credit-1' })
  mockValidate.mockResolvedValue({
    userId: USER_ID,
    companyId: COMPANY_ID,
    apiKeyId: 'ak_1',
    apiKeyName: 'CI key',
    scopes: ['suppliers:read', 'suppliers:write'],
    mode: 'live',
  })
})

describe('GET /api/v1/companies/:companyId/supplier-invoices', () => {
  it('returns paginated SIs with supplier_name inlined', async () => {
    mockServiceClient.mockReturnValue(
      supabaseFor({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        supplier_invoices: {
          data: [{ ...SAMPLE_SI, supplier: { id: SUPPLIER_ID, name: 'Office Depot AB' } }],
          error: null,
        },
      }).supabase,
    )
    const res = await listSIs(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/supplier-invoices`),
      companyParams(COMPANY_ID),
    )
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data).toHaveLength(1)
    expect(body.data[0].supplier_name).toBe('Office Depot AB')
    expect(body.data[0].total).toBe(1250)
  })

  it('rejects malformed date_from with 400', async () => {
    mockServiceClient.mockReturnValue(
      supabaseFor({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      }).supabase,
    )
    const res = await listSIs(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/supplier-invoices?date_from=2026/05/10`),
      companyParams(COMPANY_ID),
    )
    expect(res.status).toBe(400)
  })
})

describe('GET /api/v1/companies/:companyId/supplier-invoices/:id', () => {
  it('returns the SI when found', async () => {
    mockServiceClient.mockReturnValue(
      supabaseFor({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        supplier_invoices: { data: SAMPLE_SI, error: null },
      }).supabase,
    )
    const res = await getSI(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/supplier-invoices/${SI_ID}`),
      detailParams(COMPANY_ID, SI_ID),
    )
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.id).toBe(SI_ID)
  })

  it('returns 404 SI_NOT_FOUND when missing', async () => {
    mockServiceClient.mockReturnValue(
      supabaseFor({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        supplier_invoices: { data: null, error: null },
      }).supabase,
    )
    const res = await getSI(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/supplier-invoices/${SI_ID}`),
      detailParams(COMPANY_ID, SI_ID),
    )
    expect(res.status).toBe(404)
    const body = await res.json()
    expect(body.error.code).toBe('SI_NOT_FOUND')
  })

  it.each([
    'apply_slp',
    'accrual_period_start',
    'accrual_period_end',
    'accrual_balance_account',
  ])('?expand=items projects %s so what was sent is readable back', async (column) => {
    const selectMock = supabaseFor({
      company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      supplier_invoices: { data: { ...SAMPLE_SI, items: [] }, error: null },
    })
    mockServiceClient.mockReturnValue(selectMock.supabase)
    const res = await getSI(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/supplier-invoices/${SI_ID}?expand=items`),
      detailParams(COMPANY_ID, SI_ID),
    )
    expect(res.status).toBe(200)
    const siSelect = selectedColumns(selectMock, 'supplier_invoices')
    expect(siSelect).toBeDefined()
    expect(siSelect!).toMatch(new RegExp(`items:supplier_invoice_items\\([^)]*\\b${column}\\b`))
  })
})

describe('GET /api/v1/companies/:companyId/supplier-invoices/:id?expand=reading', () => {
  const DOC_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
  const ITEM_ID = 'ffffffff-ffff-4fff-8fff-ffffffffffff'

  /** The item the invoice was registered from, and then the items on its file: that one alone. */
  function registeredFrom(item: Record<string, unknown>): TableResp[] {
    const row = { id: ITEM_ID, document_id: DOC_ID, extracted_data: null, matched_supplier_id: null, ...item }
    return [{ data: row, error: null }, { data: [{ ...row, supplier: null, e_invoices: [] }], error: null }]
  }

  /** An e-invoice registered from the inbox: one booked row, three articles in the document. */
  const E_INVOICE: Record<string, TableResp | TableResp[]> = {
    company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
    supplier_invoices: { data: { ...SAMPLE_SI, document_id: DOC_ID }, error: null },
    invoice_inbox_items: registeredFrom({ source: 'peppol' }),
    document_attachments: { data: { id: DOC_ID, sha256_hash: 'ab'.repeat(32), mime_type: 'application/pdf', upload_source: 'e_invoice' }, error: null },
    peppol_inbound_documents: { data: { ubl_json: peppolGoodsInvoiceJson() }, error: null },
  }

  async function read(tables: Record<string, TableResp | TableResp[]>, scopes = ['suppliers:read', 'documents:read'], query = '?expand=reading') {
    const mock = supabaseFor(tables)
    mockServiceClient.mockReturnValue(mock.supabase)
    mockValidate.mockResolvedValue({ userId: USER_ID, companyId: COMPANY_ID, apiKeyId: 'ak_1', apiKeyName: 'CI key', scopes, mode: 'live' })
    const res = await getSI(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/supplier-invoices/${SI_ID}${query}`),
      detailParams(COMPANY_ID, SI_ID),
    )
    return { status: res.status, body: await res.json(), mock }
  }

  it('answers the order number and every line the supplier sent, with its article number', async () => {
    const { status, body, mock } = await read(E_INVOICE)
    expect(status).toBe(200)
    expect(body.data).toMatchObject({ id: SI_ID, reading: { document_id: DOC_ID, inbox_item_id: ITEM_ID } })
    expect(body.data.reading.fields.purchase_order_reference).toEqual({ value: 'PO-1042', source: 'xml', evidence: 'exakt' })
    expect(
      body.data.reading.fields.invoice_lines.value.map((line: Record<string, unknown>) => [
        line.item_name,
        line.item_sellers_identifier,
        line.item_buyers_identifier,
      ]),
    ).toEqual([
      ['Skruv 4x40', 'SKR-40', null],
      ['Bläckpenna', null, 'VARA-7'],
      ['Frakt', null, null],
    ])
    expect(body.meta.partial_expansions).toBeUndefined()
    for (const table of ['invoice_inbox_items', 'document_attachments', 'peppol_inbound_documents']) {
      expect(mock.calls.filter((c) => c.table === table && c.method === 'eq').map((c) => c.args)).toContainEqual([
        'company_id',
        COMPANY_ID,
      ])
    }
  })

  it('reads nothing of the document unless asked', async () => {
    const { body, mock } = await read(E_INVOICE, ['suppliers:read'], '')
    expect(body.data).not.toHaveProperty('reading')
    expect(mock.calls.some((c) => c.table === 'invoice_inbox_items' || c.table === 'document_attachments')).toBe(false)
  })

  it('takes documents:read as well: 403 without it, before anything is read', async () => {
    const { status, body, mock } = await read(E_INVOICE, ['suppliers:read'])
    expect(status).toBe(403)
    expect(body.error).toMatchObject({ code: 'INSUFFICIENT_SCOPE', details: { required_scope: 'documents:read' } })
    expect(mock.calls.some((c) => c.table === 'supplier_invoices')).toBe(false)
  })

  it('answers the e-invoice too when the supplier mailed the PDF first and it joined that item', async () => {
    const { body } = await read({
      ...E_INVOICE,
      invoice_inbox_items: registeredFrom({ source: 'email' }),
    })
    expect(body.data.reading.fields.purchase_order_reference).toEqual({ value: 'PO-1042', source: 'xml', evidence: 'exakt' })
    expect(body.data.reading.fields.invoice_lines.value).toHaveLength(3)
  })

  it('is null for an invoice without a document', async () => {
    const { status, body } = await read({
      company_members: E_INVOICE.company_members,
      supplier_invoices: { data: SAMPLE_SI, error: null },
      invoice_inbox_items: { data: null, error: null },
    })
    expect(status).toBe(200)
    expect(body.data.reading).toBeNull()
    expect(body.meta).not.toHaveProperty('partial_expansions')
    expect(body.meta).not.toHaveProperty('warnings')
  })

  it.each([
    ['nothing read from the document is this invoice', [{ data: null, error: null }, { data: [], error: null }]],
    ['the item it was registered from was never read', registeredFrom({ source: 'email', extraction_skipped: true })],
    ['all that is known is the address it was mailed to', registeredFrom({ source: 'email', extraction_skipped: true, kind_hint: 'supplier_invoice' })],
  ])('is null with READING_NOT_FOUND, never empty, when %s', async (_label, items) => {
    const { status, body } = await read({
      ...E_INVOICE,
      invoice_inbox_items: items,
      document_attachments: { data: { id: DOC_ID, sha256_hash: 'ab'.repeat(32), extracted_data: null }, error: null },
      peppol_inbound_documents: { data: null, error: null },
    })
    expect(status).toBe(200)
    expect(body.data).toMatchObject({ id: SI_ID, reading: null })
    expect(body.meta.warnings).toEqual([expect.objectContaining({ code: 'READING_NOT_FOUND', details: { document_id: DOC_ID } })])
    expect(body.meta).not.toHaveProperty('partial_expansions')
  })

  it('still answers the invoice when the reading fails, and says which part is missing', async () => {
    const { status, body } = await read({ ...E_INVOICE, document_attachments: { data: null, error: { message: 'statement timeout' } } })
    expect(status).toBe(200)
    expect(body.data).toMatchObject({ id: SI_ID, reading: null })
    expect(body.meta.partial_expansions).toEqual(['reading'])
  })
})

/*
 * crm#1229: an agent watching unpaid supplier invoices could not tell
 * "attested and paid by hand at the bank, money not landed" from "attested,
 * nothing paid", nor an attested overdue invoice from an unattested one: the
 * two timestamps that say so were in no read projection.
 */
// crm#1282: the app showed an invoice as "I betalning" (an open bank payment
// order, unsigned at the bank) while the API said approved with the full
// remaining_amount.
describe('GET supplier invoices: open_payment, read as the app reads it (crm#1282)', () => {
  const ORDER_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
  const PAID_ID = 'ffffffff-ffff-4fff-8fff-ffffffffffff'

  it('carries the open bank payment order of an unsettled invoice and null where nothing covers it', async () => {
    const mock = supabaseFor({
      company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      supplier_invoices: {
        data: [
          { ...SAMPLE_SI, status: 'approved', supplier: { id: SUPPLIER_ID, name: 'Office Depot AB' } },
          { ...SAMPLE_SI, id: JE_ID, status: 'approved', supplier: null },
          { ...SAMPLE_SI, id: PAID_ID, status: 'paid', remaining_amount: 0, supplier: null },
        ],
        error: null,
      },
      supplier_payment_batch_items: { data: [], error: null },
      payment_orders: {
        data: [
          {
            id: ORDER_ID,
            supplier_invoice_id: SI_ID,
            status: 'submitted',
            created_at: '2026-10-01T08:52:46Z',
            requested_execution_date: '2026-10-03',
            supplier_invoice_payment_id: null,
            provider_status: 'RCVD',
            provider_error_code: null,
          },
        ],
        error: null,
      },
    })
    mockServiceClient.mockReturnValue(mock.supabase)
    const res = await listSIs(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/supplier-invoices`),
      companyParams(COMPANY_ID),
    )
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data[0]).toMatchObject({
      id: SI_ID,
      status: 'approved',
      remaining_amount: 1250,
      open_payment: {
        batch: null,
        payment_order: {
          id: ORDER_ID,
          status: 'submitted',
          created_at: '2026-10-01T08:52:46Z',
          requested_execution_date: '2026-10-03',
          provider_status: 'RCVD',
          provider_error_code: null,
        },
      },
    })
    expect(body.data[1]).toMatchObject({ id: JE_ID, open_payment: null })
    expect(body.data[2]).toMatchObject({ id: PAID_ID, open_payment: null })
    // Only the unsettled invoices are asked about.
    expect(mock.findCalls('payment_orders', 'in')).toContainEqual(['supplier_invoice_id', [SI_ID, JE_ID]])
  })

  it('returns 500 when the payment instructions cannot be read', async () => {
    mockServiceClient.mockReturnValue(
      supabaseFor({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        supplier_invoices: { data: [{ ...SAMPLE_SI, status: 'approved', supplier: null }], error: null },
        supplier_payment_batch_items: { data: [], error: null },
        payment_orders: { data: null, error: { message: 'DB error' } },
      }).supabase,
    )
    const res = await listSIs(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/supplier-invoices`),
      companyParams(COMPANY_ID),
    )
    expect(res.status).toBe(500)
  })
})

describe('GET supplier invoices: status=approved and status=overdue are read facts (for #207)', () => {
  const list = async (status: string, rows: unknown[] = []) => {
    const mock = supabaseFor({
      company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      supplier_invoices: { data: rows, error: null },
    })
    mockServiceClient.mockReturnValue(mock.supabase)
    const res = await listSIs(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/supplier-invoices?status=${status}`),
      companyParams(COMPANY_ID),
    )
    return { mock, res }
  }

  it('status=approved asks for the attest mark, and returns an attested invoice whose status reads overdue', async () => {
    const { mock, res } = await list('approved', [
      { ...SAMPLE_SI, status: 'overdue', approved_at: '2026-06-01T08:00:00Z', supplier: null },
    ])
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data[0]).toMatchObject({ status: 'overdue', approved_at: '2026-06-01T08:00:00Z' })
    expect(mock.findCall('supplier_invoices', 'in')).toEqual(['status', ['registered', 'approved', 'overdue']])
    expect(mock.findCalls('supplier_invoices', 'or')).toContainEqual(['status.eq.approved,approved_at.not.is.null'])
    expect(mock.findCalls('supplier_invoices', 'eq')).not.toContainEqual(['status', 'approved'])
  })

  it('status=overdue asks for money left after the due date, and returns a part-paid invoice', async () => {
    const { mock, res } = await list('overdue', [
      { ...SAMPLE_SI, status: 'partially_paid', paid_amount: 400, remaining_amount: 850, supplier: null },
    ])
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data[0]).toMatchObject({ status: 'partially_paid', remaining_amount: 850 })
    expect(mock.findCall('supplier_invoices', 'in')).toEqual(['status', ['registered', 'approved', 'partially_paid', 'overdue']])
    expect(mock.findCalls('supplier_invoices', 'eq')).toContainEqual(['is_credit_note', false])
    expect(mock.findCall('supplier_invoices', 'gt')).toEqual(['remaining_amount', 0.005])
    expect(mock.findCall('supplier_invoices', 'lt')).toEqual(['due_date', expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/)])
    expect(mock.findCalls('supplier_invoices', 'eq')).not.toContainEqual(['status', 'overdue'])
  })

  it('every other status filter reads the stored status', async () => {
    for (const stored of ['registered', 'paid', 'partially_paid', 'disputed', 'credited', 'reversed']) {
      const { mock, res } = await list(stored)
      expect(res.status).toBe(200)
      expect(mock.findCalls('supplier_invoices', 'eq')).toContainEqual(['status', stored])
      expect(mock.findCalls('supplier_invoices', 'in')).toHaveLength(0)
      expect(mock.findCalls('supplier_invoices', 'or')).toHaveLength(0)
    }
  })
})

describe('GET supplier invoices: approved_at and bank_entered_at (crm#1229)', () => {
  const APPROVED_AT = '2026-06-01T08:00:00Z'
  const BANK_ENTERED_AT = '2026-06-05T09:30:00Z'
  const attestedAndEntered = {
    ...SAMPLE_SI,
    status: 'overdue',
    approved_at: APPROVED_AT,
    bank_entered_at: BANK_ENTERED_AT,
  }

  it('the list projects both columns and returns them on every row', async () => {
    const mock = supabaseFor({
      company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      supplier_invoices: {
        data: [
          { ...attestedAndEntered, supplier: { id: SUPPLIER_ID, name: 'Office Depot AB' } },
          { ...SAMPLE_SI, id: JE_ID, approved_at: null, bank_entered_at: null, supplier: null },
        ],
        error: null,
      },
    })
    mockServiceClient.mockReturnValue(mock.supabase)
    const res = await listSIs(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/supplier-invoices`),
      companyParams(COMPANY_ID),
    )
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data[0]).toMatchObject({ status: 'overdue', approved_at: APPROVED_AT, bank_entered_at: BANK_ENTERED_AT })
    expect(body.data[1]).toMatchObject({ approved_at: null, bank_entered_at: null })
    const select = selectedColumns(mock, 'supplier_invoices')
    expect(select).toMatch(/\bapproved_at\b/)
    expect(select).toMatch(/\bbank_entered_at\b/)
  })

  it('the single invoice projects and returns both columns', async () => {
    const mock = supabaseFor({
      company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      supplier_invoices: { data: attestedAndEntered, error: null },
    })
    mockServiceClient.mockReturnValue(mock.supabase)
    const res = await getSI(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/supplier-invoices/${SI_ID}`),
      detailParams(COMPANY_ID, SI_ID),
    )
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data).toMatchObject({ approved_at: APPROVED_AT, bank_entered_at: BANK_ENTERED_AT })
    const select = selectedColumns(mock, 'supplier_invoices')
    expect(select).toMatch(/\bapproved_at\b/)
    expect(select).toMatch(/\bbank_entered_at\b/)
  })

  it('returns 401 UNAUTHORIZED on the list when the API key is rejected', async () => {
    mockValidate.mockResolvedValue({ error: 'invalid api key', status: 401 })
    const res = await listSIs(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/supplier-invoices`),
      companyParams(COMPANY_ID),
    )
    expect(res.status).toBe(401)
    const body = await res.json()
    expect(body.error.code).toBe('UNAUTHORIZED')
  })

  it('returns 400 VALIDATION_ERROR on the single invoice for a non-uuid id', async () => {
    mockServiceClient.mockReturnValue(
      supabaseFor({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      }).supabase,
    )
    const res = await getSI(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/supplier-invoices/not-a-uuid`),
      detailParams(COMPANY_ID, 'not-a-uuid'),
    )
    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('VALIDATION_ERROR')
  })
})

describe('POST /api/v1/companies/:companyId/supplier-invoices', () => {
  const validBody = {
    supplier_id: SUPPLIER_ID,
    supplier_invoice_number: '2026-1234',
    invoice_date: '2026-05-10',
    due_date: '2026-06-09',
    items: [
      { description: 'Office supplies', amount: 1000, account_number: '5410', vat_rate: 0.25 },
    ],
  }

  it('registers the SI + posts the registration JE under accrual', async () => {
    mockServiceClient.mockReturnValue(
      supabaseFor({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        suppliers: { data: SAMPLE_SUPPLIER, error: null },
        company_settings: { data: { accounting_method: 'accrual' }, error: null },
        fiscal_periods: { data: { id: 'fp-1', is_closed: false, locked_at: null }, error: null },
        supplier_invoices: { data: SAMPLE_SI, error: null },
        supplier_invoice_items: { data: null, error: null },
        idempotency_keys: { data: null, error: null },
      }).supabase,
    )

    const res = await createSI(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/supplier-invoices`, {
        method: 'POST',
        body: JSON.stringify(validBody),
      }),
      companyParams(COMPANY_ID),
    )

    expect(res.status).toBe(201)
    expect(mockedReg).toHaveBeenCalledTimes(1)
    const body = await res.json()
    expect(body.data.id).toBe(SI_ID)
  })

  it('returns 404 SUPPLIER_NOT_FOUND when supplier does not exist', async () => {
    mockServiceClient.mockReturnValue(
      supabaseFor({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        suppliers: { data: null, error: null },
        idempotency_keys: { data: null, error: null },
      }).supabase,
    )
    const res = await createSI(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/supplier-invoices`, {
        method: 'POST',
        body: JSON.stringify(validBody),
      }),
      companyParams(COMPANY_ID),
    )
    expect(res.status).toBe(404)
    const body = await res.json()
    expect(body.error.code).toBe('SUPPLIER_NOT_FOUND')
  })

  it('returns 400 PERIOD_LOCKED when invoice_date falls in a locked period', async () => {
    mockServiceClient.mockReturnValue(
      supabaseFor({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        suppliers: { data: SAMPLE_SUPPLIER, error: null },
        company_settings: { data: { accounting_method: 'accrual', bookkeeping_locked_through: '2026-12-31' }, error: null },
        fiscal_periods: { data: { id: 'fp-1', is_closed: false, locked_at: null }, error: null },
        idempotency_keys: { data: null, error: null },
      }).supabase,
    )
    const res = await createSI(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/supplier-invoices`, {
        method: 'POST',
        body: JSON.stringify(validBody),
      }),
      companyParams(COMPANY_ID),
    )
    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('PERIOD_LOCKED')
  })

  it('strict-mode: rolls back SI row when registration JE creation throws', async () => {
    mockedReg.mockRejectedValueOnce(new Error('engine boom'))
    mockServiceClient.mockReturnValue(
      supabaseFor({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        suppliers: { data: SAMPLE_SUPPLIER, error: null },
        company_settings: { data: { accounting_method: 'accrual' }, error: null },
        fiscal_periods: { data: { id: 'fp-1', is_closed: false, locked_at: null }, error: null },
        supplier_invoices: { data: SAMPLE_SI, error: null },
        supplier_invoice_items: { data: null, error: null },
        idempotency_keys: { data: null, error: null },
      }).supabase,
    )
    const res = await createSI(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/supplier-invoices`, {
        method: 'POST',
        body: JSON.stringify(validBody),
      }),
      companyParams(COMPANY_ID),
    )
    expect(res.status).toBe(500)
    const body = await res.json()
    expect(body.error.code).toBe('SI_CREATE_FAILED')
    expect(body.error.details.step).toBe('registration_journal_entry')
  })

  it('keeps the Idempotency-Key of a registration whose invoice stays, so a retry registers no second one', async () => {
    mockedReg.mockRejectedValue(new Error('engine boom'))
    const keys = createIdempotencyKeysFake()
    const mock = supabaseFor({
      company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      suppliers: { data: SAMPLE_SUPPLIER, error: null },
      company_settings: { data: { accounting_method: 'accrual' }, error: null },
      fiscal_periods: { data: { id: 'fp-1', is_closed: false, locked_at: null }, error: null },
      supplier_invoices: (chain) => (chain.some((c) => c.method === 'delete') ? { error: { message: 'connection reset' } } : { data: SAMPLE_SI }),
      'rpc:claim_idempotency_key': (chain) => keys.rpc('claim_idempotency_key', chain[0]!.args[0] as Record<string, unknown>),
    })
    const tableOf = mock.supabase.from.getMockImplementation()!
    mock.supabase.from.mockImplementation(((table: string) =>
      table === 'idempotency_keys' ? keys.table() : tableOf(table)) as never)
    mockServiceClient.mockReturnValue(mock.supabase)

    const register = async () => {
      const res = await createSI(
        makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/supplier-invoices`, {
          method: 'POST',
          body: JSON.stringify(validBody),
        }),
        companyParams(COMPANY_ID),
      )
      return { status: res.status, replayed: res.headers.get('Idempotent-Replayed'), error: (await res.json()).error }
    }
    const first = await register()
    expect(first).toMatchObject({
      status: 409,
      replayed: null,
      error: { code: 'SI_CREATE_KEPT_UNBOOKED', details: { supplier_invoice_id: SI_ID } },
    })
    // A stored refusal replays as 400 (v1IdempotentReplay), with the body it had.
    expect(await register()).toEqual({ status: 400, replayed: 'true', error: first.error })
    expect(mock.payloads('supplier_invoices', 'insert')).toHaveLength(1)
  })

  it('rolls back SI row and returns SI_CREATE_NO_FISCAL_PERIOD when no period covers invoice_date', async () => {
    // Engine returns null (not a throw) when no fiscal period covers the date.
    mockedReg.mockResolvedValueOnce(null)
    mockServiceClient.mockReturnValue(
      supabaseFor({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        suppliers: { data: SAMPLE_SUPPLIER, error: null },
        company_settings: { data: { accounting_method: 'accrual' }, error: null },
        fiscal_periods: { data: { id: 'fp-1', is_closed: false, locked_at: null }, error: null },
        supplier_invoices: { data: SAMPLE_SI, error: null },
        supplier_invoice_items: { data: null, error: null },
        idempotency_keys: { data: null, error: null },
      }).supabase,
    )
    const res = await createSI(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/supplier-invoices`, {
        method: 'POST',
        body: JSON.stringify(validBody),
      }),
      companyParams(COMPANY_ID),
    )
    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('SI_CREATE_NO_FISCAL_PERIOD')
  })

  it('returns a dry-run preview when ?dry_run=true', async () => {
    mockServiceClient.mockReturnValue(
      supabaseFor({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        suppliers: { data: SAMPLE_SUPPLIER, error: null },
        company_settings: { data: { accounting_method: 'accrual', bookkeeping_locked_through: null }, error: null },
        fiscal_periods: OPEN_PERIOD,
        idempotency_keys: { data: null, error: null },
      }).supabase,
    )
    const res = await createSI(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/supplier-invoices?dry_run=true`, {
        method: 'POST',
        body: JSON.stringify(validBody),
      }),
      companyParams(COMPANY_ID),
    )
    expect(res.status).toBe(200)
    expect(res.headers.get('X-Dry-Run')).toBe('true')
    expect(mockedReg).not.toHaveBeenCalled()
  })

  describe('advice that never refuses: a reused payment reference and a filed momsdeklaration', () => {
    const REUSED = {
      invoice: {
        id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
        supplier_invoice_number: '2026-1100',
        arrival_number: 40,
        invoice_date: '2026-04-10',
        total: 1250,
        currency: 'SEK',
        ore_rounding: null,
        status: 'paid',
        voucher: { journal_entry_id: JE_ID, label: 'A71' },
        payment: { state: 'paid', paid_at: '2026-05-02' },
      },
      count: 1,
      twin: false,
    }
    const NOTICE = {
      reused: REUSED,
      message_sv: 'Referensen används redan på faktura 2026-1100 (2026-04-10, 1 250,00 kr), verifikat A71. Den är betald 2026-05-02.',
      message_en: 'The reference is already on invoice 2026-1100 (2026-04-10, 1 250,00 kr), verifikat A71. It was paid on 2026-05-02.',
    }
    const FILED = {
      code: 'VAT_PERIOD_ALREADY_FILED',
      message_sv: 'Bokföringen ändrar underlaget för en momsdeklaration som redan är inlämnad: 2026-Q2 (inlämnad 2026-08-12). Bokför du ändå kan deklarationen behöva rättas.',
      message_en: 'The booking changes the figures behind a VAT return already filed: 2026-Q2 (filed 2026-08-12). If it is made, the return may need correcting.',
      details: {
        entry_date: '2026-05-10',
        filed_periods: [{ tax_period: '2026-Q2', period_start: '2026-04-01', period_end: '2026-06-30', filed_on: '2026-08-12', rutor_change: { ruta48: 250 } }],
      },
    }
    const withReference = { ...validBody, payment_reference: '7350 0123 4567' }
    const REUSED_WARNING = {
      code: 'SUPPLIER_INVOICE_REFERENCE_REUSED',
      message_sv: NOTICE.message_sv,
      message_en: NOTICE.message_en,
      supplier_invoice_id: REUSED.invoice.id,
      details: { payment_reference_reused: REUSED },
    }

    function client(overrides: Record<string, TableResp | TableResp[] | TableMockResolver> = {}) {
      return supabaseFor({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        suppliers: { data: SAMPLE_SUPPLIER, error: null },
        company_settings: { data: { accounting_method: 'accrual', bookkeeping_locked_through: null }, error: null },
        fiscal_periods: OPEN_PERIOD,
        chart_of_accounts: chart(['5410', '2641', '2440']),
        supplier_invoices: { data: SAMPLE_SI, error: null },
        supplier_invoice_items: { data: null, error: null },
        journal_entries: {
          data: [
            {
              entry_date: '2026-05-10',
              lines: [
                { account_number: '5410', debit_amount: 1000, credit_amount: 0 },
                { account_number: '2641', debit_amount: 250, credit_amount: 0 },
                { account_number: '2440', debit_amount: 0, credit_amount: 1250 },
              ],
            },
          ],
          error: null,
        },
        idempotency_keys: { data: null, error: null },
        ...overrides,
      })
    }
    const post = (body: Record<string, unknown>, query = '') =>
      createSI(
        makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/supplier-invoices${query}`, { method: 'POST', body: JSON.stringify(body) }),
        companyParams(COMPANY_ID),
      )

    it('a dry run carries the reused reference, naming the other invoice, and is never a 409', async () => {
      mockServiceClient.mockReturnValue(client().supabase)
      advice.referenceReuseNotice.mockResolvedValue(NOTICE)

      const res = await post(withReference, '?dry_run=true')

      expect(res.status).toBe(200)
      const body = await res.json()
      expect(body.meta.warnings).toEqual([REUSED_WARNING])
      expect(advice.referenceReuseNotice).toHaveBeenCalledWith(
        expect.anything(),
        COMPANY_ID,
        {
          supplierId: SUPPLIER_ID,
          number: '2026-1234',
          reference: '7350 0123 4567',
          invoiceDate: '2026-05-10',
          total: 1250,
          currency: 'SEK',
          ore_rounding: null,
          paidPrivately: false,
        },
        expect.anything(),
      )
      expect(mockedReg).not.toHaveBeenCalled()
    })

    it('the registration carries it too, leaving the invoice it just registered out of the lookup', async () => {
      mockServiceClient.mockReturnValue(client().supabase)
      advice.referenceReuseNotice.mockResolvedValue(NOTICE)

      const res = await post(withReference)

      expect(res.status).toBe(201)
      expect(mockedReg).toHaveBeenCalledTimes(1)
      const body = await res.json()
      expect(body.meta.warnings).toEqual([REUSED_WARNING])
      expect(advice.referenceReuseNotice).toHaveBeenCalledWith(
        expect.anything(),
        COMPANY_ID,
        expect.objectContaining({ supplierId: SUPPLIER_ID, reference: '7350 0123 4567', excludeInvoiceId: SI_ID }),
        expect.anything(),
      )
    })

    it('a verifikat in a filed momsperiod is registered and says so, on the dry run and on the registration', async () => {
      advice.filedPeriodVoucherWarning.mockResolvedValue(FILED)
      const filedWarning = {
        code: 'VAT_PERIOD_ALREADY_FILED',
        message_sv: FILED.message_sv,
        message_en: FILED.message_en,
        details: { filed_periods: FILED.details.filed_periods },
      }

      mockServiceClient.mockReturnValue(client().supabase)
      const dry = await post(validBody, '?dry_run=true')
      expect(dry.status).toBe(200)
      expect((await dry.json()).meta.warnings).toEqual([filedWarning])
      expect(advice.filedPeriodVoucherWarning).toHaveBeenLastCalledWith(
        expect.anything(),
        COMPANY_ID,
        expect.objectContaining({ entry_date: '2026-05-10', lines: expect.arrayContaining([expect.objectContaining({ account_number: '2641', debit_amount: 250 })]) }),
        'booking',
      )

      mockServiceClient.mockReturnValue(client().supabase)
      const created = await post(validBody)
      expect(created.status).toBe(201)
      expect((await created.json()).meta.warnings).toEqual([filedWarning])
    })

    // ML 13 kap. 22 §. Under kontantmetoden the payment books the invoice, and nothing asks again then.
    it.each(['accrual', 'cash'])('says that all the moms on a leased personbil is deducted, on the dry run and on the registration (%s)', async (accounting_method) => {
      const leasing = { ...validBody, items: [{ description: 'Billeasing', amount: 1000, account_number: '5615', vat_rate: 0.25 }] }
      const tables = {
        company_settings: { data: { accounting_method, bookkeeping_locked_through: null }, error: null },
        chart_of_accounts: chart(['5615', '2641', '2440']),
        journal_entries: {
          data: accounting_method === 'cash' ? [] : [
            {
              entry_date: '2026-05-10',
              lines: [
                { account_number: '5615', debit_amount: 1000, credit_amount: 0 },
                { account_number: '2641', debit_amount: 250, credit_amount: 0 },
                { account_number: '2440', debit_amount: 0, credit_amount: 1250 },
              ],
            },
          ],
          error: null,
        },
      }
      const codes = async (res: Response) => ((await res.json()).meta.warnings ?? []).map((w: { code: string }) => w.code)

      mockServiceClient.mockReturnValue(client(tables).supabase)
      const dry = await post(leasing, '?dry_run=true')
      expect(dry.status).toBe(200)
      expect(await codes(dry)).toEqual(['PERSONBIL_VAT_ABOVE_HALF'])

      mockServiceClient.mockReturnValue(client(tables).supabase)
      const created = await post(leasing)
      expect(created.status).toBe(201)
      expect(await codes(created)).toEqual(['PERSONBIL_VAT_ABOVE_HALF'])

      // Half the moms, the rest on the cost: nothing to say.
      mockServiceClient.mockReturnValue(client(tables).supabase)
      const half = await post({ ...leasing, items: [{ description: 'Billeasing', amount: 1125, account_number: '5615', vat_rate: 0.25, vat_amount: 125 }] }, '?dry_run=true')
      expect(half.status).toBe(200)
      expect(await codes(half)).toEqual([])
    })

    it('says it of an invoice in another currency too, in kronor at its own rate', async () => {
      const inEuro = { ...validBody, currency: 'EUR', exchange_rate: 11, items: [{ description: 'Billeasing', amount: 100, account_number: '5615', vat_rate: 0.25 }] }
      mockServiceClient.mockReturnValue(
        client({
          company_settings: { data: { accounting_method: 'cash', bookkeeping_locked_through: null }, error: null },
          chart_of_accounts: chart(['5615', '2641', '2440']),
        }).supabase,
      )
      const res = await post(inEuro, '?dry_run=true')
      expect(res.status).toBe(200)
      const [warning] = (await res.json()).meta.warnings ?? []
      expect(warning).toMatchObject({ code: 'PERSONBIL_VAT_ABOVE_HALF' })
      expect(warning.message_sv).toContain('275')
    })

    it("hands the notice the invoice's öresavrundning and whether a person paid it, as the editor reads them", async () => {
      mockServiceClient.mockReturnValue(client().supabase)
      const rounded = {
        ...withReference,
        ore_rounding: true,
        items: [{ description: 'Office supplies', amount: 987.65, account_number: '5410', vat_rate: 0.25 }],
      }

      const res = await post(rounded, '?dry_run=true')

      expect(res.status).toBe(200)
      expect((await res.json()).data.preview.total).toBe(1234.56)
      expect(advice.referenceReuseNotice).toHaveBeenCalledWith(
        expect.anything(),
        COMPANY_ID,
        expect.objectContaining({ total: 1234.56, ore_rounding: true, paidPrivately: false }),
        expect.anything(),
      )

      mockServiceClient.mockReturnValue(
        client({ companies: { data: { entity_type: 'aktiebolag' }, error: null }, chart_of_accounts: chart(['5410', '2641', '2893']) }).supabase,
      )
      const paid = await post({ ...withReference, paid_with_private_funds: true }, '?dry_run=true')
      expect(paid.status).toBe(200)
      expect(advice.referenceReuseNotice).toHaveBeenLastCalledWith(
        expect.anything(),
        COMPANY_ID,
        expect.objectContaining({ paidPrivately: true }),
        expect.anything(),
      )
    })
  })

  describe('dry run: the would-be verifikat and its accounts (crm#1536)', () => {
    function dryRunClient(overrides: Record<string, TableResp | TableResp[] | TableMockResolver> = {}) {
      const mock = supabaseFor({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        suppliers: { data: SAMPLE_SUPPLIER, error: null },
        company_settings: { data: { accounting_method: 'accrual', bookkeeping_locked_through: null }, error: null },
        fiscal_periods: OPEN_PERIOD,
        chart_of_accounts: chart(['5410', '2641', '2440']),
        idempotency_keys: { data: null, error: null },
        ...overrides,
      })
      mockServiceClient.mockReturnValue(mock.supabase)
      return mock
    }

    function dryRun(body: Record<string, unknown> = validBody) {
      return createSI(
        makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/supplier-invoices?dry_run=true`, {
          method: 'POST',
          body: JSON.stringify(body),
        }),
        companyParams(COMPANY_ID),
      )
    }

    const WRITES = new Set(['insert', 'update', 'upsert', 'delete'])
    const wrote = (mock: ReturnType<typeof supabaseFor>) =>
      mock.calls.some((c) => WRITES.has(c.method) && c.table !== 'idempotency_keys')

    it('answers the registration verifikat the commit would post, its accounts read from the active chart', async () => {
      const mock = dryRunClient()
      const res = await dryRun()
      expect(res.status).toBe(200)
      const preview = (await res.json()).data.preview
      expect(preview.verifikat).toEqual({
        entry_date: '2026-05-10',
        lines: [
          { account_number: '5410', debit_amount: 1000, credit_amount: 0 },
          { account_number: '2641', debit_amount: 250, credit_amount: 0 },
          { account_number: '2440', debit_amount: 0, credit_amount: 1250 },
        ],
        total_debit: 1250,
        total_credit: 1250,
      })
      const chartRead = mock.calls.find((c) => c.table === 'chart_of_accounts' && c.method === 'in')
      expect(chartRead?.args).toEqual(['account_number', ['5410', '2641', '2440']])
      expect(mock.calls).toContainEqual({ table: 'chart_of_accounts', method: 'eq', args: ['company_id', COMPANY_ID] })
      expect(mockedReg).not.toHaveBeenCalled()
      expect(wrote(mock)).toBe(false)
    })

    it("refuses a deactivated cost account with the commit's 400 ACCOUNTS_NOT_IN_CHART, writing nothing", async () => {
      const mock = dryRunClient({ chart_of_accounts: chart(['2641', '2440'], ['5410']) })
      const res = await dryRun()
      expect(res.status).toBe(400)
      const body = await res.json()
      expect(body.error.code).toBe('ACCOUNTS_NOT_IN_CHART')
      expect(body.error.details.account_numbers).toEqual(['5410'])
      expect(mockedReg).not.toHaveBeenCalled()
      expect(wrote(mock)).toBe(false)
      expect(mock.supabase.rpc).not.toHaveBeenCalledWith('get_next_arrival_number', expect.anything())
    })

    it('refuses an account outside BAS 2026 the same way', async () => {
      dryRunClient()
      const res = await dryRun({ ...validBody, items: [{ ...validBody.items[0], account_number: '5419' }] })
      expect(res.status).toBe(400)
      const body = await res.json()
      expect(body.error.code).toBe('ACCOUNTS_NOT_IN_CHART')
      expect(body.error.details.account_numbers).toEqual(['5419'])
    })

    it('lets a BAS account missing from the chart pass: the commit adds it', async () => {
      dryRunClient({ chart_of_accounts: chart(['2641', '2440']) })
      const res = await dryRun()
      expect(res.status).toBe(200)
      const preview = (await res.json()).data.preview
      expect(preview.verifikat.lines[0]).toMatchObject({ account_number: '5410', debit_amount: 1000 })
    })

    it('answers verifikat null and checks no account when the registration posts nothing (kontantmetoden)', async () => {
      const mock = dryRunClient({
        company_settings: { data: { accounting_method: 'cash', bookkeeping_locked_through: null }, error: null },
        chart_of_accounts: chart([], ['5410']),
      })
      const res = await dryRun()
      expect(res.status).toBe(200)
      const preview = (await res.json()).data.preview
      expect(preview.would_create_registration_journal_entry).toBe(false)
      expect(preview.verifikat).toBeNull()
      expect(mock.calls.some((c) => c.table === 'chart_of_accounts')).toBe(false)
    })

    it("a privately paid invoice previews the utlägg verifikat on the owner's 2893 and checks its accounts", async () => {
      const mock = dryRunClient({
        companies: { data: { entity_type: 'aktiebolag' }, error: null },
        chart_of_accounts: chart(['5410', '2641'], ['2893']),
      })
      const res = await dryRun({ ...validBody, paid_with_private_funds: true })
      expect(res.status).toBe(400)
      const body = await res.json()
      expect(body.error.code).toBe('ACCOUNTS_NOT_IN_CHART')
      expect(body.error.details.account_numbers).toEqual(['2893'])
      expect(mockRegisterExpenseClaim).not.toHaveBeenCalled()
      expect(wrote(mock)).toBe(false)

      dryRunClient({
        companies: { data: { entity_type: 'aktiebolag' }, error: null },
        chart_of_accounts: chart(['5410', '2641', '2893']),
      })
      const ok = await dryRun({ ...validBody, paid_with_private_funds: true })
      expect(ok.status).toBe(200)
      const preview = (await ok.json()).data.preview
      expect(preview.verifikat.lines).toEqual([
        { account_number: '5410', debit_amount: 1000, credit_amount: 0 },
        { account_number: '2641', debit_amount: 250, credit_amount: 0 },
        { account_number: '2893', debit_amount: 0, credit_amount: 1250 },
      ])
    })

    it('refuses with SI_CREATE_NO_FISCAL_PERIOD when no open fiscal year covers the date, as the commit does', async () => {
      dryRunClient({ fiscal_periods: { data: null, error: null } })
      const res = await dryRun()
      expect(res.status).toBe(400)
      expect((await res.json()).error.code).toBe('SI_CREATE_NO_FISCAL_PERIOD')
    })
  })

  it('rejects a non-Swedish VAT rate with 400 VALIDATION_ERROR', async () => {
    mockServiceClient.mockReturnValue(
      supabaseFor({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        suppliers: { data: SAMPLE_SUPPLIER, error: null },
        company_settings: { data: { accounting_method: 'accrual', bookkeeping_locked_through: null }, error: null },
        fiscal_periods: { data: { id: 'fp-1', is_closed: false, locked_at: null }, error: null },
        idempotency_keys: { data: null, error: null },
      }).supabase,
    )
    const res = await createSI(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/supplier-invoices`, {
        method: 'POST',
        body: JSON.stringify({
          ...validBody,
          items: [{ description: 'X', amount: 1000, account_number: '5410', vat_rate: 0.15 }],
        }),
      }),
      companyParams(COMPANY_ID),
    )
    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('VALIDATION_ERROR')
    // Since issue #310 the shared Zod schema rejects non-statutory rates
    // before the runtime ALLOWED_SV_VAT_RATES guard (kept as defense in
    // depth), so the details carry Zod issues instead of attempted_rate.
    const issues = body.error.details.issues as Array<{ field: string; message: string }>
    expect(issues.some((i) => i.field === 'items.0.vat_rate')).toBe(true)
    expect(issues.find((i) => i.field === 'items.0.vat_rate')!.message).toMatch(/decimal fraction/)
  })

  it('defaults vat_treatment to reverse_charge for eu_business suppliers', async () => {
    let insertedRow: Record<string, unknown> | null = null
    mockServiceClient.mockReturnValue({
      from: (table: string) => {
        if (table === 'suppliers') {
          return new Proxy({}, {
            get(_t, prop) {
              if (prop === 'then') {
                return (r: (v: unknown) => void) =>
                  r({ data: { ...SAMPLE_SUPPLIER, supplier_type: 'eu_business' }, error: null })
              }
              return () => new Proxy({}, this!)
            },
          })
        }
        if (table === 'supplier_invoices') {
          return new Proxy({}, {
            get(_t, prop) {
              if (prop === 'insert') {
                return (row: Record<string, unknown>) => {
                  insertedRow = row
                  return new Proxy({}, {
                    get(_t2, prop2) {
                      if (prop2 === 'then') {
                        return (r: (v: unknown) => void) => r({ data: SAMPLE_SI, error: null })
                      }
                      return () => new Proxy({}, this!)
                    },
                  })
                }
              }
              if (prop === 'then') {
                return (r: (v: unknown) => void) => r({ data: SAMPLE_SI, error: null })
              }
              return () => new Proxy({}, this!)
            },
          })
        }
        return new Proxy({}, {
          get(_t, prop) {
            if (prop === 'then') {
              const data = table === 'company_members'
                ? { company_id: COMPANY_ID, role: 'owner' }
                : table === 'fiscal_periods'
                  ? { id: 'fp-1', is_closed: false, locked_at: null }
                  : table === 'company_settings'
                    ? { bookkeeping_locked_through: null, accounting_method: 'accrual' }
                    : null
              return (r: (v: unknown) => void) => r({ data, error: null })
            }
            return () => new Proxy({}, this!)
          },
        })
      },
      rpc: vi.fn(() => Promise.resolve({ data: 42, error: null })),
    })

    const res = await createSI(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/supplier-invoices`, {
        method: 'POST',
        // No vat_treatment, no reverse_charge: supplier_type should drive
        // both. vat_rate: 0 because reverse-charge invoices must carry no
        // line-item VAT (buyer self-assesses).
        body: JSON.stringify({
          ...validBody,
          items: [
            { description: 'Office supplies', amount: 1000, account_number: '5410', vat_rate: 0 },
          ],
        }),
      }),
      companyParams(COMPANY_ID),
    )

    expect(res.status).toBe(201)
    expect(insertedRow).not.toBeNull()
    expect(insertedRow!.vat_treatment).toBe('reverse_charge')
    expect(insertedRow!.reverse_charge).toBe(true)
  })

  it('refuses reverse_charge_kind for a supplier that is not in another EU country (crm#1323)', async () => {
    mockServiceClient.mockReturnValue(
      supabaseFor({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        suppliers: { data: SAMPLE_SUPPLIER, error: null },
        company_settings: { data: { accounting_method: 'accrual', bookkeeping_locked_through: null }, error: null },
        fiscal_periods: { data: { id: 'fp-1', is_closed: false, locked_at: null }, error: null },
        idempotency_keys: { data: null, error: null },
      }).supabase,
    )
    const res = await createSI(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/supplier-invoices`, {
        method: 'POST',
        body: JSON.stringify({ ...validBody, reverse_charge_kind: 'eu_goods' }),
      }),
      companyParams(COMPANY_ID),
    )
    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('SI_CREATE_INVALID_INPUT')
  })

  it('rejects reverse_charge=true with non-zero item vat_rate (cross-field)', async () => {
    mockServiceClient.mockReturnValue(
      supabaseFor({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        suppliers: { data: SAMPLE_SUPPLIER, error: null },
        company_settings: { data: { accounting_method: 'accrual', bookkeeping_locked_through: null }, error: null },
        fiscal_periods: { data: { id: 'fp-1', is_closed: false, locked_at: null }, error: null },
        idempotency_keys: { data: null, error: null },
      }).supabase,
    )
    const res = await createSI(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/supplier-invoices`, {
        method: 'POST',
        body: JSON.stringify({
          ...validBody,
          reverse_charge: true,
          // item vat_rate still 0.25: must be 0 under reverse charge
        }),
      }),
      companyParams(COMPANY_ID),
    )
    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('VALIDATION_ERROR')
    expect(body.error.details.reverse_charge).toBe(true)
    expect(body.error.details.attempted_rate).toBe(0.25)
  })

  it('normalises vat_treatment to "reverse_charge" when reverse_charge resolves true', async () => {
    // Caller explicitly passes vat_treatment='standard_25' for an
    // eu_business supplier and omits reverse_charge. Supplier-type drives
    // reverse_charge=true; vat_treatment must follow.
    let insertedRow: Record<string, unknown> | null = null
    mockServiceClient.mockReturnValue({
      from: (table: string) => {
        if (table === 'suppliers') {
          return new Proxy({}, {
            get(_t, prop) {
              if (prop === 'then') {
                return (r: (v: unknown) => void) =>
                  r({ data: { ...SAMPLE_SUPPLIER, supplier_type: 'eu_business' }, error: null })
              }
              return () => new Proxy({}, this!)
            },
          })
        }
        if (table === 'supplier_invoices') {
          return new Proxy({}, {
            get(_t, prop) {
              if (prop === 'insert') {
                return (row: Record<string, unknown>) => {
                  insertedRow = row
                  return new Proxy({}, {
                    get(_t2, prop2) {
                      if (prop2 === 'then') {
                        return (r: (v: unknown) => void) => r({ data: SAMPLE_SI, error: null })
                      }
                      return () => new Proxy({}, this!)
                    },
                  })
                }
              }
              if (prop === 'then') {
                return (r: (v: unknown) => void) => r({ data: SAMPLE_SI, error: null })
              }
              return () => new Proxy({}, this!)
            },
          })
        }
        return new Proxy({}, {
          get(_t, prop) {
            if (prop === 'then') {
              const data = table === 'company_members'
                ? { company_id: COMPANY_ID, role: 'owner' }
                : table === 'fiscal_periods'
                  ? { id: 'fp-1', is_closed: false, locked_at: null }
                  : table === 'company_settings'
                    ? { bookkeeping_locked_through: null, accounting_method: 'accrual' }
                    : null
              return (r: (v: unknown) => void) => r({ data, error: null })
            }
            return () => new Proxy({}, this!)
          },
        })
      },
      rpc: vi.fn(() => Promise.resolve({ data: 42, error: null })),
    })

    const res = await createSI(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/supplier-invoices`, {
        method: 'POST',
        body: JSON.stringify({
          ...validBody,
          vat_treatment: 'standard_25',  // explicit but should be overridden
          items: [
            { description: 'Office supplies', amount: 1000, account_number: '5410', vat_rate: 0 },
          ],
        }),
      }),
      companyParams(COMPANY_ID),
    )

    expect(res.status).toBe(201)
    expect(insertedRow).not.toBeNull()
    // Even with explicit vat_treatment='standard_25', the resolved
    // reverse_charge=true forces normalisation to 'reverse_charge'.
    expect(insertedRow!.vat_treatment).toBe('reverse_charge')
    expect(insertedRow!.reverse_charge).toBe(true)
  })

  // Issue #2553: vat_treatment is a booking contract, not metadata. An
  // exempt or export purchase carries no Swedish moms, so nothing may reach
  // 2641 and an omitted vat_rate must derive 0 instead of the old 25 %.
  for (const treatment of ['exempt', 'export'] as const) {
    it(`rejects vat_treatment='${treatment}' with a non-zero item vat_rate`, async () => {
      mockServiceClient.mockReturnValue(
        supabaseFor({
          company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
          suppliers: { data: SAMPLE_SUPPLIER, error: null },
          company_settings: { data: { accounting_method: 'accrual', bookkeeping_locked_through: null }, error: null },
          fiscal_periods: { data: { id: 'fp-1', is_closed: false, locked_at: null }, error: null },
          idempotency_keys: { data: null, error: null },
        }).supabase,
      )
      const res = await createSI(
        makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/supplier-invoices`, {
          method: 'POST',
          // item vat_rate is 0.25 in validBody: contradicts the treatment.
          body: JSON.stringify({ ...validBody, vat_treatment: treatment }),
        }),
        companyParams(COMPANY_ID),
      )
      expect(res.status).toBe(400)
      const body = await res.json()
      expect(body.error.code).toBe('VALIDATION_ERROR')
    })

    it(`stores vat_rate 0 for vat_treatment='${treatment}' when the line omits it`, async () => {
      let insertedInvoice: Record<string, unknown> | null = null
      let insertedItems: Array<Record<string, unknown>> | null = null
      mockServiceClient.mockReturnValue({
        from: (table: string) => {
          if (table === 'supplier_invoices') {
            return new Proxy({}, {
              get(_t, prop) {
                if (prop === 'insert') {
                  return (row: Record<string, unknown>) => {
                    insertedInvoice = row
                    return new Proxy({}, {
                      get(_t2, prop2) {
                        if (prop2 === 'then') {
                          return (r: (v: unknown) => void) => r({ data: SAMPLE_SI, error: null })
                        }
                        return () => new Proxy({}, this!)
                      },
                    })
                  }
                }
                if (prop === 'then') {
                  return (r: (v: unknown) => void) => r({ data: SAMPLE_SI, error: null })
                }
                return () => new Proxy({}, this!)
              },
            })
          }
          if (table === 'supplier_invoice_items') {
            return new Proxy({}, {
              get(_t, prop) {
                if (prop === 'insert') {
                  return (rows: Array<Record<string, unknown>>) => {
                    insertedItems = rows
                    return new Proxy({}, {
                      get(_t2, prop2) {
                        if (prop2 === 'then') {
                          return (r: (v: unknown) => void) => r({ data: null, error: null })
                        }
                        return () => new Proxy({}, this!)
                      },
                    })
                  }
                }
                if (prop === 'then') {
                  return (r: (v: unknown) => void) => r({ data: null, error: null })
                }
                return () => new Proxy({}, this!)
              },
            })
          }
          return new Proxy({}, {
            get(_t, prop) {
              if (prop === 'then') {
                const data = table === 'company_members'
                  ? { company_id: COMPANY_ID, role: 'owner' }
                  : table === 'suppliers'
                    ? SAMPLE_SUPPLIER
                    : table === 'fiscal_periods'
                      ? { id: 'fp-1', is_closed: false, locked_at: null }
                      : table === 'company_settings'
                        ? { bookkeeping_locked_through: null, accounting_method: 'accrual' }
                        : null
                return (r: (v: unknown) => void) => r({ data, error: null })
              }
              return () => new Proxy({}, this!)
            },
          })
        },
        rpc: vi.fn(() => Promise.resolve({ data: 42, error: null })),
      })

      const res = await createSI(
        makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/supplier-invoices`, {
          method: 'POST',
          body: JSON.stringify({
            ...validBody,
            vat_treatment: treatment,
            // No vat_rate at all: the old fallback booked 25 % input VAT the
            // supplier never charged.
            items: [{ description: 'Bankavgift', amount: 1000, account_number: '6570' }],
          }),
        }),
        companyParams(COMPANY_ID),
      )

      expect(res.status).toBe(201)
      expect(insertedItems).not.toBeNull()
      expect(insertedItems![0].vat_rate).toBe(0)
      expect(insertedItems![0].vat_amount).toBe(0)
      expect(insertedInvoice).not.toBeNull()
      expect(insertedInvoice!.vat_treatment).toBe(treatment)
      expect(insertedInvoice!.vat_amount).toBe(0)
      // No VAT means the payable is the net.
      expect(insertedInvoice!.total).toBe(1000)
    })
  }

  it('persists default_dimensions + items[].dimensions and hands the item bags to the JE engine', async () => {
    let insertedInvoice: Record<string, unknown> | null = null
    let insertedItems: Array<Record<string, unknown>> | null = null
    mockServiceClient.mockReturnValue({
      from: (table: string) => {
        if (table === 'supplier_invoices') {
          return new Proxy({}, {
            get(_t, prop) {
              if (prop === 'insert') {
                return (row: Record<string, unknown>) => {
                  insertedInvoice = row
                  return new Proxy({}, {
                    get(_t2, prop2) {
                      if (prop2 === 'then') {
                        return (r: (v: unknown) => void) => r({ data: SAMPLE_SI, error: null })
                      }
                      return () => new Proxy({}, this!)
                    },
                  })
                }
              }
              if (prop === 'then') {
                return (r: (v: unknown) => void) => r({ data: SAMPLE_SI, error: null })
              }
              return () => new Proxy({}, this!)
            },
          })
        }
        if (table === 'supplier_invoice_items') {
          return new Proxy({}, {
            get(_t, prop) {
              if (prop === 'insert') {
                return (rows: Array<Record<string, unknown>>) => {
                  insertedItems = rows
                  return new Proxy({}, {
                    get(_t2, prop2) {
                      if (prop2 === 'then') {
                        return (r: (v: unknown) => void) => r({ data: null, error: null })
                      }
                      return () => new Proxy({}, this!)
                    },
                  })
                }
              }
              if (prop === 'then') {
                return (r: (v: unknown) => void) => r({ data: null, error: null })
              }
              return () => new Proxy({}, this!)
            },
          })
        }
        return new Proxy({}, {
          get(_t, prop) {
            if (prop === 'then') {
              const data = table === 'company_members'
                ? { company_id: COMPANY_ID, role: 'owner' }
                : table === 'suppliers'
                  ? SAMPLE_SUPPLIER
                  : table === 'fiscal_periods'
                    ? { id: 'fp-1', is_closed: false, locked_at: null }
                    : table === 'company_settings'
                      ? { bookkeeping_locked_through: null, accounting_method: 'accrual' }
                      : null
              return (r: (v: unknown) => void) => r({ data, error: null })
            }
            return () => new Proxy({}, this!)
          },
        })
      },
      rpc: vi.fn(() => Promise.resolve({ data: 42, error: null })),
    })

    const res = await createSI(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/supplier-invoices`, {
        method: 'POST',
        body: JSON.stringify({
          ...validBody,
          default_dimensions: { '6': 'P001' },
          items: [
            {
              description: 'Office supplies',
              amount: 1000,
              account_number: '5410',
              vat_rate: 0.25,
              dimensions: { '1': 'KS01' },
            },
          ],
        }),
      }),
      companyParams(COMPANY_ID),
    )

    expect(res.status).toBe(201)
    expect(insertedInvoice).not.toBeNull()
    expect(insertedInvoice!.default_dimensions).toEqual({ '6': 'P001' })
    expect(insertedItems).not.toBeNull()
    expect(insertedItems![0].dimensions).toEqual({ '1': 'KS01' })
    // The engine receives the item rows WITH their bags so the registration
    // JE expense lines are tagged (bag merge happens inside the generator).
    expect(mockedReg).toHaveBeenCalledTimes(1)
    const engineItems = mockedReg.mock.calls[0][4] as Array<{ dimensions?: Record<string, string> }>
    expect(engineItems[0].dimensions).toEqual({ '1': 'KS01' })
  })

  it('dry-run preview carries default_dimensions and per-item dimensions', async () => {
    mockServiceClient.mockReturnValue(
      supabaseFor({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        suppliers: { data: SAMPLE_SUPPLIER, error: null },
        company_settings: { data: { accounting_method: 'accrual', bookkeeping_locked_through: null }, error: null },
        fiscal_periods: OPEN_PERIOD,
        idempotency_keys: { data: null, error: null },
      }).supabase,
    )
    const res = await createSI(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/supplier-invoices?dry_run=true`, {
        method: 'POST',
        body: JSON.stringify({
          ...validBody,
          default_dimensions: { '6': 'P001' },
          items: [
            {
              description: 'Office supplies',
              amount: 1000,
              account_number: '5410',
              vat_rate: 0.25,
              dimensions: { '1': 'KS01' },
            },
          ],
        }),
      }),
      companyParams(COMPANY_ID),
    )
    expect(res.status).toBe(200)
    expect(res.headers.get('X-Dry-Run')).toBe('true')
    const body = await res.json()
    expect(body.data.preview.default_dimensions).toEqual({ '6': 'P001' })
    expect(body.data.preview.items[0].dimensions).toEqual({ '1': 'KS01' })
    // The verifikat lines carry the tags the commit books.
    expect(body.data.preview.verifikat.lines[0]).toMatchObject({ account_number: '5410', dimensions: { '6': 'P001', '1': 'KS01' } })
  })
})

describe('POST /api/v1/companies/:companyId/supplier-invoices: behaviour shared with the dashboard', () => {
  // These used to be validated by the schema and then dropped on this door;
  // the shared service (lib/supplier-invoices/create.ts) now honours them.
  const DOCUMENT_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
  let mock: ReturnType<typeof supabaseFor>

  const baseBody = {
    supplier_id: SUPPLIER_ID,
    supplier_invoice_number: '2026-SHARED',
    invoice_date: '2026-05-10',
    due_date: '2026-06-09',
    items: [
      { description: 'Office supplies', amount: 1000, account_number: '5410', vat_rate: 0.25 },
    ],
  }

  function install(overrides: Parameters<typeof supabaseFor>[0] = {}) {
    mock = supabaseFor({
      company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      suppliers: { data: SAMPLE_SUPPLIER, error: null },
      company_settings: { data: { accounting_method: 'accrual' }, error: null },
      fiscal_periods: { data: { id: 'fp-1', is_closed: false, locked_at: null }, error: null },
      supplier_invoices: { data: SAMPLE_SI, error: null },
      supplier_invoice_items: { data: [{ id: 'item-1', sort_order: 0 }], error: null },
      idempotency_keys: { data: null, error: null },
      ...overrides,
    })
    mockServiceClient.mockReturnValue(mock.supabase)
  }

  function post(body: Record<string, unknown>) {
    return createSI(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/supplier-invoices`, {
        method: 'POST',
        body: JSON.stringify(body),
      }),
      companyParams(COMPANY_ID),
    )
  }

  const siInsert = () => insertedRow(mock, 'supplier_invoices')

  beforeEach(() => {
    mockLinkToJournalEntry.mockResolvedValue({ id: DOCUMENT_ID })
    mockCreateSchedules.mockResolvedValue({ created: 1, failed: 0 })
  })

  it('stores document_id on the invoice and links it to the registration verifikat', async () => {
    install({
      document_attachments: { data: { id: DOCUMENT_ID, journal_entry_id: null }, error: null },
      // No supplier invoice uses the document yet; then the insert and refetch.
      supplier_invoices: [{ data: null, error: null }, { data: SAMPLE_SI, error: null }],
    })

    const res = await post({ ...baseBody, document_id: DOCUMENT_ID })

    expect(res.status).toBe(201)
    expect(siInsert()!.document_id).toBe(DOCUMENT_ID)
    expect(mockLinkToJournalEntry).toHaveBeenCalledWith(expect.anything(), COMPANY_ID, DOCUMENT_ID, 'je-reg-1', { link_basis: 'client_asserted', link_evidence: null })
  })

  it('refuses a document already linked to a verifikat with 400 SI_CREATE_INVALID_INPUT', async () => {
    install({
      document_attachments: { data: { id: DOCUMENT_ID, journal_entry_id: JE_ID }, error: null },
    })

    const res = await post({ ...baseBody, document_id: DOCUMENT_ID })

    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('SI_CREATE_INVALID_INPUT')
    expect(siInsert()).toBeUndefined()
    expect(mockedReg).not.toHaveBeenCalled()
    expect(mockLinkToJournalEntry).not.toHaveBeenCalled()
  })

  it("paid_with_private_funds books the owner's utlägg on 2893 (AB) through the claims writer", async () => {
    install({ companies: { data: { entity_type: 'aktiebolag' }, error: null } })
    mockRegisterExpenseClaim.mockResolvedValue({
      ok: true,
      claim: { id: 'claim-1', journal_entry_id: JE_ID, claimant_name: 'Ägare', liability_account: '2893' },
    })

    const res = await post({ ...baseBody, paid_with_private_funds: true })

    expect(res.status).toBe(201)
    // No 2440 registration: the utlägg verifikat is the only one.
    expect(mockedReg).not.toHaveBeenCalled()
    expect(mockRegisterExpenseClaim).toHaveBeenCalledTimes(1)
    const input = mockRegisterExpenseClaim.mock.calls[0][3] as {
      amount: number
      claimant_name?: string
      lines: Array<{ account_number: string; debit_amount: number; credit_amount: number }>
    }
    expect(input.amount).toBe(1250)
    expect(input.claimant_name).toBe('Ägare')
    const byAccount = Object.fromEntries(input.lines.map((l) => [l.account_number, l]))
    expect(byAccount['2893'].credit_amount).toBe(1250)
    expect(byAccount['5410'].debit_amount).toBe(1000)
    expect(byAccount['2641'].debit_amount).toBe(250)
    expect(byAccount['2440']).toBeUndefined()

    expect(siInsert()).toMatchObject({ status: 'paid', paid_with_private_funds: true, remaining_amount: 0 })
    const payment = insertedRow(mock, 'supplier_invoice_payments')
    expect(payment).toMatchObject({ journal_entry_id: JE_ID, amount: 1250 })
  })

  it('paid_with_private_funds with reverse charge books the utlägg with fiktiv moms (crm#1377)', async () => {
    install({
      companies: { data: { entity_type: 'aktiebolag' }, error: null },
      suppliers: { data: { ...SAMPLE_SUPPLIER, supplier_type: 'eu_business' }, error: null },
      supplier_invoices: {
        data: { ...SAMPLE_SI, status: 'paid', reverse_charge: true, vat_treatment: 'reverse_charge', vat_amount: 0, total: 1000 },
        error: null,
      },
      chart_of_accounts: { data: [], error: null },
    })
    mockRegisterExpenseClaim.mockResolvedValue({
      ok: true,
      claim: { id: 'claim-1', journal_entry_id: JE_ID, claimant_name: 'Ägare', liability_account: '2893' },
    })

    const res = await post({
      ...baseBody,
      paid_with_private_funds: true,
      reverse_charge: true,
      items: [{ description: 'Licens', amount: 1000, account_number: '6540', vat_rate: 0 }],
    })

    expect(res.status).toBe(201)
    expect(mockedReg).not.toHaveBeenCalled()
    const input = mockRegisterExpenseClaim.mock.calls[0][3] as {
      amount: number
      lines: Array<{ account_number: string; debit_amount: number; credit_amount: number }>
    }
    expect(input.amount).toBe(1000)
    const byAccount = Object.fromEntries(input.lines.map((l) => [l.account_number, l]))
    expect(byAccount['6540'].debit_amount).toBe(1000)
    expect(byAccount['2645'].debit_amount).toBe(250)
    expect(byAccount['2614'].credit_amount).toBe(250)
    expect(byAccount['4535'].debit_amount).toBe(1000)
    expect(byAccount['4598'].credit_amount).toBe(1000)
    expect(byAccount['2641']).toBeUndefined()
    expect(byAccount['2893'].credit_amount).toBe(1000)
    expect(siInsert()).toMatchObject({ status: 'paid', paid_with_private_funds: true, reverse_charge: true, total: 1000 })
  })

  it('periodisering items get accrual schedules under faktureringsmetoden', async () => {
    install()

    const res = await post({
      ...baseBody,
      items: [
        {
          description: 'Licens 12 mån',
          amount: 12000,
          account_number: '6540',
          vat_rate: 0.25,
          accrual_period_start: '2026-05-01',
          accrual_period_end: '2027-04-30',
        },
      ],
    })

    expect(res.status).toBe(201)
    expect(mockCreateSchedules).toHaveBeenCalledTimes(1)
    const [, companyArg, userArg, , itemsArg, entryArg] = mockCreateSchedules.mock.calls[0]
    expect(companyArg).toBe(COMPANY_ID)
    expect(userArg).toBe(USER_ID)
    expect(entryArg).toBe('je-reg-1')
    const [item] = itemsArg as Array<Record<string, unknown>>
    expect(item.id).toBe('item-1')
    expect(item.accrual_period_start).toBe('2026-05-01')
    expect(item.accrual_period_end).toBe('2027-04-30')
    // Balance account defaulted from the cost account's BAS convention.
    expect(typeof item.accrual_balance_account).toBe('string')
    // The answer is read back from the stored rows: the period comes with them.
    expect(mock.payloads('supplier_invoices', 'select')).toContainEqual(
      expect.stringMatching(
        /items:supplier_invoice_items\([^)]*accrual_period_start, accrual_period_end, accrual_balance_account/,
      ),
    )
  })

  it('documents no more than it answers when the registered invoice cannot be read back', async () => {
    const isRefetch = (chain: Parameters<TableMockResolver>[0]) =>
      chain.some((c) => c.method === 'select' && String(c.args[0]).includes('items:supplier_invoice_items('))
    install({ supplier_invoices: (chain) => ({ data: isRefetch(chain) ? null : SAMPLE_SI, error: null }) })

    const res = await post(baseBody)

    expect(res.status).toBe(201)
    const [row] = (await res.json()).data.items
    expect(row).not.toHaveProperty('id')
    const create = listEndpoints().find((ep) => ep.operation === 'supplier-invoices.create')!
    const documented = responseJsonSchema(create).properties!.data!.properties!.items!.items!
    expect(documented.required).toContain('line_total')
    expect(documented.required!.filter((field) => !(field in row))).toEqual([])
  })

  it('an upplupen kostnad (29xx) books, and a month that could not post comes back as a warning', async () => {
    install()
    mockCreateSchedules.mockResolvedValueOnce({ created: 1, failed: 0, releasesFailed: 1 })

    const res = await post({
      ...baseBody,
      items: [
        {
          description: 'El februari-april',
          amount: 3000,
          account_number: '5020',
          vat_rate: 0.25,
          accrual_period_start: '2026-02-01',
          accrual_period_end: '2026-04-30',
          accrual_balance_account: '2990',
        },
      ],
    })

    expect(res.status).toBe(201)
    const [item] = mockCreateSchedules.mock.calls[0][4] as Array<Record<string, unknown>>
    expect(item.accrual_balance_account).toBe('2990')
    const body = await res.json()
    expect(body.meta.warnings?.map((w: { code: string }) => w.code)).toContain('ACCRUAL_RELEASE_FAILED')
  })

  it('an upplupen kostnad on a locked month is refused with SI_ACCRUED_COST_PERIOD_LOCKED and nothing written', async () => {
    install({
      company_settings: {
        data: { accounting_method: 'accrual', bookkeeping_locked_through: '2026-03-31' },
        error: null,
      },
    })

    const res = await post({
      ...baseBody,
      items: [
        {
          description: 'El februari-april',
          amount: 3000,
          account_number: '5020',
          vat_rate: 0.25,
          accrual_period_start: '2026-02-01',
          accrual_period_end: '2026-04-30',
          accrual_balance_account: '2990',
        },
      ],
    })

    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('SI_ACCRUED_COST_PERIOD_LOCKED')
    expect(body.error.details.blocked.map((b: { date: string }) => b.date)).toEqual(['2026-02-28', '2026-03-31'])
    expect(siInsert()).toBeUndefined()
    expect(mockedReg).not.toHaveBeenCalled()
  })

  it('a 29xx period reaching the invoice month is a 400 asking for a split', async () => {
    install()

    const res = await post({
      ...baseBody,
      items: [
        {
          description: 'El april-maj',
          amount: 3000,
          account_number: '5020',
          vat_rate: 0.25,
          accrual_period_start: '2026-04-01',
          accrual_period_end: '2026-05-31',
          accrual_balance_account: '2990',
        },
      ],
    })

    expect(res.status).toBe(400)
    expect(mockedReg).not.toHaveBeenCalled()
  })

  it('a company that is not VAT-registered cannot book a line with moms (400 SI_CREATE_INVALID_INPUT)', async () => {
    install({
      company_settings: { data: { accounting_method: 'accrual', vat_registered: false }, error: null },
    })

    const res = await post(baseBody)

    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('SI_CREATE_INVALID_INPUT')
    // A client reads which rule refused it, in both languages (#96).
    expect(body.error.details.reason).toBe('vat_on_non_vat_registered')
    expect(body.error.message).toContain('inte momsregistrerat')
    expect(body.error.message_en).toMatch(/not VAT-registered/)
    expect(siInsert()).toBeUndefined()
    expect(mockedReg).not.toHaveBeenCalled()
  })

  it('persists an items[].vat_amount override instead of line_total × vat_rate', async () => {
    install()

    const res = await post({
      ...baseBody,
      items: [
        { description: 'Leasing personbil', amount: 1000, account_number: '5615', vat_rate: 0.25, vat_amount: 125 },
      ],
    })

    expect(res.status).toBe(201)
    expect(siInsert()).toMatchObject({ vat_amount: 125, total: 1125 })
    const engineItems = mockedReg.mock.calls[0][4] as Array<{ vat_amount: number; vat_rate: number }>
    expect(engineItems[0].vat_amount).toBe(125)
    expect(engineItems[0].vat_rate).toBe(0.25)
  })

  // crm#1367: VAT per rate as the invoice states it.
  const selfBillItems = [
    { description: 'Flexintäkt', amount: 17564.15, account_number: '4010', vat_rate: 0.25 },
    { description: 'Handelsavgift', amount: -2107.7, account_number: '4010', vat_rate: 0.25 },
  ]

  it('books the vat_breakdown the invoice states within the per-line rounding', async () => {
    install()

    const res = await post({ ...baseBody, items: selfBillItems, vat_breakdown: [{ vat_rate: 0.25, vat_amount: 3864.11 }] })

    expect(res.status).toBe(201)
    expect(siInsert()).toMatchObject({ vat_amount: 3864.11, total: 19320.56 })
  })

  it('returns 400 VAT_BREAKDOWN_MISMATCH and writes nothing for a stated VAT further off', async () => {
    install()

    const res = await post({ ...baseBody, items: selfBillItems, vat_breakdown: [{ vat_rate: 0.25, vat_amount: 3900 }] })

    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('VAT_BREAKDOWN_MISMATCH')
    expect(body.error.details).toMatchObject({ rate: 0.25, stated: 3900, computed: 3864.11, reason: 'outside_tolerance' })
    expect(siInsert()).toBeUndefined()
    expect(mockedReg).not.toHaveBeenCalled()
  })
})

describe('POST /api/v1/companies/:companyId/supplier-invoices: exchange rate + SEK amounts', () => {
  let mock: ReturnType<typeof supabaseFor>

  const validBody = {
    supplier_id: SUPPLIER_ID,
    supplier_invoice_number: '2026-FX',
    invoice_date: '2026-05-10',
    due_date: '2026-06-09',
    items: [
      { description: 'Cloud hosting', amount: 1000, account_number: '5410', vat_rate: 0.25 },
    ],
  }

  function installSupabase() {
    mock = supabaseFor({
      company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      suppliers: { data: SAMPLE_SUPPLIER, error: null },
      company_settings: { data: { accounting_method: 'cash' }, error: null },
      fiscal_periods: { data: { id: 'fp-1', is_closed: false, locked_at: null }, error: null },
      supplier_invoices: { data: SAMPLE_SI, error: null },
      supplier_invoice_items: { data: null, error: null },
      idempotency_keys: { data: null, error: null },
    })
    mockServiceClient.mockReturnValue(mock.supabase)
  }

  const siInsert = () => insertedRow(mock, 'supplier_invoices')

  function post(body: Record<string, unknown>) {
    return createSI(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/supplier-invoices`, {
        method: 'POST',
        body: JSON.stringify(body),
      }),
      companyParams(COMPANY_ID),
    )
  }

  beforeEach(() => {
    mockFetchExchangeRate.mockReset()
    installSupabase()
  })

  it('returns 401 UNAUTHORIZED when the API key is rejected', async () => {
    mockValidate.mockResolvedValue({ error: 'invalid api key', status: 401 })
    const res = await post(validBody)
    expect(res.status).toBe(401)
    const body = await res.json()
    expect(body.error.code).toBe('UNAUTHORIZED')
    expect(mockFetchExchangeRate).not.toHaveBeenCalled()
  })

  it('returns 400 VALIDATION_ERROR when the body is malformed', async () => {
    const res = await post({ ...validBody, invoice_date: '10/05/2026' })
    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('VALIDATION_ERROR')
  })

  it('returns 404 SUPPLIER_NOT_FOUND before any rate lookup', async () => {
    mock = supabaseFor({
      company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      suppliers: { data: null, error: null },
    })
    mockServiceClient.mockReturnValue(mock.supabase)
    const res = await post({ ...validBody, currency: 'EUR' })
    expect(res.status).toBe(404)
    const body = await res.json()
    expect(body.error.code).toBe('SUPPLIER_NOT_FOUND')
    expect(mockFetchExchangeRate).not.toHaveBeenCalled()
  })

  it('populates total_sek for a SEK invoice without touching Riksbanken', async () => {
    const res = await post(validBody)
    expect(res.status).toBe(201)

    const payload = siInsert()
    expect(payload).toBeDefined()
    expect(payload!.subtotal_sek).toBe(1000)
    expect(payload!.vat_amount_sek).toBe(250)
    expect(payload!.total_sek).toBe(1250)
    expect(payload!.total_sek).toBe(payload!.total)
    expect(payload!.exchange_rate).toBeNull()
    expect(payload!.exchange_rate_date).toBeNull()
    expect(mockFetchExchangeRate).not.toHaveBeenCalled()
  })

  it('honours a caller-supplied rate on a foreign invoice', async () => {
    const res = await post({
      ...validBody,
      currency: 'USD',
      exchange_rate: 10.5,
      // SAMPLE_SUPPLIER is a Swedish business, so reverse_charge stays off and
      // the 25 % line VAT is legal here.
    })
    expect(res.status).toBe(201)

    const payload = siInsert()
    expect(payload!.currency).toBe('USD')
    expect(payload!.exchange_rate).toBe(10.5)
    expect(payload!.subtotal_sek).toBe(10500)
    expect(payload!.vat_amount_sek).toBe(2625)
    expect(payload!.total_sek).toBe(13125)
    expect(mockFetchExchangeRate).not.toHaveBeenCalled()
  })

  it('fetches the invoice-date rate when the agent omits exchange_rate', async () => {
    mockFetchExchangeRate.mockResolvedValue({ currency: 'EUR', rate: 11.4, date: '2026-05-08' })

    const res = await post({ ...validBody, currency: 'EUR' })
    expect(res.status).toBe(201)

    expect(mockFetchExchangeRate).toHaveBeenCalledTimes(1)
    const [currencyArg, dateArg, clientArg] = mockFetchExchangeRate.mock.calls[0]
    expect(currencyArg).toBe('EUR')
    expect((dateArg as Date).toISOString().slice(0, 10)).toBe('2026-05-10')
    // Passed through so the shared exchange_rates cache is read and written.
    expect(clientArg).toBeDefined()

    const payload = siInsert()
    expect(payload!.exchange_rate).toBe(11.4)
    expect(payload!.exchange_rate_date).toBe('2026-05-08')
    expect(payload!.total_sek).toBe(14250)
  })

  it('refuses the create with 400 SI_FX_RATE_MISSING when no rate can be resolved', async () => {
    mockFetchExchangeRate.mockResolvedValue(null)

    const res = await post({ ...validBody, currency: 'EUR' })
    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('SI_FX_RATE_MISSING')
    expect(body.error.details.currency).toBe('EUR')
    // No row, no ankomstnummer, no verifikat: a NULL-rate row would only
    // relocate the failure into the booking path.
    expect(siInsert()).toBeUndefined()
    expect(mockedReg).not.toHaveBeenCalled()
  })

  it('surfaces the same refusal in a dry run', async () => {
    mockFetchExchangeRate.mockResolvedValue(null)

    const res = await createSI(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/supplier-invoices?dry_run=true`, {
        method: 'POST',
        body: JSON.stringify({ ...validBody, currency: 'EUR' }),
      }),
      companyParams(COMPANY_ID),
    )
    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('SI_FX_RATE_MISSING')
  })

  // v1 shares CreateSupplierInvoiceSchema with POST /api/supplier-invoices and
  // the inbox convert route, so the constraint mirror is enforced identically
  // on all three. These pin that agreement: an agent posting a pasted total
  // where a rate belongs gets a structured 400, never a 23514-driven 500.
  it('rejects an out-of-range exchange rate with 400 VALIDATION_ERROR, not a 500', async () => {
    const res = await post({ ...validBody, currency: 'EUR', exchange_rate: 250000 })
    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('VALIDATION_ERROR')
    const issue = body.error.details.issues.find(
      (i: { field: string }) => i.field === 'exchange_rate',
    )
    expect(issue?.message).toContain('100 000')
    expect(siInsert()).toBeUndefined()
    expect(mockedReg).not.toHaveBeenCalled()
    expect(mockFetchExchangeRate).not.toHaveBeenCalled()
  })

  it('rejects exactly 100000: the CHECK bound is exclusive', async () => {
    const res = await post({ ...validBody, currency: 'EUR', exchange_rate: 100000 })
    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('VALIDATION_ERROR')
    expect(siInsert()).toBeUndefined()
  })

  it('accepts 99999.99, the largest rate the CHECK allows', async () => {
    const res = await post({ ...validBody, currency: 'EUR', exchange_rate: 99999.99 })
    expect(res.status).toBe(201)
    expect(siInsert()!.exchange_rate).toBe(99999.99)
  })

  it('rejects a zero or negative rate the same way', async () => {
    for (const rate of [0, -11.5]) {
      const res = await post({ ...validBody, currency: 'EUR', exchange_rate: rate })
      expect(res.status).toBe(400)
      const body = await res.json()
      expect(body.error.code).toBe('VALIDATION_ERROR')
      expect(siInsert()).toBeUndefined()
    }
  })
})

describe('PATCH /api/v1/companies/:companyId/supplier-invoices/:id', () => {
  it('updates a registered SI', async () => {
    const updated = { ...SAMPLE_SI, payment_reference: 'OCR-9999' }
    mockServiceClient.mockReturnValue(
      supabaseFor({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        supplier_invoices: { data: updated, error: null },
        idempotency_keys: { data: null, error: null },
      }).supabase,
    )
    const res = await updateSI(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/supplier-invoices/${SI_ID}`, {
        method: 'PATCH',
        body: JSON.stringify({ payment_reference: 'OCR-9999' }),
      }),
      detailParams(COMPANY_ID, SI_ID),
    )
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.payment_reference).toBe('OCR-9999')
  })

  it('refuses to update an approved SI (400 SI_NOT_DRAFT)', async () => {
    mockServiceClient.mockReturnValue(
      supabaseFor({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        supplier_invoices: { data: { ...SAMPLE_SI, status: 'approved' }, error: null },
        idempotency_keys: { data: null, error: null },
      }).supabase,
    )
    const res = await updateSI(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/supplier-invoices/${SI_ID}`, {
        method: 'PATCH',
        body: JSON.stringify({ payment_reference: 'OCR-9999' }),
      }),
      detailParams(COMPANY_ID, SI_ID),
    )
    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('SI_NOT_DRAFT')
  })

  // #1230: the shared guard has to hold on the API-key path too, not just in
  // the dashboard route: invoice_date is the posted entry's entry_date and
  // supplier_invoice_number is in its description.
  it('refuses to move invoice_date on an SI that already has a registration verifikat', async () => {
    mockServiceClient.mockReturnValue(
      supabaseFor({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        supplier_invoices: {
          data: { ...SAMPLE_SI, registration_journal_entry_id: JE_ID },
          error: null,
        },
        idempotency_keys: { data: null, error: null },
      }).supabase,
    )
    const res = await updateSI(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/supplier-invoices/${SI_ID}`, {
        method: 'PATCH',
        body: JSON.stringify({ invoice_date: '2026-06-01' }),
      }),
      detailParams(COMPANY_ID, SI_ID),
    )
    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('SI_EDIT_VERIFIKAT_LOCKED')
    expect(body.error.details.fields).toEqual(['invoice_date'])
  })

  it('still patches due_date on a booked SI, and accepts unchanged verifikat fields', async () => {
    const booked = { ...SAMPLE_SI, registration_journal_entry_id: JE_ID }
    mockServiceClient.mockReturnValue(
      supabaseFor({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        supplier_invoices: { data: { ...booked, due_date: '2026-07-31' }, error: null },
        idempotency_keys: { data: null, error: null },
      }).supabase,
    )
    const res = await updateSI(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/supplier-invoices/${SI_ID}`, {
        method: 'PATCH',
        body: JSON.stringify({
          due_date: '2026-07-31',
          invoice_date: SAMPLE_SI.invoice_date,
          supplier_invoice_number: SAMPLE_SI.supplier_invoice_number,
        }),
      }),
      detailParams(COMPANY_ID, SI_ID),
    )
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.due_date).toBe('2026-07-31')
  })

  it('reports the lock, not a generic race, when a registration entry lands mid-flight', async () => {
    // Queue: pre-flight read (unbooked) -> pinned update matches nothing ->
    // re-read shows the entry that landed in between.
    mockServiceClient.mockReturnValue(
      supabaseFor({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        supplier_invoices: [
          { data: SAMPLE_SI, error: null },
          { data: null, error: null },
          { data: { ...SAMPLE_SI, registration_journal_entry_id: JE_ID }, error: null },
        ],
        idempotency_keys: { data: null, error: null },
      }).supabase,
    )
    const res = await updateSI(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/supplier-invoices/${SI_ID}`, {
        method: 'PATCH',
        body: JSON.stringify({ invoice_date: '2026-06-01' }),
      }),
      detailParams(COMPANY_ID, SI_ID),
    )
    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('SI_EDIT_VERIFIKAT_LOCKED')
    expect(body.error.details.reason).toBe('race')
  })

  // The rules moved into lib/supplier-invoices/update-header.ts (crm#1848);
  // the four below pin what this endpoint answered before the move.
  function patchSI(rows: unknown, body: Record<string, unknown>, query = '', others: Record<string, TableResp> = {}) {
    const mock = supabaseFor({
      company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      supplier_invoices: rows as TableResp | TableResp[],
      idempotency_keys: { data: null, error: null },
      ...others,
    })
    mockServiceClient.mockReturnValue(mock.supabase)
    const response = updateSI(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/supplier-invoices/${SI_ID}${query}`, {
        method: 'PATCH',
        body: JSON.stringify(body),
      }),
      detailParams(COMPANY_ID, SI_ID),
    )
    return { mock, response }
  }

  it('a dry run answers the merged record alone and writes nothing', async () => {
    const { mock, response } = patchSI({ data: SAMPLE_SI, error: null }, { due_date: '2026-07-31' }, '?dry_run=true')
    const res = await response
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.dry_run).toBe(true)
    expect(body.data.preview).toEqual({ ...SAMPLE_SI, due_date: '2026-07-31' })
    expect(mock.payloads('supplier_invoices', 'update')).toEqual([])
  })

  it('a new due date beside an open bank payment says its payment day in meta.warnings, dry run and write alike', async () => {
    const ORDER_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
    const others = {
      supplier_payment_batch_items: { data: [], error: null },
      payment_orders: {
        data: [
          {
            id: ORDER_ID,
            supplier_invoice_id: SI_ID,
            status: 'accepted',
            created_at: '2026-06-01T09:00:00Z',
            requested_execution_date: '2026-07-20',
            supplier_invoice_payment_id: null,
            provider_status: 'ACSP',
            provider_error_code: null,
          },
        ],
        error: null,
      },
    }
    for (const query of ['?dry_run=true', '']) {
      const { mock, response } = patchSI({ data: SAMPLE_SI, error: null }, { due_date: '2026-06-30' }, query, others)
      const res = await response
      expect(res.status).toBe(200)
      const body = await res.json()
      expect(body.meta.warnings).toEqual([
        expect.objectContaining({ code: 'SI_PAYMENT_DAY_NOT_MOVED', payment_order_id: ORDER_ID, requested_execution_date: '2026-07-20' }),
      ])
      if (query) {
        // The preview stays the merged record alone.
        expect(body.data.preview).toEqual({ ...SAMPLE_SI, due_date: '2026-06-30' })
        expect(mock.payloads('supplier_invoices', 'update')).toEqual([])
      } else {
        expect(mock.payloads('supplier_invoices', 'update')).toEqual([{ due_date: '2026-06-30' }])
      }
    }
  })

  it('leaves the status label alone when the due date moves into the past', async () => {
    const { mock, response } = patchSI({ data: SAMPLE_SI, error: null }, { due_date: '2000-01-01' })
    expect((await response).status).toBe(200)
    expect(mock.payloads('supplier_invoices', 'update')).toEqual([{ due_date: '2000-01-01' }])
  })

  it('a register-only key cannot edit an invoice that has a verifikat (403 INSUFFICIENT_SCOPE)', async () => {
    mockValidate.mockResolvedValue({
      userId: USER_ID,
      companyId: COMPANY_ID,
      apiKeyId: 'ak_1',
      apiKeyName: 'CI key',
      scopes: ['suppliers:read', 'suppliers:register'],
      mode: 'live',
    })
    const { mock, response } = patchSI(
      { data: { ...SAMPLE_SI, registration_journal_entry_id: JE_ID }, error: null },
      { due_date: '2026-07-31' },
    )
    const res = await response
    expect(res.status).toBe(403)
    expect((await res.json()).error.code).toBe('INSUFFICIENT_SCOPE')
    expect(mock.payloads('supplier_invoices', 'update')).toEqual([])
  })

  it('a lost race that is not the verifikat lock reads as SI_NOT_DRAFT, and a body without a header field as 400', async () => {
    const raced = patchSI(
      [{ data: SAMPLE_SI, error: null }, { data: null, error: null }, { data: { ...SAMPLE_SI, status: 'paid' }, error: null }],
      { notes: 'x' },
    )
    const res = await raced.response
    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('SI_NOT_DRAFT')
    expect(body.error.details.reason).toBe('race')

    const empty = patchSI({ data: SAMPLE_SI, error: null }, {})
    const emptyRes = await empty.response
    expect(emptyRes.status).toBe(400)
    expect((await emptyRes.json()).error.code).toBe('VALIDATION_ERROR')
    expect(empty.mock.payloads('supplier_invoices', 'update')).toEqual([])
  })

  describe('auto_debit ("Dras automatiskt")', () => {
    const APPROVED = { ...SAMPLE_SI, status: 'approved', approved_at: '2026-05-11T08:00:00Z', auto_debit: false }
    const NO_PAYMENT = {
      supplier_payment_batch_items: { data: [], error: null },
      payment_orders: { data: [], error: null },
    }

    it('writes the mark, and answers it in the record', async () => {
      const { mock, response } = patchSI({ data: { ...SAMPLE_SI, auto_debit: false }, error: null }, { auto_debit: true }, '', NO_PAYMENT)
      const res = await response
      expect(res.status).toBe(200)
      expect(mock.payloads('supplier_invoices', 'update')).toEqual([{ auto_debit: true }])
      expect(selectedColumns(mock, 'supplier_invoices')).toContain('auto_debit')
    })

    it('alone, is taken on an approved invoice, as the app takes it; beside another field it is not', async () => {
      const alone = patchSI({ data: APPROVED, error: null }, { auto_debit: true }, '', NO_PAYMENT)
      expect((await alone.response).status).toBe(200)
      expect(alone.mock.payloads('supplier_invoices', 'update')).toEqual([{ auto_debit: true }])

      const beside = patchSI({ data: APPROVED, error: null }, { auto_debit: true, notes: 'autogiro' }, '', NO_PAYMENT)
      const res = await beside.response
      expect(res.status).toBe(400)
      expect((await res.json()).error.code).toBe('SI_NOT_DRAFT')
      expect(beside.mock.payloads('supplier_invoices', 'update')).toEqual([])
    })

    it('alone on a paid invoice is refused by the shared status rule', async () => {
      const { mock, response } = patchSI({ data: { ...APPROVED, status: 'paid', remaining_amount: 0 }, error: null }, { auto_debit: true })
      const res = await response
      expect(res.status).toBe(400)
      expect((await res.json()).error.code).toBe('SI_EDIT_INVALID_STATUS')
      expect(mock.payloads('supplier_invoices', 'update')).toEqual([])
    })

    it('a register-only key cannot change it, even on an unbooked registered invoice (403 INSUFFICIENT_SCOPE): it decides payment', async () => {
      mockValidate.mockResolvedValue({
        userId: USER_ID,
        companyId: COMPANY_ID,
        apiKeyId: 'ak_1',
        apiKeyName: 'CI key',
        scopes: ['suppliers:read', 'suppliers:register'],
        mode: 'live',
      })
      for (const [stored, sent] of [
        [{ ...SAMPLE_SI, auto_debit: false }, true],
        [{ ...SAMPLE_SI, auto_debit: true }, false],
        [{ ...SAMPLE_SI, status: 'overdue', auto_debit: false }, true],
        [APPROVED, true],
      ] as const) {
        const { mock, response } = patchSI({ data: stored, error: null }, { auto_debit: sent }, '', NO_PAYMENT)
        const res = await response
        expect(res.status).toBe(403)
        expect((await res.json()).error.code).toBe('INSUFFICIENT_SCOPE')
        expect(mock.payloads('supplier_invoices', 'update')).toEqual([])
      }

      // Sending the stored value back beside a field it may edit is no change.
      const same = patchSI({ data: { ...SAMPLE_SI, auto_debit: false }, error: null }, { auto_debit: false, notes: 'x' })
      expect((await same.response).status).toBe(200)
    })

    it('is refused while a bank payment carries the invoice (409 SI_AUTO_DEBIT_PAYMENT_UNDER_WAY), dry run included', async () => {
      const ORDER_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
      const others = {
        supplier_payment_batch_items: { data: [], error: null },
        payment_orders: {
          data: [
            {
              id: ORDER_ID,
              supplier_invoice_id: SI_ID,
              status: 'accepted',
              created_at: '2026-06-01T09:00:00Z',
              requested_execution_date: '2026-06-09',
              supplier_invoice_payment_id: null,
              provider_status: 'ACSP',
              provider_error_code: null,
            },
          ],
          error: null,
        },
      }
      for (const query of ['?dry_run=true', '']) {
        const { mock, response } = patchSI({ data: APPROVED, error: null }, { auto_debit: true }, query, others)
        const res = await response
        expect(res.status).toBe(409)
        const body = await res.json()
        expect(body.error.code).toBe('SI_AUTO_DEBIT_PAYMENT_UNDER_WAY')
        expect(body.error.details).toMatchObject({ reason: 'bank_payment', payment_order_id: ORDER_ID })
        expect(mock.payloads('supplier_invoices', 'update')).toEqual([])
      }
    })

    it('is refused on a credit note (409 SI_AUTO_DEBIT_CREDIT_NOTE), and taking it off is never refused', async () => {
      const credit = { ...SAMPLE_SI, total: -1250, remaining_amount: -1250, is_credit_note: true, credited_invoice_id: SI_ID, auto_debit: false }
      const on = patchSI({ data: credit, error: null }, { auto_debit: true }, '', NO_PAYMENT)
      const res = await on.response
      expect(res.status).toBe(409)
      expect((await res.json()).error.code).toBe('SI_AUTO_DEBIT_CREDIT_NOTE')
      expect(on.mock.payloads('supplier_invoices', 'update')).toEqual([])

      const off = patchSI({ data: { ...APPROVED, auto_debit: true }, error: null }, { auto_debit: false })
      expect((await off.response).status).toBe(200)
      expect(off.mock.payloads('supplier_invoices', 'update')).toEqual([{ auto_debit: false }])
      expect(off.mock.tables()).not.toContain('payment_orders')
    })
  })

  it('takes document_id, and never replaces the underlag an SI has (409 SI_UNDERLAG_ALREADY_ATTACHED)', async () => {
    const attached = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
    const db = supabaseFor({
      company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      supplier_invoices: { data: { ...SAMPLE_SI, document_id: attached }, error: null },
      idempotency_keys: { data: null, error: null },
    })
    mockServiceClient.mockReturnValue(db.supabase)
    const res = await updateSI(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/supplier-invoices/${SI_ID}`, {
        method: 'PATCH',
        body: JSON.stringify({ document_id: 'ffffffff-ffff-4fff-8fff-ffffffffffff' }),
      }),
      detailParams(COMPANY_ID, SI_ID),
    )
    expect(res.status).toBe(409)
    const body = await res.json()
    expect(body.error.code).toBe('SI_UNDERLAG_ALREADY_ATTACHED')
    expect(body.error.details.document_id).toBe(attached)
    expect(db.payloads('supplier_invoices', 'update')).toEqual([])
  })

  it('rejects unknown body keys (V4.5 strict schema)', async () => {
    mockServiceClient.mockReturnValue(
      supabaseFor({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        supplier_invoices: { data: SAMPLE_SI, error: null },
        idempotency_keys: { data: null, error: null },
      }).supabase,
    )
    const res = await updateSI(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/supplier-invoices/${SI_ID}`, {
        method: 'PATCH',
        // `status` is not in UpdateSupplierInvoiceSchema: must be rejected.
        body: JSON.stringify({ status: 'approved' }),
      }),
      detailParams(COMPANY_ID, SI_ID),
    )
    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('VALIDATION_ERROR')
  })
})

describe('POST /api/v1/companies/:companyId/supplier-invoices/:id/approve', () => {
  /**
   * company_members as two readers ask: the key's membership for the company
   * gate (one row), and the company's writers for the attest service, which
   * checks the key's owner keeps the books before it writes the marker.
   */
  const ownerMembership: TableMockResolver = (calls) =>
    calls.some((c) => c.method === 'select' && String(c.args[0]).includes('user_id'))
      ? { data: [{ user_id: USER_ID, role: 'owner' }], error: null }
      : { data: { company_id: COMPANY_ID, role: 'owner' }, error: null }

  it('flips registered → approved, through the database\'s attest as the key\'s user', async () => {
    const registered = { ...SAMPLE_SI, status: 'registered' }
    const approved = { ...SAMPLE_SI, status: 'approved' }
    const mock = supabaseFor({
      company_members: ownerMembership,
      // Queue: 1st = pre-flight (registered), 2nd = after the attest (approved).
      supplier_invoices: [
        { data: registered, error: null },
        { data: approved, error: null },
      ],
      'rpc:attest_supplier_invoice': { data: { ok: true, approved: true, attestation_id: 'att-1', status: 'approved' }, error: null },
      idempotency_keys: { data: null, error: null },
    })
    mockServiceClient.mockReturnValue(mock.supabase)
    const res = await approveSI(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/supplier-invoices/${SI_ID}/approve`, {
        method: 'POST',
      }),
      detailParams(COMPANY_ID, SI_ID),
    )
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.status).toBe('approved')
    expect(body.data.attest).toMatchObject({ approved: true, required: false })
    // Through a key: the database caps the attest by the key when attest levels are on.
    expect(mock.findCall('rpc:attest_supplier_invoice', 'rpc')?.[0]).toMatchObject({
      p_company_id: COMPANY_ID,
      p_invoice_id: SI_ID,
      p_user_id: USER_ID,
      p_source: 'api',
      p_via_key: true,
      // The key here has no ceiling; the route hands the database whatever its context holds.
      p_key_ceiling: null,
    })
  })

  it('answers 403 ATTEST_LIMIT_EXCEEDED when the attest levels cap the key', async () => {
    mockServiceClient.mockReturnValue(
      supabaseFor({
        company_members: ownerMembership,
        supplier_invoices: { data: { ...SAMPLE_SI, status: 'registered' }, error: null },
        'rpc:attest_supplier_invoice': {
          data: { ok: false, code: 'ATTEST_LIMIT_EXCEEDED', reason: 'key_limit', limit_sek: 1000, amount_sek: 1250 },
          error: null,
        },
        idempotency_keys: { data: null, error: null },
      }).supabase,
    )
    const res = await approveSI(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/supplier-invoices/${SI_ID}/approve`, { method: 'POST' }),
      detailParams(COMPANY_ID, SI_ID),
    )
    expect(res.status).toBe(403)
    const body = await res.json()
    expect(body.error).toMatchObject({ code: 'ATTEST_LIMIT_EXCEEDED', details: { reason: 'key_limit', limit_sek: 1000, amount_sek: 1250 } })
  })

  it('attests an overdue SI, which stays overdue while it is still late (#1206)', async () => {
    // The daily cron flips unbooked payables past due_date to 'overdue'. Attest
    // must stay reachable there, and it does not make late money on time.
    const overdue = { ...SAMPLE_SI, status: 'overdue', due_date: '2000-01-01', approved_at: null }
    mockServiceClient.mockReturnValue(
      supabaseFor({
        company_members: ownerMembership,
        supplier_invoices: [
          { data: overdue, error: null },
          { data: { ...overdue, approved_at: '2026-07-27T08:00:00Z' }, error: null },
        ],
        'rpc:attest_supplier_invoice': { data: { ok: true, approved: true, attestation_id: 'att-1', status: 'overdue' }, error: null },
        idempotency_keys: { data: null, error: null },
      }).supabase,
    )
    const res = await approveSI(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/supplier-invoices/${SI_ID}/approve`, {
        method: 'POST',
      }),
      detailParams(COMPANY_ID, SI_ID),
    )
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.status).toBe('overdue')
    expect(body.data.approved_at).toBe('2026-07-27T08:00:00Z')
  })

  it('refuses on an already-attested SI (400 SI_APPROVE_NOT_REGISTERED)', async () => {
    mockServiceClient.mockReturnValue(
      supabaseFor({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        supplier_invoices: {
          data: { ...SAMPLE_SI, status: 'overdue', approved_at: '2026-07-01T08:00:00Z' },
          error: null,
        },
        idempotency_keys: { data: null, error: null },
      }).supabase,
    )
    const res = await approveSI(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/supplier-invoices/${SI_ID}/approve`, {
        method: 'POST',
      }),
      detailParams(COMPANY_ID, SI_ID),
    )
    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('SI_APPROVE_NOT_REGISTERED')
  })
})

describe('POST /api/v1/companies/:companyId/supplier-invoices/:id/mark-paid', () => {
  const approvedSI = {
    ...SAMPLE_SI,
    status: 'approved',
    supplier: { id: SUPPLIER_ID, name: 'Office Depot AB', supplier_type: 'swedish_business' },
    items: [],
  }

  it('books the payment JE and flips status to paid', async () => {
    const updated = {
      id: SI_ID,
      status: 'paid',
      total: 1250,
      paid_amount: 1250,
      remaining_amount: 0,
      paid_at: '2026-05-13T16:00:00Z',
      payment_journal_entry_id: 'je-pay-1',
    }
    mockServiceClient.mockReturnValue(
      supabaseFor({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        supplier_invoices: { data: approvedSI, error: null },
        company_settings: { data: { accounting_method: 'accrual' }, error: null },
        fiscal_periods: { data: { id: 'fp-1', is_closed: false, locked_at: null }, error: null },
        supplier_invoice_payments: { data: { id: 'pay-1' }, error: null },
        idempotency_keys: { data: null, error: null },
      }).supabase,
    )
    // The .update() returns a different table-keyed response. To return the
    // updated row we re-mock with a queue once the route updates supplier_invoices.
    // Simpler: rebind the table mock to also return `updated` on the
    // second call. We rely on the fact that the route's first read uses one
    // proxy chain and the update uses another. Returning the same response
    // for every supplier_invoices read works for the happy-path test.
    mockServiceClient.mockReturnValueOnce(
      supabaseFor({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        supplier_invoices: { data: approvedSI, error: null },
        company_settings: { data: { accounting_method: 'accrual' }, error: null },
        fiscal_periods: { data: { id: 'fp-1', is_closed: false, locked_at: null }, error: null },
        supplier_invoice_payments: { data: { id: 'pay-1' }, error: null },
        idempotency_keys: { data: null, error: null },
      }).supabase,
    )

    // For the update path, simulate the .update().select().maybeSingle()
    // returning the new row. The flexible mock returns the same response per
    // table, so set the supplier_invoices response to the updated row: both
    // the pre-flight read AND the update read will return it. We only check
    // the response shape from the latter, which the route maps directly.
    mockServiceClient.mockReturnValue(
      supabaseFor({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        supplier_invoices: { data: { ...approvedSI, ...updated }, error: null },
        company_settings: { data: { accounting_method: 'accrual' }, error: null },
        fiscal_periods: { data: { id: 'fp-1', is_closed: false, locked_at: null }, error: null },
        supplier_invoice_payments: { data: { id: 'pay-1' }, error: null },
        idempotency_keys: { data: null, error: null },
      }).supabase,
    )

    const res = await markPaidSI(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/supplier-invoices/${SI_ID}/mark-paid`, {
        method: 'POST',
      }),
      detailParams(COMPANY_ID, SI_ID),
    )

    expect(res.status).toBe(200)
    expect(mockedPayment).toHaveBeenCalledTimes(1)
  })

  it('returns 409 SI_BANK_PAYMENT_UNDER_WAY while a signed bank payment covers the invoice, dry run included (crm#1243)', async () => {
    for (const query of ['', '?dry_run=true']) {
      mockServiceClient.mockReturnValue(
        supabaseFor({
          company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
          supplier_invoices: { data: approvedSI, error: null },
          payment_orders: { data: [{ id: 'order-1', status: 'accepted', requested_execution_date: '2026-10-30' }], error: null },
          company_settings: { data: { accounting_method: 'accrual' }, error: null },
          fiscal_periods: { data: { id: 'fp-1', is_closed: false, locked_at: null }, error: null },
          idempotency_keys: { data: null, error: null },
        }).supabase,
      )
      const res = await markPaidSI(
        makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/supplier-invoices/${SI_ID}/mark-paid${query}`, {
          method: 'POST',
          body: JSON.stringify({ force: true }),
        }),
        detailParams(COMPANY_ID, SI_ID),
      )
      expect(res.status).toBe(409)
      const body = await res.json()
      expect(body.error.code).toBe('SI_BANK_PAYMENT_UNDER_WAY')
      expect(body.error.details).toMatchObject({ payment_order_id: 'order-1', requested_execution_date: '2026-10-30' })
    }
    expect(mockedPayment).not.toHaveBeenCalled()
  })

  it('returns 400 SI_PAID_PERIOD_LOCKED when payment_date is in a locked period', async () => {
    mockServiceClient.mockReturnValue(
      supabaseFor({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        supplier_invoices: { data: approvedSI, error: null },
        company_settings: { data: { accounting_method: 'accrual', bookkeeping_locked_through: '2030-01-01' }, error: null },
        fiscal_periods: { data: { id: 'fp-1', is_closed: false, locked_at: null }, error: null },
        idempotency_keys: { data: null, error: null },
      }).supabase,
    )
    const res = await markPaidSI(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/supplier-invoices/${SI_ID}/mark-paid`, {
        method: 'POST',
      }),
      detailParams(COMPANY_ID, SI_ID),
    )
    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('SI_PAID_PERIOD_LOCKED')
    expect(mockedPayment).not.toHaveBeenCalled()
  })

  it('returns 409 SI_PAID_ALREADY when SI is already paid', async () => {
    mockServiceClient.mockReturnValue(
      supabaseFor({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        supplier_invoices: { data: { ...approvedSI, status: 'paid' }, error: null },
        idempotency_keys: { data: null, error: null },
      }).supabase,
    )
    const res = await markPaidSI(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/supplier-invoices/${SI_ID}/mark-paid`, {
        method: 'POST',
      }),
      detailParams(COMPANY_ID, SI_ID),
    )
    expect(res.status).toBe(409)
    const body = await res.json()
    expect(body.error.code).toBe('SI_PAID_ALREADY')
  })

  it('strict-mode: aborts before SI mutation when JE engine throws', async () => {
    mockedPayment.mockRejectedValueOnce(new Error('engine fail'))
    mockServiceClient.mockReturnValue(
      supabaseFor({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        supplier_invoices: { data: approvedSI, error: null },
        company_settings: { data: { accounting_method: 'accrual' }, error: null },
        fiscal_periods: { data: { id: 'fp-1', is_closed: false, locked_at: null }, error: null },
        idempotency_keys: { data: null, error: null },
      }).supabase,
    )
    const res = await markPaidSI(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/supplier-invoices/${SI_ID}/mark-paid`, {
        method: 'POST',
      }),
      detailParams(COMPANY_ID, SI_ID),
    )
    expect(res.status).toBe(500)
    const body = await res.json()
    expect(body.error.code).toBe('SI_PAID_FAILED')
  })

  it('requires exchange_rate_difference for non-SEK accrual', async () => {
    const eurSI = { ...approvedSI, currency: 'EUR', exchange_rate: 11.5 }
    mockServiceClient.mockReturnValue(
      supabaseFor({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        supplier_invoices: { data: eurSI, error: null },
        company_settings: { data: { accounting_method: 'accrual', bookkeeping_locked_through: null }, error: null },
        fiscal_periods: { data: { id: 'fp-1', is_closed: false, locked_at: null }, error: null },
        idempotency_keys: { data: null, error: null },
      }).supabase,
    )
    // POST with NO body → no exchange_rate_difference supplied.
    const res = await markPaidSI(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/supplier-invoices/${SI_ID}/mark-paid`, {
        method: 'POST',
      }),
      detailParams(COMPANY_ID, SI_ID),
    )
    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('VALIDATION_ERROR')
    expect(body.error.details.issues[0].field).toBe('exchange_rate_difference')
    expect(body.error.details.invoice_currency).toBe('EUR')
    // JE engine must NOT have been called.
    expect(mockedPayment).not.toHaveBeenCalled()
  })

  it('passes when exchange_rate_difference is supplied (even as 0) for non-SEK accrual', async () => {
    // A rate on file: with no registration verifikat the SEK cleared off 2440
    // is the invoice's booked rate (#2955), never the EUR figure as kronor.
    const eurSI = { ...approvedSI, currency: 'EUR', exchange_rate: 11.5 }
    const paidEurSI = { ...eurSI, status: 'paid', paid_amount: 1250, remaining_amount: 0 }
    mockServiceClient.mockReturnValue(
      supabaseFor({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        // 1st read: pre-flight (approved). 2nd read: post-update select (paid).
        supplier_invoices: [
          { data: eurSI, error: null },
          { data: paidEurSI, error: null },
        ],
        company_settings: { data: { accounting_method: 'accrual', bookkeeping_locked_through: null }, error: null },
        fiscal_periods: { data: { id: 'fp-1', is_closed: false, locked_at: null }, error: null },
        supplier_invoice_payments: { data: { id: 'pay-1' }, error: null },
        idempotency_keys: { data: null, error: null },
      }).supabase,
    )
    const res = await markPaidSI(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/supplier-invoices/${SI_ID}/mark-paid`, {
        method: 'POST',
        body: JSON.stringify({ exchange_rate_difference: 0 }),
      }),
      detailParams(COMPANY_ID, SI_ID),
    )
    expect(res.status).toBe(200)
    expect(mockedPayment).toHaveBeenCalledTimes(1)
    // paymentAmount (SEK): 1 250 EUR x 11.5.
    expect(mockedPayment.mock.calls[0][4]).toBe(14375)
  })

  it('rejects a future payment_date with 400 PAYMENT_DATE_IN_FUTURE', async () => {
    mockServiceClient.mockReturnValue(
      supabaseFor({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        supplier_invoices: { data: approvedSI, error: null },
        idempotency_keys: { data: null, error: null },
      }).supabase,
    )
    const future = new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString().split('T')[0]
    const res = await markPaidSI(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/supplier-invoices/${SI_ID}/mark-paid`, {
        method: 'POST',
        body: JSON.stringify({ payment_date: future }),
      }),
      detailParams(COMPANY_ID, SI_ID),
    )
    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('PAYMENT_DATE_IN_FUTURE')
    expect(body.error.details.field).toBe('payment_date')
    expect(body.error.details.attempted).toBe(future)
    expect(mockedPayment).not.toHaveBeenCalled()
  })

  it('kontantmetod: fetches apply_slp on the items and hands them to the cash entry builder', async () => {
    // Regression: the items sub-select omitted apply_slp, so a kontantmetoden
    // payment via v1 booked the cash entry WITHOUT the 7533/2514 SLP pair
    // while the web mark-paid (select *) booked it. The projection is the
    // bug surface: the Proxy mock returns fixture rows regardless, so the
    // select string itself is asserted alongside the pass-through.
    const slpItem = {
      id: 'item-slp-1',
      sort_order: 0,
      description: 'Tjänstepension',
      quantity: 1,
      unit: 'st',
      unit_price: 1250,
      line_total: 1250,
      account_number: '7412',
      vat_code: null,
      vat_rate: 0,
      vat_amount: 0,
      reverse_charge_rate: null,
      apply_slp: true,
      dimensions: {},
    }
    const cashSI = {
      ...SAMPLE_SI,
      status: 'approved',
      vat_amount: 0,
      subtotal: 1250,
      supplier: { id: SUPPLIER_ID, name: 'Avanza Pension', supplier_type: 'swedish_business' },
      items: [slpItem],
    }
    const selectMock = supabaseFor({
      company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      supplier_invoices: { data: cashSI, error: null },
      company_settings: { data: { accounting_method: 'cash' }, error: null },
      fiscal_periods: { data: { id: 'fp-1', is_closed: false, locked_at: null }, error: null },
      supplier_invoice_payments: { data: { id: 'pay-1' }, error: null },
      idempotency_keys: { data: null, error: null },
    })
    mockServiceClient.mockReturnValue(selectMock.supabase)
    const res = await markPaidSI(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/supplier-invoices/${SI_ID}/mark-paid`, {
        method: 'POST',
      }),
      detailParams(COMPANY_ID, SI_ID),
    )
    expect(res.status).toBe(200)
    expect(mockedCash).toHaveBeenCalledTimes(1)
    // The projection must carry the flag: without it the engine can never
    // see apply_slp and silently skips the SLP pair.
    const siSelect = selectedColumns(selectMock, 'supplier_invoices')
    expect(siSelect).toBeDefined()
    expect(siSelect!).toMatch(/items:supplier_invoice_items\([^)]*apply_slp/)
    // And the fetched items flow to createSupplierInvoiceCashEntry intact.
    const passedItems = mockedCash.mock.calls[0]?.[4] as Array<{ apply_slp?: boolean }>
    expect(passedItems[0]?.apply_slp).toBe(true)
  })

  it('rejects payment amount exceeding remaining_amount', async () => {
    mockServiceClient.mockReturnValue(
      supabaseFor({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        // approvedSI.remaining_amount === 1250
        supplier_invoices: { data: approvedSI, error: null },
        company_settings: { data: { accounting_method: 'accrual', bookkeeping_locked_through: null }, error: null },
        fiscal_periods: { data: { id: 'fp-1', is_closed: false, locked_at: null }, error: null },
        idempotency_keys: { data: null, error: null },
      }).supabase,
    )
    const res = await markPaidSI(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/supplier-invoices/${SI_ID}/mark-paid`, {
        method: 'POST',
        // 1500 > 1250 remaining: must be rejected, not silently clamped.
        body: JSON.stringify({ amount: 1500 }),
      }),
      detailParams(COMPANY_ID, SI_ID),
    )
    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('MATCH_SI_AMOUNT_EXCEEDS_REMAINING')
    expect(body.error.details).toEqual({ transaction_amount: 1500, remaining_amount: 1250, excess: 250 })
    expect(mockedPayment).not.toHaveBeenCalled()
  })
})

describe('POST /api/v1/companies/:companyId/supplier-invoices/:id/credit', () => {
  const registeredSI = {
    ...SAMPLE_SI,
    supplier: { id: SUPPLIER_ID, name: 'Office Depot AB', supplier_type: 'swedish_business' },
    items: [
      {
        sort_order: 0,
        description: 'Office supplies',
        quantity: 1,
        unit: 'st',
        unit_price: 1000,
        line_total: 1000,
        account_number: '5410',
        vat_code: null,
        vat_rate: 25,
        vat_amount: 250,
      },
    ],
  }

  it('issues a credit note + posts the reversing JE', async () => {
    const creditNoteRow = {
      ...SAMPLE_SI,
      id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      arrival_number: 43,
      supplier_invoice_number: 'KREDIT-2026-1234',
      is_credit_note: true,
      credited_invoice_id: SI_ID,
    }
    let siReadCount = 0
    let insertedItems: Array<{ vat_rate: number }> = []
    mockServiceClient.mockReturnValue({
      from: (table: string) => {
        return new Proxy({}, {
          get(_t, prop) {
            if (prop === 'then') {
              return (resolve: (v: unknown) => void) => {
                if (table === 'company_members') {
                  resolve({ data: { company_id: COMPANY_ID, role: 'owner' }, error: null })
                } else if (table === 'supplier_invoices') {
                  const n = siReadCount++
                  // 1st: pre-flight fetch of original (with supplier + items)
                  // 2nd: insert credit-note row
                  // 3rd: update credit-note with reg JE id (no return needed)
                  // 4th: flip original's status to credited
                  if (n === 0) resolve({ data: registeredSI, error: null })
                  else if (n === 1) resolve({ data: creditNoteRow, error: null })
                  else resolve({ data: { id: SI_ID, status: 'credited' }, error: null })
                } else if (table === 'company_settings') {
                  resolve({ data: { accounting_method: 'accrual' }, error: null })
                } else if (table === 'fiscal_periods') {
                  resolve({ data: { id: 'fp-1', is_closed: false, locked_at: null }, error: null })
                } else {
                  resolve({ data: null, error: null })
                }
              }
            }
            return (...args: unknown[]) => {
              if (table === 'supplier_invoice_items' && prop === 'insert') {
                insertedItems = args[0] as Array<{ vat_rate: number }>
              }
              return new Proxy({}, this!)
            }
          },
        })
      },
      rpc: vi.fn(() => Promise.resolve({ data: 43, error: null })),
    })

    const res = await creditSI(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/supplier-invoices/${SI_ID}/credit`, {
        method: 'POST',
      }),
      detailParams(COMPANY_ID, SI_ID),
    )

    expect(res.status).toBe(200)
    expect(mockedCredit).toHaveBeenCalledTimes(1)
    expect(insertedItems[0]?.vat_rate).toBe(0.25)
    expect(mockedCredit.mock.calls[0]?.[4]).toBe(registeredSI.items)
    expect((mockedCredit.mock.calls[0]?.[4] as typeof registeredSI.items)[0]?.vat_rate).toBe(25)
    const body = await res.json()
    expect(body.data.credit_note_id).toBe(creditNoteRow.id)
    expect(body.data.original_id).toBe(SI_ID)
  })

  it('reverses the SLP pair: fetches apply_slp, hands the flagged originals to the engine, copies the flag', async () => {
    // Regression (blocker): SI_FULL_COLUMNS omitted apply_slp, so the credit
    // path passed items without the flag to createSupplierCreditNoteEntry and
    // the 7533/2514 pair booked at registration was never reversed: the
    // pension cost and the 2514 liability stood forever, and the year-end
    // netting then under-provisioned.
    const slpSI = {
      ...registeredSI,
      subtotal: 10000,
      vat_amount: 0,
      total: 10000,
      remaining_amount: 10000,
      items: [
        {
          sort_order: 0,
          description: 'Tjänstepension',
          quantity: 1,
          unit: 'st',
          unit_price: 10000,
          line_total: 10000,
          account_number: '7412',
          vat_code: null,
          vat_rate: 0,
          vat_amount: 0,
          reverse_charge_rate: null,
          apply_slp: true,
          dimensions: {},
        },
      ],
    }
    const creditNoteRow = {
      ...SAMPLE_SI,
      id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      arrival_number: 43,
      supplier_invoice_number: 'KREDIT-2026-1234',
      is_credit_note: true,
      credited_invoice_id: SI_ID,
    }
    let siReadCount = 0
    let insertedItems: Array<{ apply_slp?: boolean }> = []
    const siSelects: string[] = []
    mockServiceClient.mockReturnValue({
      from: (table: string) => {
        return new Proxy({}, {
          get(_t, prop) {
            if (prop === 'then') {
              return (resolve: (v: unknown) => void) => {
                if (table === 'company_members') {
                  resolve({ data: { company_id: COMPANY_ID, role: 'owner' }, error: null })
                } else if (table === 'supplier_invoices') {
                  const n = siReadCount++
                  if (n === 0) resolve({ data: slpSI, error: null })
                  else if (n === 1) resolve({ data: creditNoteRow, error: null })
                  else resolve({ data: { id: SI_ID, status: 'credited' }, error: null })
                } else if (table === 'company_settings') {
                  resolve({ data: { accounting_method: 'accrual' }, error: null })
                } else if (table === 'fiscal_periods') {
                  resolve({ data: { id: 'fp-1', is_closed: false, locked_at: null }, error: null })
                } else {
                  resolve({ data: null, error: null })
                }
              }
            }
            return (...args: unknown[]) => {
              if (table === 'supplier_invoices' && prop === 'select' && typeof args[0] === 'string') {
                siSelects.push(args[0])
              }
              if (table === 'supplier_invoice_items' && prop === 'insert') {
                insertedItems = args[0] as Array<{ apply_slp?: boolean }>
              }
              return new Proxy({}, this!)
            }
          },
        })
      },
      rpc: vi.fn(() => Promise.resolve({ data: 43, error: null })),
    })

    const res = await creditSI(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/supplier-invoices/${SI_ID}/credit`, {
        method: 'POST',
      }),
      detailParams(COMPANY_ID, SI_ID),
    )

    expect(res.status).toBe(200)
    // The original fetch must project apply_slp: the Proxy returns the
    // fixture regardless, so the select string is the regression surface.
    // (`*` also carries the periodisering fields, so a deferred line
    // reverses against its 17xx interim account, issue #2980.)
    expect(siSelects[0]).toMatch(/items:supplier_invoice_items\((\*|[^)]*apply_slp)/)
    // The ORIGINAL flagged items reach the engine so it can reverse the pair.
    expect(mockedCredit).toHaveBeenCalledTimes(1)
    const passedItems = mockedCredit.mock.calls[0]?.[4] as Array<{ apply_slp?: boolean }>
    expect(passedItems[0]?.apply_slp).toBe(true)
    // Parity with the web credit route: the flag is copied onto the new
    // credit-note items for display.
    expect(insertedItems[0]?.apply_slp).toBe(true)
  })

  it('returns 409 SI_CREDIT_ALREADY_CREDITED when status=credited', async () => {
    mockServiceClient.mockReturnValue(
      supabaseFor({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        supplier_invoices: { data: { ...registeredSI, status: 'credited' }, error: null },
        idempotency_keys: { data: null, error: null },
      }).supabase,
    )
    const res = await creditSI(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/supplier-invoices/${SI_ID}/credit`, {
        method: 'POST',
      }),
      detailParams(COMPANY_ID, SI_ID),
    )
    expect(res.status).toBe(409)
    const body = await res.json()
    expect(body.error.code).toBe('SI_CREDIT_ALREADY_CREDITED')
  })

  it('returns 400 SI_CREDIT_PERIOD_LOCKED when today falls in a locked period', async () => {
    mockServiceClient.mockReturnValue(
      supabaseFor({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        supplier_invoices: { data: registeredSI, error: null },
        company_settings: { data: { accounting_method: 'accrual', bookkeeping_locked_through: '2030-01-01' }, error: null },
        fiscal_periods: { data: { id: 'fp-1', is_closed: false, locked_at: null }, error: null },
        idempotency_keys: { data: null, error: null },
      }).supabase,
    )
    const res = await creditSI(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/supplier-invoices/${SI_ID}/credit`, {
        method: 'POST',
      }),
      detailParams(COMPANY_ID, SI_ID),
    )
    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('SI_CREDIT_PERIOD_LOCKED')
  })

  it('dry-run returns preview without arrival_number allocation or JE creation', async () => {
    mockServiceClient.mockReturnValue(
      supabaseFor({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        supplier_invoices: { data: registeredSI, error: null },
        company_settings: { data: { accounting_method: 'accrual', bookkeeping_locked_through: null }, error: null },
        fiscal_periods: { data: { id: 'fp-1', is_closed: false, locked_at: null }, error: null },
        idempotency_keys: { data: null, error: null },
      }).supabase,
    )
    const res = await creditSI(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/supplier-invoices/${SI_ID}/credit?dry_run=true`, {
        method: 'POST',
      }),
      detailParams(COMPANY_ID, SI_ID),
    )
    expect(res.status).toBe(200)
    expect(res.headers.get('X-Dry-Run')).toBe('true')
    expect(mockedCredit).not.toHaveBeenCalled()
  })

  it.each([
    ['a dry run', '?dry_run=true'],
    ['the commit', ''],
  ])('returns 409 SI_CREDIT_ROWS_MISMATCH with both figures on %s of an invoice without rows', async (_label, query) => {
    // A migrated header: its rows give the reversal nothing to take off 2440.
    const flexible = supabaseFor({
      company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      supplier_invoices: { data: { ...registeredSI, items: [] }, error: null },
      company_settings: { data: { accounting_method: 'accrual', bookkeeping_locked_through: null }, error: null },
      fiscal_periods: { data: { id: 'fp-1', is_closed: false, locked_at: null }, error: null },
      idempotency_keys: { data: null, error: null },
    }).supabase
    const rpc = vi.fn((_name: string) => Promise.resolve({ data: 43, error: null }))
    mockServiceClient.mockReturnValue({ ...flexible, rpc })

    const res = await creditSI(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/supplier-invoices/${SI_ID}/credit${query}`, {
        method: 'POST',
      }),
      detailParams(COMPANY_ID, SI_ID),
    )

    expect(res.status).toBe(409)
    const body = await res.json()
    expect(body.error.code).toBe('SI_CREDIT_ROWS_MISMATCH')
    expect(body.error.details).toMatchObject({ rows_payable_sek: 0, invoice_payable_sek: registeredSI.total })
    // No ankomstnummer drawn and nothing posted.
    expect(rpc.mock.calls.filter(([name]) => name === 'get_next_arrival_number')).toEqual([])
    expect(mockedCredit).not.toHaveBeenCalled()
  })

  it('returns 400 VALIDATION_ERROR for a body with unknown fields', async () => {
    mockServiceClient.mockReturnValue(
      supabaseFor({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        supplier_invoices: { data: registeredSI, error: null },
        idempotency_keys: { data: null, error: null },
      }).supabase,
    )
    const res = await creditSI(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/supplier-invoices/${SI_ID}/credit`, {
        method: 'POST',
        body: JSON.stringify({ amount: 100 }),
      }),
      detailParams(COMPANY_ID, SI_ID),
    )
    expect(res.status).toBe(400)
    expect((await res.json()).error.code).toBe('VALIDATION_ERROR')
    expect(mockedCredit).not.toHaveBeenCalled()
  })

  // Issue #2980: a supplier's credit note in the inbox credits the invoice
  // with its own date, number and document, and only when it covers all of it.
  const INBOX_ITEM = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
  const DOC = 'ffffffff-ffff-4fff-8fff-ffffffffffff'
  const inboxRow = (totals: Record<string, number>) => ({
    id: INBOX_ITEM,
    document_id: DOC,
    matched_supplier_id: null,
    created_supplier_invoice_id: null,
    created_journal_entry_id: null,
    extracted_data: {
      documentKind: 'credit_note',
      invoice: { invoiceNumber: 'KF-77', invoiceDate: '2026-05-20', currency: 'SEK', creditedInvoiceNumber: '2026-1234' },
      totals,
    },
  })

  it('credits from an inbox credit note on its date, with its number and document', async () => {
    // supplier_invoices answers per read below; its insert is recorded here.
    const inserts: Array<{ table: string; payload: Record<string, unknown> }> = []
    let siReadCount = 0
    const flexible = supabaseFor(
      {
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        company_settings: { data: { accounting_method: 'accrual', bookkeeping_locked_through: null }, error: null },
        fiscal_periods: { data: { id: 'fp-1', is_closed: false, locked_at: null }, error: null },
        invoice_inbox_items: { data: inboxRow({ subtotal: -1000, vatAmount: -250, total: -1250 }), error: null },
        document_attachments: { data: { id: DOC, journal_entry_id: null }, error: null },
        idempotency_keys: { data: null, error: null },
      },
    ).supabase as { from: (table: string) => unknown }
    const from = flexible.from
    mockServiceClient.mockReturnValue({
      ...flexible,
      from: (table: string) => {
        if (table !== 'supplier_invoices') return from(table)
        const n = siReadCount++
        return new Proxy(
          {},
          {
            get(_t, prop) {
              if (prop === 'then') {
                return (resolve: (v: unknown) => void) =>
                  resolve(
                    n === 0
                      ? { data: { ...registeredSI, invoice_date: '2026-05-10', total: 1250 }, error: null }
                      : n === 1
                        ? { data: [], error: null } // the supplier's registered credits
                        : n === 2
                          ? { data: { ...SAMPLE_SI, id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', arrival_number: 43, supplier_invoice_number: 'KF-77', invoice_date: '2026-05-20', is_credit_note: true }, error: null }
                          : { data: { id: SI_ID }, error: null },
                  )
              }
              return (...args: unknown[]) => {
                if (prop === 'insert' && args[0] && typeof args[0] === 'object' && !Array.isArray(args[0])) {
                  inserts.push({ table, payload: args[0] as Record<string, unknown> })
                }
                return new Proxy({}, this!)
              }
            },
          },
        )
      },
      rpc: vi.fn(() => Promise.resolve({ data: 43, error: null })),
    })

    const res = await creditSI(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/supplier-invoices/${SI_ID}/credit`, {
        method: 'POST',
        body: JSON.stringify({ inbox_item_id: INBOX_ITEM }),
      }),
      detailParams(COMPANY_ID, SI_ID),
    )

    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data).toMatchObject({ supplier_invoice_number: 'KF-77', invoice_date: '2026-05-20', document_id: DOC, inbox_item_id: INBOX_ITEM })
    const row = inserts.find((i) => i.table === 'supplier_invoices')?.payload
    expect(row).toMatchObject({ supplier_invoice_number: 'KF-77', invoice_date: '2026-05-20', document_id: DOC })
  })

  it('refuses a partial credit note with 400 SI_CREDIT_PARTIAL and writes nothing', async () => {
    const mock = supabaseFor({
      company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      supplier_invoices: { data: { ...registeredSI, total: 1250 }, error: null },
      invoice_inbox_items: { data: inboxRow({ total: -500 }), error: null },
      idempotency_keys: { data: null, error: null },
    })
    mockServiceClient.mockReturnValue(mock.supabase)
    const res = await creditSI(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/supplier-invoices/${SI_ID}/credit`, {
        method: 'POST',
        body: JSON.stringify({ inbox_item_id: INBOX_ITEM }),
      }),
      detailParams(COMPANY_ID, SI_ID),
    )
    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('SI_CREDIT_PARTIAL')
    expect(mock.payloads('supplier_invoices', 'insert')).toEqual([])
    expect(mockedCredit).not.toHaveBeenCalled()
  })
})

describe('POST /api/v1/companies/:companyId/supplier-invoices honours defer_invoice_booking (#967)', () => {
  it('registers the SI WITHOUT the registration JE when the company defers booking', async () => {
    mockedReg.mockClear()
    mockServiceClient.mockReturnValue(
      supabaseFor({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        suppliers: { data: SAMPLE_SUPPLIER, error: null },
        company_settings: {
          data: { accounting_method: 'accrual', defer_invoice_booking: true },
          error: null,
        },
        fiscal_periods: { data: { id: 'fp-1', is_closed: false, locked_at: null }, error: null },
        supplier_invoices: { data: SAMPLE_SI, error: null },
        supplier_invoice_items: { data: null, error: null },
        idempotency_keys: { data: null, error: null },
      }).supabase,
    )

    const res = await createSI(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/supplier-invoices`, {
        method: 'POST',
        body: JSON.stringify({
          supplier_id: SUPPLIER_ID,
          supplier_invoice_number: '2026-1234',
          invoice_date: '2026-05-10',
          due_date: '2026-06-09',
          items: [
            { description: 'Office supplies', amount: 1000, account_number: '5410', vat_rate: 0.25 },
          ],
        }),
      }),
      companyParams(COMPANY_ID),
    )

    expect(res.status).toBe(201)
    expect(mockedReg).not.toHaveBeenCalled()
  })

  // ML 13 kap. 24-25 §§: representation moms is deductible on a base of at
  // most 300 kr excl. moms per person and occasion. Every registration path
  // books the full VAT, so every path warns, not only the privately paid one.
  it('warns REPRESENTATION_VAT_CAP on an ordinary invoice booked on 6072', async () => {
    mockServiceClient.mockReturnValue(
      supabaseFor({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        suppliers: { data: SAMPLE_SUPPLIER, error: null },
        company_settings: {
          data: { accounting_method: 'accrual', defer_invoice_booking: true },
          error: null,
        },
        fiscal_periods: { data: { id: 'fp-1', is_closed: false, locked_at: null }, error: null },
        supplier_invoices: { data: SAMPLE_SI, error: null },
        supplier_invoice_items: { data: null, error: null },
        idempotency_keys: { data: null, error: null },
      }).supabase,
    )

    const res = await createSI(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/supplier-invoices`, {
        method: 'POST',
        body: JSON.stringify({
          supplier_id: SUPPLIER_ID,
          supplier_invoice_number: '2026-1235',
          invoice_date: '2026-05-10',
          due_date: '2026-06-09',
          items: [
            { description: 'Kundlunch', amount: 2000, account_number: '6072', vat_rate: 0.12 },
          ],
        }),
      }),
      companyParams(COMPANY_ID),
    )

    expect(res.status).toBe(201)
    const body = await res.json()
    expect(body.meta.warnings?.map((w: { code: string }) => w.code)).toContain('REPRESENTATION_VAT_CAP')
    // 300 kr is the base, not the deduction (accounted#86), under the current
    // ML 2023:200 paragraph, not ML 1994:200 8 kap. 1 §.
    const cap = body.meta.warnings.find((w: { code: string }) => w.code === 'REPRESENTATION_VAT_CAP')
    expect(cap.message_sv).toContain('underlag om högst 300 kr exkl. moms per person och tillfälle')
    expect(cap.message_sv).toContain('ML 13 kap. 24-25 §§')
    expect(cap.message_sv).not.toContain('8 kap. 1 §')
    expect(cap.message_en).toContain('base of at most SEK 300 excl. VAT per person')
  })
})
