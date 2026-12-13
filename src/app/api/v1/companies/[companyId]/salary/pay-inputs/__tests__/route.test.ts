/**
 * The v1 doors of the pay-input register: GET, PUT and DELETE
 * /salary/pay-inputs. The rules (resolution, pricing, locks, replace) are
 * tested on lib/salary/pay-inputs.ts against the payroll fake database; here
 * the service is mocked and the doors are checked: auth and scopes, request
 * validation, the dry run, and that a refusal keeps its code and details.
 */

import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

beforeAll(() => {
  if (process.env.NODE_ENV !== 'test') {
    throw new Error(`pay-inputs route tests require NODE_ENV=test (got ${process.env.NODE_ENV ?? 'undefined'})`)
  }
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

vi.mock('@/lib/salary/pay-inputs', async () => {
  const actual = await vi.importActual<typeof import('@/lib/salary/pay-inputs')>('@/lib/salary/pay-inputs')
  return { ...actual, upsertPayInputs: vi.fn(), deletePayInputs: vi.fn(), listCompanyPayInputs: vi.fn() }
})

import { validateApiKey, createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { deletePayInputs, listCompanyPayInputs, upsertPayInputs } from '@/lib/salary/pay-inputs'
import { createTableMockSupabase } from '@/tests/helpers'
import { DELETE, GET, PUT } from '../route'

const mockValidate = validateApiKey as ReturnType<typeof vi.fn>
const mockServiceClient = createServiceClientNoCookies as ReturnType<typeof vi.fn>
const mockUpsert = upsertPayInputs as ReturnType<typeof vi.fn>
const mockDelete = deletePayInputs as ReturnType<typeof vi.fn>
const mockList = listCompanyPayInputs as ReturnType<typeof vi.fn>

const COMPANY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const EMPLOYEE_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const PAY_TYPE_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const INPUT_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const BASE = `https://x.test/api/v1/companies/${COMPANY_ID}/salary/pay-inputs`

const STORED_ROW = {
  id: INPUT_ID,
  employee_id: EMPLOYEE_ID,
  pay_type_id: PAY_TYPE_ID,
  input_date: '2026-11-14',
  quantity: '6.50',
  unit_price: null,
  amount: null,
  description: null,
  dimensions: { '1': '100' },
  source: 'planday',
  external_ref: '',
  carried_to_run_id: null,
  created_at: '2026-11-30T16:02:00Z',
  updated_at: '2026-11-30T16:02:00Z',
}

const VALID_BODY = {
  source: 'planday',
  rows: [{ employee_number: '117', pay_type_code: 'OB1', date: '2026-11-14', quantity: 6.5 }],
}

function makeRequest(url: string, init?: RequestInit): Request {
  return new Request(url, {
    ...init,
    headers: { Authorization: 'Bearer test-fixture-not-a-real-key', ...(init?.headers ?? {}) },
  })
}

const params = { params: Promise.resolve({ companyId: COMPANY_ID }) }

function grantScopes(scopes: string[], mode: 'live' | 'test' = 'live') {
  mockValidate.mockResolvedValue({ userId: 'user-1', companyId: COMPANY_ID, apiKeyId: 'ak_1', apiKeyName: 'CI key', scopes, mode })
}

beforeEach(() => {
  vi.clearAllMocks()
  grantScopes(['payroll:read', 'payroll:write'])
  mockServiceClient.mockReturnValue(
    createTableMockSupabase({ company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null } }).supabase,
  )
})

describe('GET /salary/pay-inputs', () => {
  it('lists the rows with their pay type code, numbers as numbers and no empty external_ref', async () => {
    mockList.mockResolvedValue({ ok: true, data: [STORED_ROW], payTypeCodes: new Map([[PAY_TYPE_ID, 'OB1']]) })

    const res = await GET(makeRequest(`${BASE}?source=planday&from=2026-11-01&to=2026-11-30`), params)

    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data).toEqual([
      expect.objectContaining({
        salary_pay_input_id: INPUT_ID,
        pay_type_code: 'OB1',
        date: '2026-11-14',
        quantity: 6.5,
        external_ref: null,
        dimensions: { '1': '100' },
      }),
    ])
    expect(mockList).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ companyId: COMPANY_ID, source: 'planday', from: '2026-11-01', to: '2026-11-30' }),
    )
  })

  it('rejects a backwards period and a malformed source with 400', async () => {
    expect((await GET(makeRequest(`${BASE}?from=2026-11-30&to=2026-11-01`), params)).status).toBe(400)
    expect((await GET(makeRequest(`${BASE}?source=Planday`), params)).status).toBe(400)
    expect(mockList).not.toHaveBeenCalled()
  })

  it('rejects a key without payroll:read', async () => {
    grantScopes(['invoices:read'])
    expect((await GET(makeRequest(BASE), params)).status).toBe(403)
  })
})

