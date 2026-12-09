import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextResponse } from 'next/server'
import { createMockRequest, createQueuedMockSupabase, parseJsonResponse } from '@/tests/helpers'

// Route path ids are uuids: the route answers its 404 to anything else before it reads.
const PERIOD_1 = '967b285e-2dcb-5661-91f6-68a799845858'

const requireAuthMock = vi.fn()
const requireWriteMock = vi.fn()
vi.mock('@/lib/auth/require-auth', () => ({
  requireAuth: (...args: unknown[]) => requireAuthMock(...args),
}))
vi.mock('@/lib/company/context', () => ({
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
  requireCompanyId: vi.fn().mockResolvedValue('company-1'),
}))
vi.mock('@/lib/auth/require-write', () => ({
  requireWritePermission: (...args: unknown[]) => requireWriteMock(...args),
}))

import { GET, POST } from '../route'

const params = { params: Promise.resolve({ id: PERIOD_1 }) }
const validBody = { role: 'Styrelseledamot', signer_name: 'Anna Andersson' }

function setup() {
  const mock = createQueuedMockSupabase()
  requireAuthMock.mockResolvedValue({
    user: { id: 'user-1' },
    supabase: mock.supabase,
    error: null,
  })
  return mock
}

beforeEach(() => {
  vi.clearAllMocks()
  requireWriteMock.mockResolvedValue({ ok: true })
})

describe('annual report signer roster route', () => {
  it('returns 401 without authentication', async () => {
    requireAuthMock.mockResolvedValue({
      user: null,
      supabase: {},
      error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    })
    expect((await GET(createMockRequest('/x'), params)).status).toBe(401)
  })

  it('lists the roster of the period', async () => {
    const { enqueue } = setup()
    enqueue({ data: { id: PERIOD_1 }, error: null })
    enqueue({
      data: [{ id: 'signature-1', role: 'Styrelseledamot', signer_name: 'Anna Andersson', status: 'pending', annual_report_version_id: null, created_at: '2026-03-01T10:00:00Z' }],
      error: null,
    })
    const { status, body } = await parseJsonResponse<{ data: Array<{ id: string }> }>(
      await GET(createMockRequest('/x'), params),
    )
    expect(status).toBe(200)
    expect(body.data.map((row) => row.id)).toEqual(['signature-1'])
  })

  it('answers 404 PERIOD_NOT_FOUND for another company\'s or a missing period, as v1 does', async () => {
    // It answered 200 with an empty roster.
    const { enqueue, calls } = setup()
    enqueue({ data: null, error: null })
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(
      await GET(createMockRequest('/x'), params),
    )
    expect(status).toBe(404)
    expect(body.error.code).toBe('PERIOD_NOT_FOUND')
    expect(calls.some((call) => call.table === 'arsredovisning_signature_requests')).toBe(false)
  })

  it('answers 404 for an id that is not a uuid, before it reads', async () => {
    const { calls } = setup()
    const response = await GET(createMockRequest('/x'), { params: Promise.resolve({ id: 'new' }) })
    expect(response.status).toBe(404)
    expect(calls.some((call) => call.table === 'fiscal_periods')).toBe(false)
  })

  it('returns 400 with the reason for a name of one word', async () => {
    // "Anna" went into the iXBRL as Anna Anna and never matched a BankID signature.
    const { calls } = setup()
    const { status, body } = await parseJsonResponse<{ error: string }>(
      await POST(createMockRequest('/x', { method: 'POST', body: { role: 'Styrelseledamot', signer_name: 'Anna' } }), params),
    )
    expect(status).toBe(400)
    expect(body.error).toContain('Ange undertecknarens för- och efternamn')
    expect(calls.some((call) => call.table === 'arsredovisning_signature_requests')).toBe(false)
  })

  it('returns 400 for an invalid signer', async () => {
    setup()
    const response = await POST(
      createMockRequest('/x', { method: 'POST', body: { role: 'Administrator' } }),
      params,
    )
    expect(response.status).toBe(400)
  })

  it('returns 404 for another company period', async () => {
    const { enqueue } = setup()
    enqueue({ data: null, error: null })
    const response = await POST(
      createMockRequest('/x', { method: 'POST', body: validBody }),
      params,
    )
    expect(response.status).toBe(404)
  })

  it('returns 409 for a signer already on the unbound roster', async () => {
    const { enqueue, findCall } = setup()
    enqueue({ data: { id: PERIOD_1 }, error: null })
    enqueue({
      data: [{ id: 'signature-existing', role: 'Styrelseledamot', signer_name: 'anna andersson', status: 'pending', annual_report_version_id: null }],
      error: null,
    })
    const response = await POST(
      createMockRequest('/x', { method: 'POST', body: validBody }),
      params,
    )
    expect(response.status).toBe(409)
    expect(findCall('arsredovisning_signature_requests', 'insert')).toBeUndefined()
  })

  it('returns 409 for a signer the last locked version has bound: the roster already holds them', async () => {
    const { enqueue, findCall } = setup()
    enqueue({ data: { id: PERIOD_1 }, error: null })
    enqueue({
      data: [
        {
          id: 'signature-bound',
          role: 'Styrelseledamot',
          signer_name: 'Anna Andersson',
          status: 'pending',
          annual_report_version_id: '123e4567-e89b-12d3-a456-426614174000',
          created_at: '2026-03-01T08:00:00.000Z',
        },
      ],
      error: null,
    })
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(
      await POST(createMockRequest('/x', { method: 'POST', body: validBody }), params),
    )
    expect(status).toBe(409)
    expect(body.error.code).toBe('ARSREDOVISNING_SIGNER_ALREADY_EXISTS')
    expect(findCall('arsredovisning_signature_requests', 'insert')).toBeUndefined()
  })

  it('creates a new unbound signer roster slot', async () => {
    const { enqueue } = setup()
    const slot = {
      id: 'signature-1',
      company_id: 'company-1',
      fiscal_period_id: PERIOD_1,
      role: 'Styrelseledamot',
      signer_name: 'Anna Andersson',
      status: 'pending',
      annual_report_version_id: null,
    }
    enqueue({ data: { id: PERIOD_1 }, error: null })
    // The roster before the add, the inserted slot, and the roster after it.
    enqueue({ data: null, error: null })
    enqueue({ data: slot, error: null })
    enqueue({ data: [slot], error: null })
    const { status, body } = await parseJsonResponse<{
      data: { id: string; annual_report_version_id: null }
    }>(
      await POST(createMockRequest('/x', { method: 'POST', body: validBody }), params),
    )
    expect(status).toBe(200)
    expect(body.data).toMatchObject({ id: 'signature-1', annual_report_version_id: null })
  })
})
