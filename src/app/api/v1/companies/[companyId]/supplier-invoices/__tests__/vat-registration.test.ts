/**
 * The v1 supplier invoice routes for a purchase under a VAT registration in
 * another country: the two fields in, the figures and accounts out, and the
 * refusals by code. The rules are tested in lib/supplier-invoices/__tests__.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/auth/api-keys', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/api-keys')>()),
  validateApiKey: vi.fn(),
  createServiceClientNoCookies: vi.fn(),
}))
vi.mock('@supabase/supabase-js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@supabase/supabase-js')>()),
  createClient: vi.fn().mockReturnValue({}),
}))
vi.mock('@/lib/supplier-invoices/reference-reuse-notice', () => ({ referenceReuseNotice: vi.fn(async () => null) }))
vi.mock('@/lib/vat/voucher-filed-period-warning', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/vat/voucher-filed-period-warning')>()),
  filedPeriodVoucherWarning: vi.fn(async () => null),
}))

import { createServiceClientNoCookies, validateApiKey } from '@/lib/auth/api-keys'
import { planRegistrationAccounts, registrationSlots } from '@/lib/vat/vat-registration-rules'
import { createTableMockSupabase, type TableMockResolver } from '@/tests/helpers'
import { GET as list, POST as create } from '../route'
import { GET as detail } from '../[id]/route'
import { POST as markPaid } from '../[id]/mark-paid/route'

const COMPANY = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const SUPPLIER = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const INVOICE = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const NL = '7a0c9a52-0b0f-4b0e-8a3b-1d1a5a7d9f01'
const BASE = `https://x.test/api/v1/companies/${COMPANY}/supplier-invoices`

const OPEN_PERIOD: TableMockResolver = (chain) =>
  chain.some((c) => c.method === 'limit') ? { data: [{ id: 'fp-1' }] } : { data: { id: 'fp-1', is_closed: false, locked_at: null } }
const account = (account_number: string) => ({
  account_number, account_name: account_number, account_class: Number(account_number[0]), is_active: true,
  default_vat_rate: null, default_vat_treatment: null, vat_box: null,
})

let db: ReturnType<typeof createTableMockSupabase>
const request = (url: string, init?: RequestInit) =>
  new Request(url, {
    ...init,
    headers: { Authorization: 'Bearer test-fixture-not-a-real-key', 'Idempotency-Key': 'b1aaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
  })

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(validateApiKey).mockResolvedValue({
    userId: 'user-1', companyId: COMPANY, apiKeyId: 'ak_1', apiKeyName: 'CI key', scopes: ['suppliers:read', 'suppliers:write'], mode: 'live',
  } as never)
  db = createTableMockSupabase({
    company_members: { data: { company_id: COMPANY, role: 'owner' } },
    company_settings: { data: { accounting_method: 'accrual', vat_registered: true, bookkeeping_locked_through: null } },
    // A Dutch supplier: without the registration this would be Swedish reverse charge.
    suppliers: { data: { id: SUPPLIER, name: 'Bakkerij BV', supplier_type: 'eu_business', country: 'NL', archived_at: null } },
    fiscal_periods: OPEN_PERIOD,
    chart_of_accounts: { data: ['4010', '2440', '2681', '2682'].map(account) },
    idempotency_keys: { data: null },
    vat_registrations: {
      data: [{
        id: NL, country: 'NL', vat_number: 'NL123456789B01', currency: null, rates: [21, 9], valid_from: null, valid_to: null, archived_at: null,
        accounts: planRegistrationAccounts('NL', registrationSlots('NL', [21, 9]), () => false),
      }],
    },
  })
  vi.mocked(createServiceClientNoCookies).mockReturnValue(db.supabase as never)
})

const post = async (overrides: Record<string, unknown> = {}) => {
  const response = await create(
    request(`${BASE}?dry_run=true`, {
      method: 'POST',
      body: JSON.stringify({
        supplier_id: SUPPLIER, supplier_invoice_number: 'NL-1', invoice_date: '2026-03-02', due_date: '2026-04-01',
        currency: 'EUR', exchange_rate: 11.4523, vat_registration_id: NL,
        items: [{ description: 'Pallets', amount: 1000, account_number: '4010' }],
        ...overrides,
      }),
    }),
    { params: Promise.resolve({ companyId: COMPANY }) },
  )
  return { status: response.status, body: await response.json() }
}

describe('POST /supplier-invoices with vat_registration_id', () => {
  it('previews the Dutch VAT on the registration account, not on 2641 or as Swedish reverse charge', async () => {
    const { status, body } = await post()
    expect(status).toBe(200)
    expect(body.data.preview).toMatchObject({
      vat_treatment: 'foreign_registration', reverse_charge: false, vat_registration_id: NL, registration_purchase: 'local_vat',
      subtotal: 1000, vat_amount: 210, total: 1210, total_sek: 13857.28,
    })
    expect(body.data.preview.verifikat.lines).toEqual([
      { account_number: '4010', debit_amount: 11452.3, credit_amount: 0 },
      { account_number: '2682', debit_amount: 2404.98, credit_amount: 0 },
      { account_number: '2440', debit_amount: 0, credit_amount: 13857.28 },
    ])
  })

  it('previews an acquisition with the VAT owed and deducted, and the net payable', async () => {
    const { status, body } = await post({ registration_purchase: 'eu_acquisition' })
    expect(status).toBe(200)
    expect(body.data.preview).toMatchObject({ registration_purchase: 'eu_acquisition', vat_amount: 0, total: 1000, total_sek: 11452.3 })
    expect(body.data.preview.verifikat).toMatchObject({ total_debit: 13857.28, total_credit: 13857.28 })
    const lines = body.data.preview.verifikat.lines as Array<{ account_number: string }>
    expect(lines).toHaveLength(4)
    expect(lines).toEqual(expect.arrayContaining([
      { account_number: '4010', debit_amount: 11452.3, credit_amount: 0 },
      { account_number: '2682', debit_amount: 2404.98, credit_amount: 0 },
      { account_number: '2681', debit_amount: 0, credit_amount: 2404.98 },
      { account_number: '2440', debit_amount: 0, credit_amount: 11452.3 },
    ]))
  })

  it.each([
    ['a Swedish treatment beside the registration', { vat_treatment: 'standard_25' }, 400, 'SI_VAT_REGISTRATION_TREATMENT'],
    ['a rate the registration does not have', { items: [{ description: 'Pallets', amount: 1000, account_number: '4010', vat_rate: 0.25 }] }, 400, 'SI_VAT_REGISTRATION_RATE'],
    ['a registration the company does not have', { vat_registration_id: '7a0c9a52-0b0f-4b0e-8a3b-1d1a5a7d9f99' }, 404, 'VAT_REGISTRATION_NOT_FOUND'],
    ['a kind of purchase without a registration', { vat_registration_id: undefined, registration_purchase: 'local_vat' }, 400, 'SI_VAT_REGISTRATION_PURCHASE'],
  ])('refuses %s', async (_label, overrides, status, code) => {
    const refused = await post(overrides)
    expect(refused).toMatchObject({ status, body: { error: { code } } })
    expect(db.findCall('supplier_invoices', 'insert')).toBeUndefined()
  })
})

const ROW = {
  id: INVOICE, supplier_id: SUPPLIER, arrival_number: 42, supplier_invoice_number: 'NL-1', invoice_date: '2026-03-02', due_date: '2026-04-01',
  status: 'approved', currency: 'EUR', exchange_rate: 11.4523, subtotal: 1000, vat_amount: 210, total: 1210, paid_amount: 0, remaining_amount: 1210,
  vat_treatment: 'foreign_registration', reverse_charge: false, vat_registration_id: NL, registration_purchase: 'local_vat',
  is_credit_note: false, created_at: '2026-03-02T10:00:00Z', updated_at: '2026-03-02T10:00:00Z', supplier: { id: SUPPLIER, name: 'Bakkerij BV' },
}

describe('reading an invoice under a VAT registration', () => {
  it('the list and the single invoice say the registration and the kind, and null for a Swedish one', async () => {
    db.setTable('supplier_invoices', { data: [ROW, { ...ROW, id: SUPPLIER, vat_registration_id: null, registration_purchase: null }] })
    const listed = await (await list(request(BASE), { params: Promise.resolve({ companyId: COMPANY }) })).json()
    expect(listed.data).toMatchObject([
      { vat_registration_id: NL, registration_purchase: 'local_vat' },
      { vat_registration_id: null, registration_purchase: null },
    ])

    db.setTable('supplier_invoices', { data: ROW })
    const single = await (await detail(request(`${BASE}/${INVOICE}?expand=items`), { params: Promise.resolve({ companyId: COMPANY, id: INVOICE }) })).json()
    expect(single.data).toMatchObject({ vat_registration_id: NL, registration_purchase: 'local_vat', vat_treatment: 'foreign_registration' })
    const projections = db.payloads('supplier_invoices', 'select') as string[]
    expect(projections).toHaveLength(2)
    for (const columns of projections) expect(columns).toContain('vat_registration_id, registration_purchase')
    expect((db.payloads('supplier_invoice_items', 'select') as string[]).join() + projections[1]).toContain('vat_account, self_assessed_vat_account')
  })

  it('mark-paid reads the kind and the accounts the cash entry books on', async () => {
    db.setTable('supplier_invoices', { data: null })
    await markPaid(request(`${BASE}/${INVOICE}/mark-paid`, { method: 'POST', body: JSON.stringify({ payment_date: '2026-04-01' }) }), {
      params: Promise.resolve({ companyId: COMPANY, id: INVOICE }),
    })
    const [columns] = db.payloads('supplier_invoices', 'select') as string[]
    expect(columns).toContain('registration_purchase')
    expect(columns).toContain('vat_account, self_assessed_vat_account')
  })
})
