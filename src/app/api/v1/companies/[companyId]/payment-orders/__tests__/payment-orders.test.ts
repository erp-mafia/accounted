/**
 * Bank payment orders through the v1 door of the operation registry
 * (src/lib/operations/payment-orders.ts):
 *   GET  /api/v1/companies/:companyId/payment-orders
 *   POST /api/v1/companies/:companyId/payment-orders
 *   GET  /api/v1/companies/:companyId/payment-orders/:id
 *   POST /api/v1/companies/:companyId/payment-orders/approve
 *   POST /api/v1/companies/:companyId/payment-orders/unapprove
 *   POST /api/v1/companies/:companyId/payment-orders/:id/cancel
 *   GET  /api/v1/companies/:companyId/payment-orders/availability
 *   GET  /api/v1/companies/:companyId/payment-orders/signing-link
 *
 * Auth, scope and envelope are withApiV1's; the rules are the services' in
 * lib/payments/orders. Signing never has a door: the link answers where a
 * person signs.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
vi.mock('@/lib/entitlements/has-capability', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/entitlements/has-capability')>()),
  hasCapability: vi.fn().mockResolvedValue(true),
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
// The services write payment orders through the service role.
const writer = vi.hoisted(() => ({ client: null as unknown }))
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => writer.client }))

import { addMonthsIso, todayIsoStockholm } from '@/lib/dates/iso'
import { validateApiKey, createServiceClientNoCookies, OAUTH_MCP_KEY_NAME } from '@/lib/auth/api-keys'
import {
  registerPaymentInitiationProvider,
  resetPaymentInitiationProviders,
  type PaymentInitiationProvider,
} from '@/lib/payments/initiation/provider'
import { makeSwedishIban } from '@/tests/helpers'
import { GET as listOrders, POST as prepareOrders } from '../route'
import { GET as getOrder } from '../[id]/route'
import { POST as cancelOrder } from '../[id]/cancel/route'
import { POST as approveOrders } from '../approve/route'
import { POST as unapproveOrders } from '../unapprove/route'
import { GET as availability } from '../availability/route'
import { GET as signingLink } from '../signing-link/route'

const mockValidate = validateApiKey as ReturnType<typeof vi.fn>
const mockServiceClient = createServiceClientNoCookies as ReturnType<typeof vi.fn>

interface TableResp {
  data?: unknown
  error?: unknown
}

/** Per-table queue mock that also records every (table, method, args). The last entry repeats. */
function makeClient(byTable: Record<string, TableResp | TableResp[]>) {
  const queues = new Map<string, TableResp[]>()
  for (const [t, val] of Object.entries(byTable)) queues.set(t, Array.isArray(val) ? [...val] : [val])
  const calls: Array<{ table: string; method: string; args: unknown[] }> = []
  const buildChain = (key: string): unknown =>
    new Proxy(
      {},
      {
        get(_target, prop) {
          if (prop === 'then') {
            return (resolve: (v: unknown) => void) => {
              const q = queues.get(key)
              resolve(q && q.length > 1 ? q.shift()! : (q?.[0] ?? { data: null, error: null }))
            }
          }
          return (...args: unknown[]) => {
            calls.push({ table: key, method: String(prop), args })
            return buildChain(key)
          }
        },
      },
    )
  const rpc = vi.fn((...args: unknown[]) => {
    calls.push({ table: `rpc:${String(args[0])}`, method: 'rpc', args })
    return buildChain(`rpc:${String(args[0])}`)
  })
  return { calls, from: vi.fn((table: string) => buildChain(table)), rpc }
}

const COMPANY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const ORDER_ID = 'b1111111-1111-4111-8111-111111111111'
const INVOICE_A = '11111111-1111-4111-8111-111111111111'
const ACCOUNT_ID = '41b00000-0000-4000-8000-000000000001'
const OWNER = { data: { company_id: COMPANY_ID, role: 'owner' }, error: null }
const MEMBER = { data: { company_id: COMPANY_ID, role: 'member' }, error: null }
const BASE = `https://x.test/api/v1/companies/${COMPANY_ID}/payment-orders`

function request(url: string, init: RequestInit = {}): Request {
  return new Request(url, {
    ...init,
    headers: {
      Authorization: 'Bearer test-fixture-not-a-real-key',
      'Idempotency-Key': crypto.randomUUID(),
      'Content-Type': 'application/json',
      ...((init.headers as Record<string, string>) ?? {}),
    },
  })
}

const companyParams = { params: Promise.resolve({ companyId: COMPANY_ID }) }
const orderParams = (id = ORDER_ID) => ({ params: Promise.resolve({ companyId: COMPANY_ID, id }) })

