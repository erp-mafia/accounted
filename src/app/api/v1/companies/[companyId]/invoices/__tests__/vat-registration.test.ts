/**
 * vat_registration_id on POST /invoices, PATCH and GET /invoices/:id: an
 * invoice under a VAT registration in another country, chosen on the invoice.
 * The rules are in lib/invoices/__tests__/registration-vat-rules.test.ts and
 * build-invoice-write-vat-registration.test.ts; these pin the API: auth,
 * validation, the refusals' codes, the dry run and what is written.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createRowsMockSupabase, makeCustomer, makeVatRegistration, vatRegistrationChart, vatRegistrationRow } from '@/tests/helpers'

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
vi.mock('@/lib/entitlements/multi-user', async () => {
  const actual = await vi.importActual<typeof import('@/lib/entitlements/multi-user')>('@/lib/entitlements/multi-user')
  return { ...actual, getMultiUserState: vi.fn().mockResolvedValue({ state: 'active' }), isMembershipDormant: () => false }
})
vi.mock('@/lib/init', () => ({ ensureInitialized: vi.fn() }))
vi.mock('@/lib/currency/riksbanken', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/currency/riksbanken')>()),
  fetchExchangeRate: vi.fn(async () => ({ rate: 11.4523, date: '2027-01-14' })),
}))

import { createServiceClientNoCookies, validateApiKey } from '@/lib/auth/api-keys'
import { GET, PATCH } from '../[id]/route'
import { POST } from '../route'

const COMPANY = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const CUSTOMER = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const INVOICE = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
const BASE = `https://x.test/api/v1/companies/${COMPANY}/invoices`
const NL = makeVatRegistration({ vat_registration_id: '6f1d0000-0000-4000-8000-000000000001' })
const UNKNOWN = '6f1d0000-0000-4000-8000-0000000000ff'

const BODY = {
  customer_id: CUSTOMER,
  invoice_date: '2027-01-15',
  due_date: '2027-02-14',
  currency: 'EUR',
  vat_registration_id: NL.vat_registration_id,
  vat_treatment: 'standard',
  items: [{ description: 'Hundfoder 12 kg', quantity: 10, unit: 'st', unit_price: 100, vat_rate: 21 }],
}

/** A draft under the Swedish number: goods to the Netherlands, 0 %. */
const swedishDraft = {
  id: INVOICE,
  company_id: COMPANY,
  customer_id: CUSTOMER,
  document_type: 'invoice',
  status: 'draft',
  invoice_number: null,
  journal_entry_id: null,
  credited_invoice_id: null,
  is_self_billed: false,
  invoice_date: '2027-01-15',
  due_date: '2027-02-14',
  currency: 'EUR',
  subtotal: 1000,
  vat_amount: 0,
  total: 1000,
  vat_treatment: 'reverse_charge',
  vat_treatment_override: 'reverse_charge',
  delivery_country: 'NL',
  vat_registration_id: null as string | null,
  seller_vat_number: null as string | null,
  moms_ruta: '35',
  default_dimensions: {},
}
const line = {
  invoice_id: INVOICE,
  sort_order: 0,
  line_type: 'product',
  description: 'Hundfoder 12 kg',
  quantity: 10,
  unit: 'st',
  unit_price: 100,
  line_total: 1000,
  vat_rate: 0,
  vat_amount: 0,
  revenue_account: null as string | null,
  vat_account: null as string | null,
  dimensions: {},
}

function company({ invoices = [] as Record<string, unknown>[], items = [] as Record<string, unknown>[] } = {}) {
  const writes: { table: string; method: string; row: unknown }[] = []
  const { supabase } = createRowsMockSupabase(
    {
      company_members: [{ company_id: COMPANY, user_id: 'user-1', role: 'owner' }],
      customers: [
        {
          ...makeCustomer({ id: CUSTOMER, customer_type: 'eu_business', country: 'NL', vat_number: 'NL811234567B01', vat_number_validated: true }),
          company_id: COMPANY,
        },
      ],
      company_settings: [{ company_id: COMPANY, vat_registered: true, accounting_method: 'accrual' }],
      chart_of_accounts: vatRegistrationChart(NL, COMPANY),
      vat_registrations: [vatRegistrationRow(NL, COMPANY)],
      invoices,
      invoice_items: items,
      articles: [],
    },
    writes,
  )
  ;(createServiceClientNoCookies as ReturnType<typeof vi.fn>).mockReturnValue(supabase)
  return (table: string, method: string) =>
    writes.filter((write) => write.table === table && write.method === method).map((write) => write.row)
}

