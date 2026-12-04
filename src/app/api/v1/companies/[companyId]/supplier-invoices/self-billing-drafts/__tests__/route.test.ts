/**
 * The v1 doors of the self-billing drafts (#4105): a register-only key saves
 * and deletes drafts (nothing is numbered or posted), issuing needs
 * suppliers:write, and the preview is a PDF. The registration and the
 * renderer are mocked: scope, envelopes and the wiring to the service.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

beforeAll(() => {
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
vi.mock('@/lib/supplier-invoices/create', async () => {
  const actual = await vi.importActual<typeof import('@/lib/supplier-invoices/create')>('@/lib/supplier-invoices/create')
  return { ...actual, createSupplierInvoice: vi.fn() }
})
const { mockRender } = vi.hoisted(() => ({ mockRender: vi.fn() }))
vi.mock('@/lib/supplier-invoices/self-billing/render', async () => {
  const actual = await vi.importActual<typeof import('@/lib/supplier-invoices/self-billing/render')>(
    '@/lib/supplier-invoices/self-billing/render',
  )
  return { ...actual, renderSelfBillingPdfBuffer: mockRender }
})

import { validateApiKey, createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { createSupplierInvoice } from '@/lib/supplier-invoices/create'
import { createTableMockSupabase } from '@/tests/helpers'
import { GET as listDrafts, POST as createDraft } from '../route'
import { DELETE as deleteDraft } from '../[id]/route'
import { POST as issueDraft } from '../[id]/issue/route'
import { GET as draftPdf } from '../[id]/pdf/route'

const mockValidate = validateApiKey as ReturnType<typeof vi.fn>
const mockServiceClient = createServiceClientNoCookies as ReturnType<typeof vi.fn>
const mockCreate = createSupplierInvoice as ReturnType<typeof vi.fn>

const COMPANY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const SUPPLIER_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const DRAFT_ID = '22222222-2222-4222-8222-222222222222'
const USER_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
const BASE = `http://localhost/api/v1/companies/${COMPANY_ID}/supplier-invoices/self-billing-drafts`

const BODY = {
  supplier_id: SUPPLIER_ID,
  is_self_billed: true,
  invoice_date: '2026-12-04',
  items: [{ description: 'Energi november', amount: 1000, account_number: '4010', vat_rate: 0.25 }],
}

const PREVIEW = {
  self_billing_agreement_ref: 'Flexavtal 2026',
  invoice_date: '2026-12-04',
  due_date: '2027-01-03',
  delivery_date: null,
  currency: 'SEK',
  subtotal: 1000,
  vat_amount: 250,
  total: 1250,
  items: [{ sort_order: 0, description: 'Energi november', quantity: 1, unit: 'st', unit_price: 1000, line_total: 1000, vat_rate: 0.25, vat_amount: 250 }],
}

const SNAPSHOT = {
  v: 1,
  seller: { name: 'Exempel Energi AB', org_number: null, vat_number: 'SE559988776601', address_line1: 'Bruksvägen 2', address_line2: null, postal_code: '662 30', city: 'Åmål', country: 'SE' },
  buyer: { name: 'Exempelbolaget AB', org_number: '5566778899', vat_number: null, address_line1: 'Storgatan 1', address_line2: null, postal_code: '111 22', city: 'Stockholm', country: 'SE' },
  pay_to: { bankgiro: null, plusgiro: null, iban: null, bic: null, clearing_number: null, account_number: null },
  agreement_ref: 'Flexavtal 2026',
  acceptance_text: 'Godkänd enligt avtalet.',
  credits: null,
}

const DRAFT_ROW = {
  id: DRAFT_ID,
  supplier_id: SUPPLIER_ID,
  payload: BODY,
  invoice_date: '2026-12-04',
  due_date: '2027-01-03',
  currency: 'SEK',
  subtotal: 1000,
  vat_amount: 250,
  total: 1250,
  self_billing_agreement_ref: 'Flexavtal 2026',
  created_by: USER_ID,
  issuing_since: null,
  created_at: '2026-12-04T09:00:00Z',
  supplier: { name: 'Exempel Energi AB' },
}

function keyWith(scopes: string[]) {
  mockValidate.mockResolvedValue({
    userId: USER_ID,
    companyId: COMPANY_ID,
    apiKeyId: 'ak_1',
    apiKeyName: 'Billing system',
    scopes,
    mode: 'live',
  })
}

type Chain = { method: string; args: unknown[] }[]

function install(draft: Record<string, unknown> | null) {
  const mock = createTableMockSupabase({
    company_members: { data: { user_id: USER_ID, company_id: COMPANY_ID, role: 'owner' }, error: null },
    self_billing_drafts: (chain: Chain) => {
      if (chain.some((c) => c.method === 'update')) return { data: [{ id: DRAFT_ID }] }
      if (chain.some((c) => c.method === 'delete')) return { data: [{ id: DRAFT_ID }] }
      return { data: draft }
    },
    supplier_invoices: { data: null },
    company_settings: { data: null },
  } as never)
  mockServiceClient.mockReturnValue(mock.supabase)
  return mock
}

function req(method: string, url: string, body?: unknown): Request {
  return new Request(url, {
    method,
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer test-fixture-not-a-real-key',
      ...(method === 'GET' ? {} : { 'Idempotency-Key': `idem-${method}-${url}-${Math.random()}` }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
}

const companyParams = { params: Promise.resolve({ companyId: COMPANY_ID }) }
const draftParams = (id = DRAFT_ID) => ({ params: Promise.resolve({ companyId: COMPANY_ID, id }) })

beforeEach(() => {
  vi.clearAllMocks()
  keyWith(['suppliers:read', 'suppliers:register'])
  install(DRAFT_ROW)
  mockCreate.mockResolvedValue({ ok: true, dryRun: true, preview: PREVIEW, selfBillingSnapshot: SNAPSHOT })
  mockRender.mockResolvedValue(Buffer.from('%PDF-1.3 draft'))
})

describe('POST /supplier-invoices/self-billing-drafts', () => {
  it('401 without a valid key', async () => {
    mockValidate.mockResolvedValue({ error: 'Invalid API key', status: 401 })
    expect((await createDraft(req('POST', BASE, BODY), companyParams)).status).toBe(401)
    expect(mockCreate).not.toHaveBeenCalled()
  })

  it('400 for a body that is not a self-billing registration', async () => {
    const { is_self_billed: _ignored, ...ordinary } = BODY
    const res = await createDraft(req('POST', BASE, ordinary), companyParams)
    expect(res.status).toBe(400)
    expect(mockCreate).not.toHaveBeenCalled()
  })

  it('lets a register-only key save a draft: the registration runs as a dry run only', async () => {
    const res = await createDraft(req('POST', BASE, BODY), companyParams)
    expect(res.status).toBe(201)
    const json = await res.json()
    expect(json.data).toMatchObject({ id: DRAFT_ID, total: 1250, supplier_name: 'Exempel Energi AB' })
    expect(mockCreate).toHaveBeenCalledTimes(1)
    expect(mockCreate.mock.calls[0][2]).toEqual({ dryRun: true })
  })

  it('answers the registration\'s refusal', async () => {
    mockCreate.mockResolvedValue({ ok: false, code: 'SI_SELF_BILL_AGREEMENT_MISSING', details: { supplier_id: SUPPLIER_ID } })
    const res = await createDraft(req('POST', BASE, BODY), companyParams)
    expect(res.status).toBe(400)
    expect((await res.json()).error.code).toBe('SI_SELF_BILL_AGREEMENT_MISSING')
  })
})

describe('GET /supplier-invoices/self-billing-drafts', () => {
  it('lists the drafts for a read key', async () => {
    keyWith(['suppliers:read'])
    install(DRAFT_ROW)
    const mock = createTableMockSupabase({
      company_members: { data: { user_id: USER_ID, company_id: COMPANY_ID, role: 'owner' }, error: null },
      self_billing_drafts: { data: [DRAFT_ROW] },
    } as never)
    mockServiceClient.mockReturnValue(mock.supabase)
    const res = await listDrafts(req('GET', BASE), companyParams)
    expect(res.status).toBe(200)
    expect((await res.json()).data.drafts).toEqual([expect.objectContaining({ id: DRAFT_ID, issuing: false })])
  })
})

describe('POST /supplier-invoices/self-billing-drafts/:id/issue', () => {
  it('403 for a register-only key: issuing draws the number and posts the verifikat', async () => {
    const res = await issueDraft(req('POST', `${BASE}/${DRAFT_ID}/issue`, {}), draftParams())
    expect(res.status).toBe(403)
    expect(mockCreate).not.toHaveBeenCalled()
  })

  it('issues with a write key and answers the number', async () => {
    keyWith(['suppliers:read', 'suppliers:write'])
    install(DRAFT_ROW)
    mockCreate.mockResolvedValue({
      ok: true,
      dryRun: false,
      invoice: { id: 'si-7', supplier_invoice_number: 'SF-007', self_billing_number: 7, status: 'registered', document_id: null },
      items: [],
      registrationJournalEntryId: null,
      paymentJournalEntryId: null,
      expenseClaim: null,
      warnings: [],
    })
    const res = await issueDraft(req('POST', `${BASE}/${DRAFT_ID}/issue`, {}), draftParams())
    expect(res.status).toBe(200)
    expect((await res.json()).data).toMatchObject({ supplier_invoice_number: 'SF-007', self_billing_number: 7, already_issued: false })
    expect(mockCreate.mock.calls[0][2]).toEqual({ selfBillingDraftId: DRAFT_ID })
  })

  it('404 for a draft that is gone', async () => {
    keyWith(['suppliers:read', 'suppliers:write'])
    install(null)
    const res = await issueDraft(req('POST', `${BASE}/${DRAFT_ID}/issue`, {}), draftParams())
    expect(res.status).toBe(404)
    expect((await res.json()).error.code).toBe('SI_SELF_BILL_DRAFT_NOT_FOUND')
  })
})

describe('DELETE /supplier-invoices/self-billing-drafts/:id', () => {
  it('lets a register-only key delete a draft', async () => {
    const res = await deleteDraft(req('DELETE', `${BASE}/${DRAFT_ID}`), draftParams())
    expect(res.status).toBe(200)
    // The draft's typed handle is stamped beside its id (lib/api/v1/handles.ts).
    expect((await res.json()).data).toEqual({ id: DRAFT_ID, handle: `sbd_${DRAFT_ID.replace(/-/g, '')}`, deleted: true })
  })
})

describe('GET /supplier-invoices/self-billing-drafts/:id/pdf', () => {
  it('400 for an id that is not a uuid', async () => {
    expect((await draftPdf(req('GET', `${BASE}/nope/pdf`), draftParams('nope'))).status).toBe(400)
  })

  it('404 for a draft that is gone', async () => {
    install(null)
    expect((await draftPdf(req('GET', `${BASE}/${DRAFT_ID}/pdf`), draftParams())).status).toBe(404)
    expect(mockRender).not.toHaveBeenCalled()
  })

  it('renders the preview stamped as a draft', async () => {
    const res = await draftPdf(req('GET', `${BASE}/${DRAFT_ID}/pdf`), draftParams())
    expect(res.status).toBe(200)
    expect(res.headers.get('Content-Type')).toBe('application/pdf')
    expect(mockRender).toHaveBeenCalledWith(expect.objectContaining({ draft: true, snapshot: SNAPSHOT }))
  })
})