function orderRow(overrides: Record<string, unknown> = {}) {
  return {
    id: ORDER_ID,
    company_id: COMPANY_ID,
    supplier_invoice_id: INVOICE_A,
    batch_id: null,
    status: 'draft',
    amount: 737.5,
    currency: 'SEK',
    requested_execution_date: '2026-10-20',
    cash_account_id: ACCOUNT_ID,
    payee_type: 'bankgiro',
    payee_bankgiro: '50501055',
    payee_plusgiro: null,
    payee_clearing: null,
    payee_account: null,
    payee_iban: null,
    payee_name: 'Derome Bygg AB',
    payee_source: 'supplier',
    payee_check: 'known',
    reference_type: 'ocr',
    reference: '4400112233',
    end_to_end_id: 'ACCB1111',
    provider_status: null,
    provider_error_code: null,
    outcome_unknown_at: null,
    approved_at: null,
    submitted_at: null,
    signed_at: null,
    executed_at: null,
    cancelled_at: null,
    matched_at: null,
    created_at: '2026-10-10T09:00:00Z',
    updated_at: '2026-10-10T09:00:00Z',
    supplier_invoice: { supplier_invoice_number: 'CD3014794407', due_date: '2026-10-20', supplier: { name: 'Derome Bygg AB' } },
    ...overrides,
  }
}

const ACCOUNT_ROW = {
  id: ACCOUNT_ID,
  name: 'Företagskonto',
  ledger_account: '1930',
  iban: 'SE3550000000054910000003',
  currency: 'SEK',
  enabled: true,
  bank_connection: { bank_name: 'SEB' },
}
const INVOICE_ROW = {
  id: INVOICE_A,
  supplier_id: 'sup-1',
  status: 'approved',
  approved_at: '2026-09-29T08:00:00Z',
  due_date: addMonthsIso(todayIsoStockholm(), 6),
  remaining_amount: 737.5,
  currency: 'SEK',
  is_credit_note: false,
  payment_reference: '4400112233',
  supplier_invoice_number: 'CD3014794407',
  payee_bankgiro: null,
  payee_plusgiro: null,
  payee_clearing: null,
  payee_account: null,
}
const SUPPLIER_ROW = { id: 'sup-1', name: 'Derome Bygg AB', bankgiro: '5050-1055', plusgiro: null, bank_account: null, clearing_number: null, account_number: null }

const noBank = async (): Promise<never> => {
  throw new Error('the route contacted the bank')
}
const provider = {
  id: 'open_payments',
  isAvailableFor: () => true,
  createPayment: noBank,
  getPaymentState: noBank,
  createSigningBasket: noBank,
  startSigning: noBank,
  pollSigning: noBank,
  cancelPayment: noBank,
  getBankCapabilities: noBank,
  getCompanyVerification: async () => ({ status: 'valid' as const, validUntil: '2027-10-03' }),
  startCompanyVerification: noBank,
} as unknown as PaymentInitiationProvider

function client(byTable: Record<string, TableResp | TableResp[]> = {}) {
  const c = makeClient({
    company_members: MEMBER,
    company_settings: { data: { org_number: '5566778899', is_sandbox: false }, error: null },
    cash_accounts: { data: ACCOUNT_ROW, error: null },
    supplier_invoices: { data: [INVOICE_ROW], error: null },
    suppliers: { data: [SUPPLIER_ROW], error: null },
    supplier_payment_batch_items: { data: [], error: null },
    payment_orders: { data: [], error: null },
    payment_order_events: { data: null, error: null },
    bankid_identities: { data: null, error: null },
    ...byTable,
  })
  mockServiceClient.mockReturnValue(c)
  writer.client = c
  return c
}

beforeEach(() => {
  vi.clearAllMocks()
  resetPaymentInitiationProviders()
  registerPaymentInitiationProvider(provider)
  mockValidate.mockResolvedValue({
    userId: 'user-1',
    companyId: COMPANY_ID,
    apiKeyId: 'ak_1',
    apiKeyName: 'CI key',
    scopes: ['suppliers:read', 'suppliers:write'],
    mode: 'live',
  })
})

