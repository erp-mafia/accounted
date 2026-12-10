/**
 * /api/salary/pay-types (GET, POST) and /api/salary/pay-types/[id] (PATCH):
 * the company's own pay types (löneartsregister, lib/salary/pay-types.ts).
 *
 * Runs through the real withRouteContext wrapper; mocks auth, the active
 * company and the write gate, and injects a queued Supabase mock.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextResponse } from 'next/server'
import { createQueuedMockSupabase, createMockRequest, parseJsonResponse } from '@/tests/helpers'

const { supabase, enqueue, reset, findCall } = createQueuedMockSupabase()

const requireAuthMock = vi.fn()
vi.mock('@/lib/auth/require-auth', () => ({
  requireAuth: (...args: unknown[]) => requireAuthMock(...args),
}))

vi.mock('@/lib/company/context', () => ({
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
  requireCompanyId: vi.fn().mockResolvedValue('company-1'),
}))

const requireWriteMock = vi.fn()
vi.mock('@/lib/auth/require-write', () => ({
  requireWritePermission: (...args: unknown[]) => requireWriteMock(...args),
}))

import { GET, POST } from '../route'
import { PATCH } from '../[id]/route'

const PAY_TYPE_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

const stored = {
  id: PAY_TYPE_ID,
  company_id: 'company-1',
  code: 'OB1',
  name: 'OB kväll',
  item_type: 'other',
  account_number: null,
  default_unit_price: '38.50',
  is_active: true,
  created_at: '2026-12-09T08:00:00Z',
  updated_at: '2026-12-09T08:00:00Z',
}

const validBody = { code: 'OB1', name: 'OB kväll', item_type: 'other', default_unit_price: 38.5 }

function get(query = '') {
  return createMockRequest(`/api/salary/pay-types${query}`, { method: 'GET' })
}
function post(body: unknown) {
  return createMockRequest('/api/salary/pay-types', { method: 'POST', body })
}
function patch(id: string, body: unknown) {
  return createMockRequest(`/api/salary/pay-types/${id}`, { method: 'PATCH', body })
}
function params(id: string) {
  return { params: Promise.resolve({ id }) }
}

const unauthenticated = {
  user: null,
  supabase,
  error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
}

beforeEach(() => {
  vi.clearAllMocks()
  reset()
  requireAuthMock.mockResolvedValue({ user: { id: 'user-1' }, supabase })
  requireWriteMock.mockResolvedValue({ ok: true })
})

describe('GET /api/salary/pay-types', () => {
  it('returns 401 when unauthenticated', async () => {
    requireAuthMock.mockResolvedValue(unauthenticated)
    const response = await GET(get(), {} as never)
    expect(response.status).toBe(401)
  })

  it('lists the active pay types with numeric prices', async () => {
    enqueue({ data: [stored] })
    const response = await GET(get(), {} as never)
    const { status, body } = await parseJsonResponse<{ data: Array<Record<string, unknown>> }>(response)
    expect(status).toBe(200)
    expect(body.data).toEqual([{ ...stored, default_unit_price: 38.5 }])
  })
})

describe('POST /api/salary/pay-types', () => {
  it('returns 401 when unauthenticated', async () => {
    requireAuthMock.mockResolvedValue(unauthenticated)
    const response = await POST(post(validBody), {} as never)
    expect(response.status).toBe(401)
  })

  it('returns 403 for a viewer', async () => {
    requireWriteMock.mockResolvedValue({
      ok: false,
      response: NextResponse.json({ error: 'Forbidden' }, { status: 403 }),
    })
    const response = await POST(post(validBody), {} as never)
    expect(response.status).toBe(403)
  })

  it('returns 400 on a code with a space', async () => {
    const response = await POST(post({ ...validBody, code: 'OB 1' }), {} as never)
    expect(response.status).toBe(400)
  })

  it('returns 400 on a text row or öresavrundning as the line type', async () => {
    for (const item_type of ['text', 'oresavrundning']) {
      const response = await POST(post({ ...validBody, item_type }), {} as never)
      expect(response.status).toBe(400)
    }
  })

  it('returns 409 for a code the company has', async () => {
    enqueue({ data: stored })
    const response = await POST(post({ ...validBody, code: 'ob1' }), {} as never)
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(response)
    expect(status).toBe(409)
    expect(body.error.code).toBe('PAY_TYPE_CODE_TAKEN')
  })

  it('creates a pay type (201)', async () => {
    enqueue({ data: null })
    enqueue({ data: stored })
    const response = await POST(post(validBody), {} as never)
    const { status, body } = await parseJsonResponse<{ data: Record<string, unknown> }>(response)
    expect(status).toBe(201)
    expect(body.data).toMatchObject({ id: PAY_TYPE_ID, code: 'OB1', default_unit_price: 38.5 })
    expect(findCall('salary_pay_types', 'insert')?.[0]).toMatchObject({ company_id: 'company-1', code: 'OB1' })
  })
})

describe('PATCH /api/salary/pay-types/[id]', () => {
  it('returns 401 when unauthenticated', async () => {
    requireAuthMock.mockResolvedValue(unauthenticated)
    const response = await PATCH(patch(PAY_TYPE_ID, { name: 'Ny' }), params(PAY_TYPE_ID))
    expect(response.status).toBe(401)
  })

  it('returns 404 for a path id that is not a uuid', async () => {
    const response = await PATCH(patch('not-a-uuid', { name: 'Ny' }), params('not-a-uuid'))
    expect(response.status).toBe(404)
  })

  it('returns 400 on an empty name', async () => {
    const response = await PATCH(patch(PAY_TYPE_ID, { name: '' }), params(PAY_TYPE_ID))
    expect(response.status).toBe(400)
  })

  it('returns 404 for a pay type the company does not have', async () => {
    enqueue({ data: null })
    const response = await PATCH(patch(PAY_TYPE_ID, { name: 'Ny' }), params(PAY_TYPE_ID))
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(response)
    expect(status).toBe(404)
    expect(body.error.code).toBe('PAY_TYPE_NOT_FOUND')
  })

  it('switches a pay type off (200)', async () => {
    enqueue({ data: stored })
    enqueue({ data: { ...stored, is_active: false } })
    const response = await PATCH(patch(PAY_TYPE_ID, { is_active: false }), params(PAY_TYPE_ID))
    const { status, body } = await parseJsonResponse<{ data: Record<string, unknown> }>(response)
    expect(status).toBe(200)
    expect(body.data.is_active).toBe(false)
    expect(findCall('salary_pay_types', 'update')?.[0]).toEqual({ is_active: false })
  })
})