describe('PUT /salary/pay-inputs', () => {
  it('stores the rows and answers what was stored', async () => {
    mockUpsert.mockResolvedValue({ ok: true, data: { count: 1, deleted_count: 0, rows: [{ salary_pay_input_id: INPUT_ID }] } })

    const res = await PUT(makeRequest(BASE, { method: 'PUT', body: JSON.stringify(VALID_BODY) }), params)

    expect(res.status).toBe(200)
    expect((await res.json()).data).toMatchObject({ count: 1, deleted_count: 0 })
    expect(mockUpsert).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ companyId: COMPANY_ID, request: expect.objectContaining({ source: 'planday' }), dryRun: false }),
    )
  })

  it('answers a dry run as a preview, and forces a test key into one', async () => {
    mockUpsert.mockResolvedValue({ ok: true, data: { count: 1, deleted_count: 0, rows: [] } })
    const dry = await PUT(makeRequest(`${BASE}?dry_run=true`, { method: 'PUT', body: JSON.stringify(VALID_BODY) }), params)
    expect(dry.headers.get('X-Dry-Run')).toBe('true')
    expect(mockUpsert).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ dryRun: true }))

    grantScopes(['payroll:write'], 'test')
    const test = await PUT(makeRequest(BASE, { method: 'PUT', body: JSON.stringify(VALID_BODY) }), params)
    expect(test.headers.get('X-Dry-Run')).toBe('true')
  })

  it('rejects a row naming both an employee id and a number, and an empty request, before the service', async () => {
    const both = {
      rows: [{ employee_id: EMPLOYEE_ID, employee_number: '117', pay_type_code: 'OB1', date: '2026-11-14', quantity: 1 }],
    }
    expect((await PUT(makeRequest(BASE, { method: 'PUT', body: JSON.stringify(both) }), params)).status).toBe(400)
    expect((await PUT(makeRequest(BASE, { method: 'PUT', body: JSON.stringify({ rows: [] }) }), params)).status).toBe(400)
    expect(mockUpsert).not.toHaveBeenCalled()
  })

  it('keeps the refused rows in the answer: 400 PAY_INPUT_ROWS_REFUSED with details.rows', async () => {
    mockUpsert.mockResolvedValue({
      ok: false,
      code: 'PAY_INPUT_ROWS_REFUSED',
      details: { rows: [{ index: 0, field: 'employee_number', reason: 'employee_not_found', message: 'Ingen anställd …' }] },
    })

    const res = await PUT(makeRequest(BASE, { method: 'PUT', body: JSON.stringify(VALID_BODY) }), params)

    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('PAY_INPUT_ROWS_REFUSED')
    expect(body.error.details.rows[0]).toMatchObject({ index: 0, reason: 'employee_not_found' })
  })

  it('answers a locked date as 409 SALARY_REGISTER_DATES_LOCKED_BY_RUN', async () => {
    mockUpsert.mockResolvedValue({
      ok: false,
      code: 'SALARY_REGISTER_DATES_LOCKED_BY_RUN',
      details: { reason: 'late_day_needs_later_run', employee_id: EMPLOYEE_ID },
    })
    const res = await PUT(makeRequest(BASE, { method: 'PUT', body: JSON.stringify(VALID_BODY) }), params)
    expect(res.status).toBe(409)
  })

  it('rejects a key without payroll:write, and a request without a key', async () => {
    grantScopes(['payroll:read'])
    expect((await PUT(makeRequest(BASE, { method: 'PUT', body: JSON.stringify(VALID_BODY) }), params)).status).toBe(403)
    mockValidate.mockResolvedValue(null)
    mockServiceClient.mockReturnValue(createTableMockSupabase({}).supabase)
    expect((await PUT(new Request(BASE, { method: 'PUT', body: JSON.stringify(VALID_BODY) }), params)).status).toBe(401)
    expect(mockUpsert).not.toHaveBeenCalled()
  })
})

describe('DELETE /salary/pay-inputs', () => {
  it("deletes one source's rows in the window", async () => {
    mockDelete.mockResolvedValue({ ok: true, data: { deleted_count: 14 } })

    const res = await DELETE(makeRequest(`${BASE}?source=planday&from=2026-11-01&to=2026-11-30`, { method: 'DELETE' }), params)

    expect(res.status).toBe(200)
    expect((await res.json()).data).toEqual({ deleted_count: 14 })
    expect(mockDelete).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ companyId: COMPANY_ID, source: 'planday', from: '2026-11-01', to: '2026-11-30', dryRun: false }),
    )
  })

  it('requires the source and the window', async () => {
    expect((await DELETE(makeRequest(`${BASE}?from=2026-11-01&to=2026-11-30`, { method: 'DELETE' }), params)).status).toBe(400)
    expect((await DELETE(makeRequest(`${BASE}?source=planday`, { method: 'DELETE' }), params)).status).toBe(400)
    expect(mockDelete).not.toHaveBeenCalled()
  })
})