describe('GET /payment-orders', () => {
  it('401 when the API key is rejected', async () => {
    mockValidate.mockResolvedValue({ error: 'Invalid API key', status: 401 })
    client()
    expect((await listOrders(request(BASE), companyParams)).status).toBe(401)
  })

  it('403 without suppliers:read', async () => {
    mockValidate.mockResolvedValue({ userId: 'user-1', companyId: COMPANY_ID, scopes: ['invoices:read'], mode: 'live' })
    client({ company_members: OWNER })
    expect((await listOrders(request(BASE), companyParams)).status).toBe(403)
  })

  it('400 on an unknown status', async () => {
    client()
    const res = await listOrders(request(`${BASE}?status=paid`), companyParams)
    expect(res.status).toBe(400)
    expect((await res.json()).error.code).toBe('VALIDATION_ERROR')
  })

  it('answers the orders with qualified ids, scoped to the company', async () => {
    const c = client({ payment_orders: { data: [orderRow()], error: null } })
    const res = await listOrders(request(`${BASE}?status=open`), companyParams)
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.payment_orders).toHaveLength(1)
    expect(body.data.payment_orders[0]).toMatchObject({
      payment_order_id: ORDER_ID,
      supplier_invoice_id: INVOICE_A,
      status: 'draft',
      payee: { label: 'BG 5050-1055', check: 'known' },
      supplier_invoice: { supplier_name: 'Derome Bygg AB' },
    })
    expect(body.data.payment_orders[0]).not.toHaveProperty('id')
    expect(body.data.payment_orders[0].bank_confirming).toBe(false)
    expect(body.data.next_cursor).toBeNull()
    expect(c.calls.some((call) => call.table === 'payment_orders' && call.method === 'eq' && call.args[0] === 'company_id' && call.args[1] === COMPANY_ID)).toBe(true)
  })

  it('tells a signed payment the bank is still confirming from one nobody signed (crm#1777)', async () => {
    const waiting = { status: 'awaiting_signature', batch_id: 'c1111111-1111-4111-8111-111111111111', provider_status: 'RCVD' }
    client({
      payment_orders: {
        data: [
          orderRow({ ...waiting, signing: { status: 'signed' } }),
          orderRow({ ...waiting, id: 'b2222222-2222-4222-8222-222222222222', signing: { status: 'awaiting_signature' } }),
        ],
        error: null,
      },
    })
    const res = await listOrders(request(`${BASE}?status=awaiting_signature`), companyParams)
    expect(res.status).toBe(200)
    const orders = (await res.json()).data.payment_orders
    expect(orders.map((o: { status: string; bank_confirming: boolean }) => [o.status, o.bank_confirming])).toEqual([
      ['awaiting_signature', true],
      ['awaiting_signature', false],
    ])
    expect(orders[0]).not.toHaveProperty('signing')
  })

  it('tells a payment the bank does not find from one on its way, and when a person saw it in the online bank', async () => {
    const lost = { status: 'accepted', provider_payment_id: 'op-1', provider_status_at: '2026-10-18T13:45:00Z', provider_not_found_at: '2026-10-18T14:00:00Z' }
    client({
      payment_orders: {
        data: [
          orderRow(lost),
          orderRow({ ...lost, id: 'b2222222-2222-4222-8222-222222222222', seen_at_bank_at: '2026-10-19T08:00:00Z' }),
          orderRow({ ...lost, id: 'b3333333-3333-4333-8333-333333333333', provider_status_at: '2026-10-18T14:15:00Z' }),
        ],
        error: null,
      },
    })
    const orders = (await (await listOrders(request(BASE), companyParams)).json()).data.payment_orders
    expect(orders.map((o: { not_found_at_bank: boolean; seen_at_bank_at: string | null }) => [o.not_found_at_bank, o.seen_at_bank_at])).toEqual([
      [true, null],
      [true, '2026-10-19T08:00:00Z'],
      [false, null],
    ])
    expect(orders[0]).not.toHaveProperty('provider_not_found_at')
  })
})

describe('GET /payment-orders/:id', () => {
  it('404 PAYMENT_ORDER_NOT_FOUND for an unknown order', async () => {
    client({ payment_orders: { data: null, error: null } })
    const res = await getOrder(request(`${BASE}/${ORDER_ID}`), orderParams())
    expect(res.status).toBe(404)
    expect((await res.json()).error.code).toBe('PAYMENT_ORDER_NOT_FOUND')
  })

  it('answers one order', async () => {
    client({ payment_orders: { data: orderRow({ status: 'approved', approved_at: '2026-10-10T10:00:00Z' }), error: null } })
    const res = await getOrder(request(`${BASE}/${ORDER_ID}`), orderParams())
    expect(res.status).toBe(200)
    expect((await res.json()).data).toMatchObject({ payment_order_id: ORDER_ID, status: 'approved', approved_at: '2026-10-10T10:00:00Z' })
  })

  it('answers bank_confirming from the order\'s signing (crm#1777)', async () => {
    client({
      payment_orders: {
        data: orderRow({ status: 'awaiting_signature', batch_id: 'c1111111-1111-4111-8111-111111111111', provider_status: 'RCVD', signing: { status: 'signed' } }),
        error: null,
      },
    })
    const res = await getOrder(request(`${BASE}/${ORDER_ID}`), orderParams())
    expect(res.status).toBe(200)
    expect((await res.json()).data).toMatchObject({ status: 'awaiting_signature', bank_confirming: true })
  })
})