const request = (url: string, method: string, body?: unknown) =>
  new Request(url, {
    method,
    headers: {
      Authorization: 'Bearer test-fixture-not-a-real-key',
      'Idempotency-Key': crypto.randomUUID(),
      'Content-Type': 'application/json',
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
const create = (body: unknown, query = '') => POST(request(`${BASE}${query}`, 'POST', body), { params: Promise.resolve({ companyId: COMPANY }) })
const one = { params: Promise.resolve({ companyId: COMPANY, id: INVOICE }) }
const update = (body: unknown, query = '') => PATCH(request(`${BASE}/${INVOICE}${query}`, 'PATCH', body), one)

beforeEach(() => {
  vi.clearAllMocks()
  ;(validateApiKey as ReturnType<typeof vi.fn>).mockResolvedValue({
    userId: 'user-1',
    companyId: COMPANY,
    apiKeyId: 'key-1',
    scopes: ['invoices:read', 'invoices:write'],
    mode: 'live',
  })
})

describe('POST /invoices with vat_registration_id', () => {
  it('returns 401 without a valid key', async () => {
    company()
    ;(validateApiKey as ReturnType<typeof vi.fn>).mockResolvedValue({ error: 'Invalid API key', status: 401 })
    expect((await create(BODY)).status).toBe(401)
  })

  it.each([
    ['an id that is none', { vat_registration_id: 'NL123456789B13' }, 400, 'VALIDATION_ERROR'],
    ['a registration the company does not have', { vat_registration_id: UNKNOWN }, 404, 'VAT_REGISTRATION_NOT_FOUND'],
    ['no kind of sale', { vat_treatment: undefined }, 400, 'INVOICE_VAT_REGISTRATION_TREATMENT_REQUIRED'],
    ['a Swedish rate', { items: [{ ...BODY.items[0], vat_rate: 25 }] }, 400, 'INVOICE_CREATE_VAT_RULE_VIOLATION'],
  ])('refuses %s, and writes nothing', async (_label, over, status, code) => {
    const written = company()
    const response = await create({ ...BODY, ...over })
    expect(response.status).toBe(status)
    expect((await response.json()).error.code).toBe(code)
    expect(written('invoices', 'insert')).toEqual([])
  })

  it('refuses a received self-billing invoice under one, dry run too: it would be booked as a Swedish sale', async () => {
    const written = company()
    const selfBilled = { ...BODY, is_self_billed: true, external_invoice_number: 'SB-1' }
    for (const query of ['', '?dry_run=true']) {
      const response = await create(selfBilled, query)
      expect(response.status).toBe(400)
      expect((await response.json()).error).toMatchObject({
        code: 'VALIDATION_ERROR',
        details: { issues: [{ field: 'vat_registration_id' }] },
      })
    }
    expect(written('invoices', 'insert')).toEqual([])
  })

  it('answers a dry run with the number and VAT the invoice would have, and creates it so', async () => {
    const expected = {
      vat_treatment: 'foreign_registration',
      vat_treatment_override: 'standard',
      vat_registration_id: NL.vat_registration_id,
      seller_vat_number: 'NL123456789B13',
      moms_ruta: null,
      vat_amount: 210,
      total: 1210,
    }
    const dry = company()
    const preview = await create(BODY, '?dry_run=true')
    expect(preview.status).toBe(200)
    expect((await preview.json()).data.preview).toMatchObject(expected)
    expect(dry('invoices', 'insert')).toEqual([])

    const written = company()
    expect((await create(BODY)).status).toBe(201)
    expect(written('invoices', 'insert')).toEqual([expect.objectContaining(expected)])
    expect(written('invoice_items', 'insert')).toEqual([
      [expect.objectContaining({ vat_rate: 21, vat_amount: 210, revenue_account: '3110', vat_account: '2680' })],
    ])
  })
})

describe('a stored invoice', () => {
  const dutchDraft = {
    ...swedishDraft,
    vat_amount: 210,
    total: 1210,
    vat_treatment: 'foreign_registration',
    vat_treatment_override: 'standard',
    delivery_country: null,
    vat_registration_id: NL.vat_registration_id,
    seller_vat_number: 'NL123456789B13',
    moms_ruta: null,
  }

  it('is answered with its registration and the number it prints', async () => {
    company({ invoices: [dutchDraft] })
    const response = await GET(request(`${BASE}/${INVOICE}`, 'GET'), one)
    expect(response.status).toBe(200)
    expect((await response.json()).data).toMatchObject({
      vat_registration_id: NL.vat_registration_id,
      seller_vat_number: 'NL123456789B13',
    })
  })

  const goods = { description: 'Hundfoder 12 kg', quantity: 10, unit: 'st', unit_price: 100 }

  it('PATCH moves a draft to a registration, with its lines on the accounts there', async () => {
    const written = company({ invoices: [swedishDraft], items: [line] })
    const response = await update({
      vat_registration_id: NL.vat_registration_id,
      vat_treatment: 'reverse_charge_domestic',
      items: [{ ...goods, vat_rate: 0 }],
    })
    expect(response.status).toBe(200)
    expect(written('invoices', 'update')).toEqual([
      expect.objectContaining({
        vat_treatment: 'foreign_registration',
        vat_treatment_override: 'reverse_charge_domestic',
        delivery_country: null,
        vat_registration_id: NL.vat_registration_id,
        seller_vat_number: 'NL123456789B13',
        moms_ruta: null,
      }),
    ])
    expect(written('invoice_items', 'insert')).toEqual([[expect.objectContaining({ vat_rate: 0, revenue_account: '3112', vat_account: null })]])
  })

  it('PATCH null puts a draft back under the Swedish number, off the accounts of the registration', async () => {
    const written = company({
      invoices: [{ ...dutchDraft, vat_treatment_override: 'reverse_charge_domestic', vat_amount: 0, total: 1000 }],
      items: [{ ...line, revenue_account: '3112' }],
    })
    const response = await update({ vat_registration_id: null, items: [goods] })
    expect(response.status).toBe(200)
    expect(written('invoices', 'update')).toEqual([
      expect.objectContaining({ vat_treatment: 'reverse_charge', vat_registration_id: null, seller_vat_number: null, moms_ruta: '39' }),
    ])
    const [[rebuilt]] = written('invoice_items', 'insert') as Record<string, unknown>[][]
    expect(rebuilt.revenue_account ?? null).toBeNull()
    expect(rebuilt.vat_account ?? null).toBeNull()
  })

  it.each([
    ['to a registration', swedishDraft, { vat_registration_id: NL.vat_registration_id, vat_treatment: 'reverse_charge_domestic' }],
    ['to another registration', dutchDraft, { vat_registration_id: UNKNOWN, vat_treatment: 'standard' }],
    ['back to the Swedish number', dutchDraft, { vat_registration_id: null }],
  ])('PATCH refuses to move a draft %s without its lines: 0 % there is not 0 % here', async (_label, draft, body) => {
    const written = company({ invoices: [draft], items: [line] })
    for (const query of ['', '?dry_run=true']) {
      const response = await update(body, query)
      expect(response.status).toBe(400)
      expect((await response.json()).error).toMatchObject({ code: 'VALIDATION_ERROR', details: { field: 'items' } })
    }
    expect(written('invoices', 'update')).toEqual([])
    expect(written('invoice_items', 'insert')).toEqual([])
  })

  it('PATCH takes the registration the draft already has without lines, in capitals too', async () => {
    const written = company({ invoices: [dutchDraft], items: [{ ...line, vat_rate: 21, vat_amount: 210, revenue_account: '3110', vat_account: '2680' }] })
    const response = await update({ vat_registration_id: NL.vat_registration_id.toUpperCase(), vat_treatment: 'standard' })
    expect(response.status).toBe(200)
    expect(written('invoices', 'update')).toEqual([
      expect.objectContaining({ vat_registration_id: NL.vat_registration_id, vat_treatment_override: 'standard' }),
    ])
    expect(written('invoice_items', 'insert')).toEqual([
      [expect.objectContaining({ vat_rate: 21, revenue_account: '3110', vat_account: '2680' })],
    ])
  })
})
