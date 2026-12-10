/**
 * v1 doors of the company pay types (operations salary.pay-types.*,
 * src/lib/operations/salary-pay-types.ts):
 *   GET   /api/v1/companies/:companyId/salary/pay-types
 *   POST  /api/v1/companies/:companyId/salary/pay-types
 *   PATCH /api/v1/companies/:companyId/salary/pay-types/:id
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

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

import { validateApiKey, createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { createTableMockSupabase } from '@/tests/helpers'
import { GET as listPayTypes, POST as createPayType } from '../route'
import { PATCH as updatePayType } from '../[id]/route'

const mockValidate = validateApiKey as ReturnType<typeof vi.fn>
const mockServiceClient = createServiceClientNoCookies as ReturnType<typeof vi.fn>

const COMPANY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const PAY_TYPE_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const MEMBER = { data: { company_id: COMPANY_ID, role: 'owner' }, error: null }
const BASE = `https://x.test/api/v1/companies/${COMPANY_ID}/salary/pay-types`

const STORED = {
  id: PAY_TYPE_ID,
  company_id: COMPANY_ID,
  code: 'OB1',
  name: 'OB kväll',
  item_type: 'other',
  account_number: null,
  default_unit_price: 38.5,
  is_active: true,
  created_at: '2026-12-09T08:00:00Z',
  updated_at: '2026-12-09T08:00:00Z',
}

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
const payTypeParams = { params: Promise.resolve({ companyId: COMPANY_ID, id: PAY_TYPE_ID }) }

function key(scopes: string[]) {
  mockValidate.mockResolvedValue({
    userId: 'user-1',
    companyId: COMPANY_ID,
    apiKeyId: 'ak_1',
    apiKeyName: 'Time system',
    scopes,
    mode: 'live',
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  key(['payroll:read', 'payroll:write'])
})

describe('GET /salary/pay-types', () => {
  it('401 when the API key is rejected', async () => {
    mockValidate.mockResolvedValue({ error: 'Invalid API key', status: 401 })
    mockServiceClient.mockReturnValue(createTableMockSupabase({}).supabase)
    const res = await listPayTypes(request(BASE), companyParams)
    expect(res.status).toBe(401)
  })

  it('403 without payroll:read', async () => {
    key(['invoices:read'])
    mockServiceClient.mockReturnValue(createTableMockSupabase({ company_members: MEMBER }).supabase)
    const res = await listPayTypes(request(BASE), companyParams)
    expect(res.status).toBe(403)
  })

  it('lists the pay types with qualified ids', async () => {
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({ company_members: MEMBER, salary_pay_types: { data: [STORED] } }).supabase,
    )
    const res = await listPayTypes(request(`${BASE}?include_inactive=true`), companyParams)
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.pay_types).toEqual([
      {
        pay_type_id: PAY_TYPE_ID,
        code: 'OB1',
        name: 'OB kväll',
        item_type: 'other',
        account_number: null,
        default_unit_price: 38.5,
        is_active: true,
        created_at: STORED.created_at,
        updated_at: STORED.updated_at,
      },
    ])
  })
})

describe('POST /salary/pay-types', () => {
  it('400 VALIDATION_ERROR on a code with a space', async () => {
    mockServiceClient.mockReturnValue(createTableMockSupabase({ company_members: MEMBER }).supabase)
    const res = await createPayType(
      request(BASE, { method: 'POST', body: JSON.stringify({ code: 'OB 1', name: 'OB', item_type: 'other' }) }),
      companyParams,
    )
    expect(res.status).toBe(400)
    expect((await res.json()).error.code).toBe('VALIDATION_ERROR')
  })

  it('201 with the created pay type', async () => {
    const client = createTableMockSupabase({
      company_members: MEMBER,
      salary_pay_types: [{ data: null }, { data: STORED }],
    })
    mockServiceClient.mockReturnValue(client.supabase)
    const res = await createPayType(
      request(BASE, { method: 'POST', body: JSON.stringify({ code: 'OB1', name: 'OB kväll', item_type: 'other', default_unit_price: 38.5 }) }),
      companyParams,
    )
    expect(res.status).toBe(201)
    expect((await res.json()).data.pay_type).toMatchObject({ pay_type_id: PAY_TYPE_ID, code: 'OB1' })
    expect(client.findCall('salary_pay_types', 'insert')?.[0]).toMatchObject({ company_id: COMPANY_ID, code: 'OB1' })
  })

  it('409 PAY_TYPE_CODE_TAKEN for a code the company has', async () => {
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({ company_members: MEMBER, salary_pay_types: { data: STORED } }).supabase,
    )
    const res = await createPayType(
      request(BASE, { method: 'POST', body: JSON.stringify({ code: 'ob1', name: 'OB', item_type: 'other' }) }),
      companyParams,
    )
    expect(res.status).toBe(409)
    expect((await res.json()).error.code).toBe('PAY_TYPE_CODE_TAKEN')
  })
})

describe('PATCH /salary/pay-types/:id', () => {
  it('404 PAY_TYPE_NOT_FOUND for a pay type of no row in the company', async () => {
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({ company_members: MEMBER, salary_pay_types: { data: null } }).supabase,
    )
    const res = await updatePayType(
      request(`${BASE}/${PAY_TYPE_ID}`, { method: 'PATCH', body: JSON.stringify({ name: 'Ny' }) }),
      payTypeParams,
    )
    expect(res.status).toBe(404)
    expect((await res.json()).error.code).toBe('PAY_TYPE_NOT_FOUND')
  })

  it('400 when nothing updatable is sent', async () => {
    mockServiceClient.mockReturnValue(createTableMockSupabase({ company_members: MEMBER }).supabase)
    const res = await updatePayType(request(`${BASE}/${PAY_TYPE_ID}`, { method: 'PATCH', body: '{}' }), payTypeParams)
    expect(res.status).toBe(400)
  })

  it('200 with the renamed pay type', async () => {
    const client = createTableMockSupabase({
      company_members: MEMBER,
      salary_pay_types: [{ data: STORED }, { data: { ...STORED, name: 'OB kväll Handels' } }],
    })
    mockServiceClient.mockReturnValue(client.supabase)
    const res = await updatePayType(
      request(`${BASE}/${PAY_TYPE_ID}`, { method: 'PATCH', body: JSON.stringify({ name: 'OB kväll Handels' }) }),
      payTypeParams,
    )
    expect(res.status).toBe(200)
    expect((await res.json()).data.pay_type.name).toBe('OB kväll Handels')
    expect(client.findCall('salary_pay_types', 'update')?.[0]).toEqual({ name: 'OB kväll Handels' })
  })
})