describe('POST /payment-orders (prepare)', () => {
  const post = (body: unknown, query = '') =>
    prepareOrders(request(`${BASE}${query}`, { method: 'POST', body: JSON.stringify(body) }), companyParams)

  it('403 without suppliers:write', async () => {
    mockValidate.mockResolvedValue({ userId: 'user-1', companyId: COMPANY_ID, scopes: ['suppliers:read'], mode: 'live' })
    client({ company_members: OWNER })
    expect((await post({ supplier_invoice_ids: [INVOICE_A], cash_account_id: ACCOUNT_ID })).status).toBe(403)
  })

  it('400 on an empty selection or a missing account', async () => {
    client()
    const empty = await post({ supplier_invoice_ids: [], cash_account_id: ACCOUNT_ID })
    expect(empty.status).toBe(400)
    expect((await empty.json()).error.code).toBe('VALIDATION_ERROR')
    expect((await post({ supplier_invoice_ids: [INVOICE_A] })).status).toBe(400)
  })

  it('dry run answers the lines and never calls create_payment_orders', async () => {
    const c = client()
    const res = await post({ supplier_invoice_ids: [INVOICE_A], cash_account_id: ACCOUNT_ID }, '?dry_run=true')
    expect(res.status).toBe(200)
    expect(res.headers.get('X-Dry-Run')).toBe('true')
    const body = await res.json()
    expect(body.data.dry_run).toBe(true)
    expect(body.data.preview.lines[0]).toMatchObject({ supplier_invoice_id: INVOICE_A, amount: 737.5, payee: { label: 'BG 5050-1055' } })
    expect(c.calls.some((call) => call.table === 'rpc:create_payment_orders')).toBe(false)
  })

  it('says in the dry run which open bank transaction an invoice looks paid by already, and prepares the payment all the same', async () => {
    const paidAlready = {
      cash_accounts: [{ data: ACCOUNT_ROW, error: null }, { data: [], error: null }],
      supplier_invoices: { data: [{ ...INVOICE_ROW, invoice_date: '2026-09-28', total: 737.5, payments: [] }], error: null },
      transactions: { data: [{ id: 'tx-1', date: '2026-10-08', amount: -737.5, currency: 'SEK', description: 'INTERNET BET 1', is_ignored: false }], error: null },
      open_bank_rows: { data: [{ id: 'tx-1' }], error: null },
      'rpc:create_payment_orders': { data: { ok: true, orders: [orderRow({ supplier_invoice: undefined })] }, error: null },
    }
    client(paidAlready)
    const body = await (await post({ supplier_invoice_ids: [INVOICE_A], cash_account_id: ACCOUNT_ID }, '?dry_run=true')).json()
    expect(body.data.preview.lines).toEqual([
      expect.objectContaining({ supplier_invoice_id: INVOICE_A, looks_paid: [{ code: 'unmatched_bank_row', transaction_id: 'tx-1', date: '2026-10-08', text: 'INTERNET BET 1' }] }),
    ])

    client(paidAlready)
    expect((await post({ supplier_invoice_ids: [INVOICE_A], cash_account_id: ACCOUNT_ID })).status).toBe(201)
  })

  it('201 with the drafts, what was skipped, and where a person signs', async () => {
    client({ 'rpc:create_payment_orders': { data: { ok: true, orders: [orderRow({ supplier_invoice: undefined })] }, error: null } })
    const res = await post({ supplier_invoice_ids: [INVOICE_A, '22222222-2222-4222-8222-222222222222'], cash_account_id: ACCOUNT_ID })
    expect(res.status).toBe(201)
    const body = await res.json()
    expect(body.data.payment_orders[0]).toMatchObject({ payment_order_id: ORDER_ID, status: 'draft' })
    expect(body.data.skipped).toEqual([{ supplier_invoice_id: '22222222-2222-4222-8222-222222222222', reason: 'not_found' }])
    expect(body.data.next.sign_in_app).toContain(`/payments?orders=${ORDER_ID}`)
  })

  it.each([
    ['a create', ''],
    ['a dry run', '?dry_run=true'],
  ])("400 on %s from a company's ordinary account at Nordea, saying which account to pay from, before anything is created", async (_name, query) => {
    const nordea = { bank_name: 'Nordea', bic: 'NDEASESS', psu_type: 'business' }
    const ordinary = { ...ACCOUNT_ROW, iban: makeSwedishIban('300'), bank_connection: nordea }
    const plusgiro = { ...ACCOUNT_ROW, id: '41b00000-0000-4000-8000-000000000002', name: 'Plusgirokonto', ledger_account: '1920', iban: makeSwedishIban('950'), bank_connection: nordea }
    const c = client({ cash_accounts: [{ data: ordinary, error: null }, { data: [ordinary, plusgiro], error: null }] })

    const res = await post({ supplier_invoice_ids: [INVOICE_A], cash_account_id: ACCOUNT_ID }, query)

    expect(res.status).toBe(400)
    const { error } = await res.json()
    expect(error).toMatchObject({
      code: 'PAYMENT_ORDERS_PLUSGIRO_ACCOUNT_REQUIRED',
      message: expect.stringContaining('Betala från Plusgirokonto (1920) i stället.'),
      message_en: expect.stringContaining('Pay from Plusgirokonto (1920) instead.'),
      details: {
        suggested_cash_account_id: plusgiro.id,
        skipped: [{ supplier_invoice_id: INVOICE_A, reason: 'plusgiro_account_required' }],
      },
      recovery_hint: expect.stringContaining('details.suggested_cash_account_id'),
    })
    expect(c.calls.some((call) => call.table === 'rpc:create_payment_orders')).toBe(false)
  })

  it('409 when the bank does not find a payment of the same amount to the payee, with a person as the only way on', async () => {
    client({
      'rpc:create_payment_orders': {
        data: null,
        error: { code: '23514', message: 'the bank does not find a payment of the same amount to the same payee', details: null, hint: 'same_payment_not_found_at_bank' },
      },
    })
    const res = await post({ supplier_invoice_ids: [INVOICE_A], cash_account_id: ACCOUNT_ID })
    expect(res.status).toBe(409)
    expect((await res.json()).error).toMatchObject({
      code: 'SAME_PAYMENT_NOT_FOUND_AT_BANK',
      message: expect.stringContaining('internetbanken'),
      message_en: expect.stringContaining('online bank'),
      recovery_hint: expect.stringContaining('no API call does'),
    })
  })

  it('PAYMENTS_UNAVAILABLE when no provider serves the company', async () => {
    resetPaymentInitiationProviders()
    client()
    const res = await post({ supplier_invoice_ids: [INVOICE_A], cash_account_id: ACCOUNT_ID })
    expect((await res.json()).error.code).toBe('PAYMENTS_UNAVAILABLE')
  })
})

describe('POST /payment-orders/approve and /unapprove', () => {
  it('400 on an empty list', async () => {
    client()
    const res = await approveOrders(request(`${BASE}/approve`, { method: 'POST', body: JSON.stringify({ payment_order_ids: [] }) }), companyParams)
    expect(res.status).toBe(400)
  })

  it('approve answers the approved ids and the signing link', async () => {
    client({ payment_orders: { data: [orderRow()], error: null } })
    const res = await approveOrders(
      request(`${BASE}/approve`, { method: 'POST', body: JSON.stringify({ payment_order_ids: [ORDER_ID] }) }),
      companyParams,
    )
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.approved_payment_order_ids).toEqual([ORDER_ID])
    expect(body.data.sign_in_app).toContain('/payments?orders=')
  })

  it('approve keeps whose approval in the caller\'s own system it relays in each order\'s history', async () => {
    const c = client({ payment_orders: { data: [orderRow()], error: null } })
    const res = await approveOrders(
      request(`${BASE}/approve`, {
        method: 'POST',
        body: JSON.stringify({ payment_order_ids: [ORDER_ID], approval_note: '  Approved in our client portal by Anna Berg  ' }),
      }),
      companyParams,
    )
    expect(res.status).toBe(200)
    const insert = c.calls.find((call) => call.table === 'payment_order_events' && call.method === 'insert')
    expect(insert?.args[0]).toEqual([
      expect.objectContaining({ event_type: 'approved', detail: expect.objectContaining({ approval_note: 'Approved in our client portal by Anna Berg' }) }),
    ])
  })

  it.each([
    ['a blank note', '   '],
    ['a note over 200 characters', 'x'.repeat(201)],
    ['a note on two lines', 'Anna Berg\nkundportalen'],
    ['a note with a line separator', 'Anna Berg\u2028kundportalen'],
    ['a note with a right-to-left override', 'Anna Berg \u202ekundportalen'],
    ['a note cut in the middle of a character', 'Anna Berg \ud83d'],
  ])('approve answers 400 on %s and approves nothing', async (_label, note) => {
    const c = client({ payment_orders: { data: [orderRow()], error: null } })
    const res = await approveOrders(
      request(`${BASE}/approve`, { method: 'POST', body: JSON.stringify({ payment_order_ids: [ORDER_ID], approval_note: note }) }),
      companyParams,
    )
    expect(res.status).toBe(400)
    expect(c.calls.some((call) => call.table === 'payment_orders' && call.method === 'update')).toBe(false)
  })

  it('approve refuses a new payee without its confirmation', async () => {
    client({ payment_orders: { data: [orderRow({ payee_check: 'new' })], error: null } })
    const res = await approveOrders(
      request(`${BASE}/approve`, { method: 'POST', body: JSON.stringify({ payment_order_ids: [ORDER_ID] }) }),
      companyParams,
    )
    expect((await res.json()).error.code).toBe('PAYMENT_ORDERS_PAYEE_CONFIRMATION_REQUIRED')
  })

  it('unapprove answers what went back to draft', async () => {
    client({ payment_orders: { data: [{ id: ORDER_ID }], error: null } })
    const res = await unapproveOrders(
      request(`${BASE}/unapprove`, { method: 'POST', body: JSON.stringify({ payment_order_ids: [ORDER_ID] }) }),
      companyParams,
    )
    expect(res.status).toBe(200)
    expect((await res.json()).data.unapproved_payment_order_ids).toEqual([ORDER_ID])
  })
})

/**
 * An agent connection on v1: the OAuth token an MCP client holds, which
 * credentialActor names mcp_oauth. Its approval follows the rule of
 * gnubok_approve_payment_orders: only payments to an account paid before,
 * never a confirmation (refused before any payment is read or written). A key
 * a person created and a service account's key approve and confirm as before.
 */
describe('POST /payment-orders/approve from an agent connection', () => {
  const KEY = { userId: 'user-1', companyId: COMPANY_ID, scopes: ['suppliers:read', 'suppliers:write'], mode: 'live' }
  /** An OAuth key told by its client alone: it does not carry the reserved name. */
  const NAMED_CONNECTOR = { ...KEY, apiKeyId: 'ak_named', apiKeyName: 'Claude', client: 'claude' }
  const AGENT_CONNECTIONS: Array<[string, Record<string, unknown>]> = [
    ['a built-in connector', { ...KEY, apiKeyId: 'ak_oauth', apiKeyName: OAUTH_MCP_KEY_NAME, client: 'claude' }],
    ['a partner client', { ...KEY, apiKeyId: 'ak_partner', apiKeyName: OAUTH_MCP_KEY_NAME, client: 'partner:example' }],
    ['an OAuth key older than the client column', { ...KEY, apiKeyId: 'ak_legacy', apiKeyName: OAUTH_MCP_KEY_NAME }],
    ['a connector key named other than the reserved name', NAMED_CONNECTOR],
  ]
  const AGENT = AGENT_CONNECTIONS[0][1]
  const ORDER_B = 'b2222222-2222-4222-8222-222222222222'
  const INVOICE_B = '22222222-2222-4222-8222-222222222222'
  const PERSON_KEYS: Array<[string, Record<string, unknown>]> = [
    ['a key a person created', { ...KEY, apiKeyId: 'ak_1', apiKeyName: 'CI key' }],
    ['a service account\'s key', { ...KEY, apiKeyId: 'ak_sa', apiKeyName: 'Synk', serviceAccount: { id: 'sa-1', name: 'Synk' } }],
  ]
  /** A salary payment to an employee account no salary has been paid to yet. */
  const UNCHECKED = orderRow({
    purpose: 'salary',
    supplier_invoice_id: null,
    supplier_invoice: null,
    payee_type: 'bank_account',
    payee_bankgiro: null,
    payee_clearing: '8327',
    payee_account: '9876543210',
    payee_name: 'Anna Berg',
    payee_source: 'employee',
    payee_check: 'unchecked',
    reference_type: 'message',
    reference: 'Lön oktober',
  })
  const approve = (body: unknown, query = '') =>
    approveOrders(request(`${BASE}/approve${query}`, { method: 'POST', body: JSON.stringify(body) }), companyParams)
  /** Every read or write of the payment orders and their history. */
  const ordersTouched = (c: ReturnType<typeof client>) =>
    c.calls.filter((call) => call.table === 'payment_orders' || call.table === 'payment_order_events')
  /** Every write of the payment orders and their history. */
  const ordersWritten = (c: ReturnType<typeof client>) =>
    c.calls.filter(
      (call) =>
        (call.table === 'payment_orders' && call.method === 'update') ||
        (call.table === 'payment_order_events' && call.method === 'insert'),
    )
  const approvedOrder = (c: ReturnType<typeof client>) =>
    c.calls.find((call) => call.table === 'payment_orders' && call.method === 'update' && (call.args[0] as { status?: string }).status === 'approved')

  it.each([
    ['a new account', orderRow({ payee_check: 'new' }), 'new'],
    ['a changed account', orderRow({ payee_check: 'changed' }), 'changed'],
    ['an employee account no salary was paid to yet', UNCHECKED, 'unchecked'],
  ])('refuses an agent connection\'s approval of a payment to %s, as gnubok_approve_payment_orders does, and writes nothing', async (_label, row, check) => {
    mockValidate.mockResolvedValue(AGENT)
    const c = client({ payment_orders: { data: [row], error: null } })
    const res = await approve({ payment_order_ids: [ORDER_ID] })
    expect(res.status).toBe(409)
    const { error } = await res.json()
    expect(error.code).toBe('PAYMENT_ORDERS_PAYEE_CONFIRMATION_REQUIRED')
    expect(error.details.orders).toEqual([expect.objectContaining({ payment_order_id: ORDER_ID, payee_check: check })])
    expect(error.details.accounts).toEqual([expect.objectContaining({ payment_order_ids: [ORDER_ID] })])
    expect(error.details.approve_in_app).toContain(`/payments?orders=${ORDER_ID}`)
    expect(error.message_en).toContain('gnubok_request_payment_approval')
    expect(ordersWritten(c)).toEqual([])
  })

  it.each([
    ['new', orderRow({ id: ORDER_B, supplier_invoice_id: INVOICE_B, payee_check: 'new' })],
    ['unchecked', { ...UNCHECKED, id: ORDER_B }],
  ])('refuses a selection with one account paid before and one %s, writing nothing, not even the one paid before', async (check, other) => {
    mockValidate.mockResolvedValue(AGENT)
    const c = client({ payment_orders: { data: [orderRow(), other], error: null } })
    const res = await approve({ payment_order_ids: [ORDER_ID, ORDER_B] })
    expect(res.status).toBe(409)
    const { error } = await res.json()
    expect(error.code).toBe('PAYMENT_ORDERS_PAYEE_CONFIRMATION_REQUIRED')
    expect(error.details.orders).toEqual([expect.objectContaining({ payment_order_id: ORDER_B, payee_check: check })])
    expect(ordersWritten(c)).toEqual([])
  })

  it('treats a connector key named other than the reserved name as an agent connection', async () => {
    mockValidate.mockResolvedValue(NAMED_CONNECTOR)
    const c = client({ payment_orders: { data: [orderRow({ payee_check: 'new' })], error: null } })
    const res = await approve({ payment_order_ids: [ORDER_ID] })
    expect(res.status).toBe(409)
    const { error } = await res.json()
    expect(error.code).toBe('PAYMENT_ORDERS_PAYEE_CONFIRMATION_REQUIRED')
    expect(error.details.accounts).toEqual([expect.objectContaining({ payment_order_ids: [ORDER_ID] })])
    expect(ordersWritten(c)).toEqual([])
  })

  it.each([
    ['a payment that is not found', [orderRow({ payee_check: 'new' })], [ORDER_ID, ORDER_B], 404, 'PAYMENT_ORDER_NOT_FOUND'],
    ['a payment that is no longer a draft', [orderRow({ payee_check: 'new', status: 'approved' })], [ORDER_ID], 409, 'PAYMENT_ORDERS_WRONG_STATUS'],
  ])('answers %s before the account, on the dry run as on the commit', async (_label, rows, ids, status, code) => {
    mockValidate.mockResolvedValue(AGENT)
    for (const query of ['?dry_run=true', '']) {
      const c = client({ payment_orders: { data: rows, error: null } })
      const res = await approve({ payment_order_ids: ids }, query)
      expect(res.status, query).toBe(status)
      expect((await res.json()).error.code, query).toBe(code)
      expect(ordersWritten(c)).toEqual([])
    }
  })

  it('refuses it on a dry run too, with the employee account masked', async () => {
    mockValidate.mockResolvedValue(AGENT)
    const c = client({ payment_orders: { data: [UNCHECKED], error: null } })
    const res = await approve({ payment_order_ids: [ORDER_ID] }, '?dry_run=true')
    expect(res.status).toBe(409)
    const body = await res.json()
    expect(body.error.code).toBe('PAYMENT_ORDERS_PAYEE_CONFIRMATION_REQUIRED')
    expect(body.error.details.orders).toEqual([expect.objectContaining({ payment_order_id: ORDER_ID, payee_check: 'unchecked' })])
    expect(JSON.stringify(body)).not.toContain('9876543210')
    expect(ordersWritten(c)).toEqual([])
  })

  it.each(PERSON_KEYS)('lets %s approve a payment to an employee account no salary was paid to yet, as before', async (_label, key) => {
    mockValidate.mockResolvedValue(key)
    const c = client({ payment_orders: { data: [UNCHECKED], error: null } })
    const res = await approve({ payment_order_ids: [ORDER_ID] })
    expect(res.status).toBe(200)
    expect((await res.json()).data.approved_payment_order_ids).toEqual([ORDER_ID])
    expect(approvedOrder(c)).toBeDefined()
  })

  it.each(AGENT_CONNECTIONS)('refuses a payee confirmation from %s before any payment is read or written', async (_label, key) => {
    mockValidate.mockResolvedValue(key)
    const c = client({ payment_orders: { data: [orderRow({ payee_check: 'new' })], error: null } })
    const res = await approve({ payment_order_ids: [ORDER_ID], confirmed_payee_invoice_ids: [INVOICE_A] })
    expect(res.status).toBe(403)
    const { error } = await res.json()
    expect(error.code).toBe('PAYMENT_ORDERS_PAYEE_CONFIRMATION_NEEDS_PERSON')
    expect(error.message).toContain('gnubok_request_payment_approval')
    expect(error.message_en).toContain('gnubok_request_payment_approval')
    expect(error.message_en).toContain('Betalningar')
    expect(error.details.approve_in_app).toContain(`/payments?orders=${ORDER_ID}`)
    expect(ordersTouched(c)).toEqual([])
  })

  it('refuses it on a dry run too, so no preview promises the write', async () => {
    mockValidate.mockResolvedValue(AGENT)
    const c = client({ payment_orders: { data: [orderRow({ payee_check: 'new' })], error: null } })
    const res = await approve({ payment_order_ids: [ORDER_ID], confirmed_payee_invoice_ids: [INVOICE_A] }, '?dry_run=true')
    expect(res.status).toBe(403)
    expect((await res.json()).error.code).toBe('PAYMENT_ORDERS_PAYEE_CONFIRMATION_NEEDS_PERSON')
    expect(ordersTouched(c)).toEqual([])
  })

  it.each([
    ['without confirmations', {}],
    ['with an empty confirmation list', { confirmed_payee_invoice_ids: [] }],
  ])('approves payments to an account paid before %s', async (_label, extra) => {
    mockValidate.mockResolvedValue(AGENT)
    const c = client({ payment_orders: { data: [orderRow()], error: null } })
    const res = await approve({ payment_order_ids: [ORDER_ID], ...extra })
    expect(res.status).toBe(200)
    expect((await res.json()).data.approved_payment_order_ids).toEqual([ORDER_ID])
    expect(approvedOrder(c)).toBeDefined()
  })

  it.each(PERSON_KEYS)('lets %s confirm a new account as before', async (_label, key) => {
    mockValidate.mockResolvedValue(key)
    const c = client({ payment_orders: { data: [orderRow({ payee_check: 'new' })], error: null } })
    const res = await approve({ payment_order_ids: [ORDER_ID], confirmed_payee_invoice_ids: [INVOICE_A] })
    expect(res.status).toBe(200)
    expect((await res.json()).data.approved_payment_order_ids).toEqual([ORDER_ID])
    const insert = c.calls.find((call) => call.table === 'payment_order_events' && call.method === 'insert')
    expect(insert?.args[0]).toEqual([
      expect.objectContaining({ event_type: 'approved', detail: expect.objectContaining({ confirmed_payee: 'new' }) }),
    ])
  })

  it('401 when the token is rejected, before any payment is read', async () => {
    mockValidate.mockResolvedValue({ error: 'Invalid API key', status: 401 })
    const c = client({ payment_orders: { data: [orderRow({ payee_check: 'new' })], error: null } })
    const res = await approve({ payment_order_ids: [ORDER_ID], confirmed_payee_invoice_ids: [INVOICE_A] })
    expect(res.status).toBe(401)
    expect(ordersTouched(c)).toEqual([])
  })

  it('400 on a malformed confirmation from an agent connection, before the refusal', async () => {
    mockValidate.mockResolvedValue(AGENT)
    const c = client({ payment_orders: { data: [orderRow({ payee_check: 'new' })], error: null } })
    const res = await approve({ payment_order_ids: [ORDER_ID], confirmed_payee_invoice_ids: ['not-an-id'] })
    expect(res.status).toBe(400)
    expect((await res.json()).error.code).toBe('VALIDATION_ERROR')
    expect(ordersTouched(c)).toEqual([])
  })
})

describe('POST /payment-orders/:id/cancel', () => {
  it('404 for an unknown order', async () => {
    client({ payment_orders: { data: [], error: null } })
    const res = await cancelOrder(request(`${BASE}/${ORDER_ID}/cancel`, { method: 'POST', body: '{}' }), orderParams())
    expect(res.status).toBe(404)
    expect((await res.json()).error.code).toBe('PAYMENT_ORDER_NOT_FOUND')
  })

  it('cancels a draft without asking the bank', async () => {
    client({ payment_orders: { data: [orderRow()], error: null } })
    const res = await cancelOrder(request(`${BASE}/${ORDER_ID}/cancel`, { method: 'POST', body: '{}' }), orderParams())
    expect(res.status).toBe(200)
    expect((await res.json()).data).toEqual({ payment_order_id: ORDER_ID, cancelled: true, status: 'cancelled' })
  })
})

describe('GET /payment-orders/availability and /signing-link', () => {
  it('availability masks the IBAN', async () => {
    client({ cash_accounts: { data: [ACCOUNT_ROW], error: null } })
    const res = await availability(request(`${BASE}/availability`), companyParams)
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.available).toBe(true)
    expect(body.data.accounts[0]).toMatchObject({ cash_account_id: ACCOUNT_ID, iban: 'SE35 **** 0003', payable: true })
  })

  it('signing-link counts what waits and points at the Betalningar page', async () => {
    client({
      payment_orders: {
        data: [
          { id: ORDER_ID, status: 'draft', outcome_unknown_at: null },
          { id: 'x', status: 'approved', outcome_unknown_at: null },
        ],
        error: null,
      },
    })
    const res = await signingLink(request(`${BASE}/signing-link?payment_order_ids=${ORDER_ID}`), companyParams)
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data).toMatchObject({ awaiting_approval: 1, awaiting_signature: 1, at_bank: 0, outcome_unknown: 0, verification: { status: 'valid' } })
    expect(body.data.url).toContain(`/payments?orders=${ORDER_ID}`)
  })

  it('signing-link 400 on an id that is not a uuid', async () => {
    client()
    const res = await signingLink(request(`${BASE}/signing-link?payment_order_ids=nope`), companyParams)
    expect(res.status).toBe(400)
  })
})
