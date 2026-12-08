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

import { DELETE, GET, PUT } from '../route'

const params = { params: Promise.resolve({ id: PERIOD_1 }) }
const url = `/api/bookkeeping/fiscal-periods/${PERIOD_1}/arsredovisning/step-approvals`

const approvalRow = {
  step_key: 'income_statement',
  fingerprint: 'v1.0123456789abcdef',
  approved_at: '2026-12-07T20:00:00.000Z',
  approved_by: 'user-1',
}

function signedIn() {
  const mock = createQueuedMockSupabase()
  requireAuthMock.mockResolvedValue({ user: { id: 'user-1' }, supabase: mock.supabase, error: null })
  return mock
}

beforeEach(() => {
  vi.clearAllMocks()
  requireWriteMock.mockResolvedValue({ ok: true })
})

describe('annual report step approvals route', () => {
  it('returns 401 without authentication', async () => {
    requireAuthMock.mockResolvedValue({
      user: null,
      supabase: {},
      error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    })
    expect((await GET(createMockRequest(url), params)).status).toBe(401)
    expect(
      (await PUT(createMockRequest(url, { method: 'PUT', body: { step_key: 'tax', fingerprint: 'v1.x' } }), params))
        .status,
    ).toBe(401)
  })

  it('returns 404 for a period of another company', async () => {
    const { enqueue } = signedIn()
    enqueue({ data: null, error: null })
    expect((await GET(createMockRequest(url), params)).status).toBe(404)
  })

  it('answers 500, not 404, when the period cannot be read', async () => {
    const readFails = { data: null, error: { code: 'XX000', message: 'internal error' } }
    const { enqueue, supabase } = signedIn()
    enqueue(readFails)
    const list = await GET(createMockRequest(url), params)
    expect(list.status).toBe(500)
    const { body } = await parseJsonResponse<{ error: { code: string } }>(list)
    expect(body.error.code).toBe('INTERNAL_ERROR')

    enqueue(readFails)
    const approve = await PUT(
      createMockRequest(url, { method: 'PUT', body: { step_key: 'tax', fingerprint: 'v1.x' } }),
      params,
    )
    expect(approve.status).toBe(500)

    enqueue(readFails)
    const withdraw = await DELETE(createMockRequest(`${url}?step_key=notes`, { method: 'DELETE' }), params)
    expect(withdraw.status).toBe(500)
    // Nothing was approved or withdrawn: the period read is the only query made.
    expect(supabase.from).not.toHaveBeenCalledWith('annual_report_step_approvals')
  })

  it('lists the approved steps', async () => {
    const { enqueue } = signedIn()
    enqueue({ data: { id: PERIOD_1 }, error: null })
    enqueue({ data: [approvalRow, { ...approvalRow, step_key: 'signatures' }], error: null })
    const response = await GET(createMockRequest(url), params)
    expect(response.status).toBe(200)
    const { body } = await parseJsonResponse<{ data: unknown[] }>(response)
    // A row whose step is not one a person approves is not listed.
    expect(body.data).toEqual([approvalRow])
  })

  it('lists nothing while the table is not migrated yet', async () => {
    const { enqueue } = signedIn()
    enqueue({ data: { id: PERIOD_1 }, error: null })
    enqueue({ data: null, error: { code: 'PGRST205', message: 'not in schema cache' } })
    const response = await GET(createMockRequest(url), params)
    expect(response.status).toBe(200)
    const { body } = await parseJsonResponse<{ data: unknown[] }>(response)
    expect(body.data).toEqual([])
  })

  it('returns 400 for a step a person does not approve or a missing fingerprint', async () => {
    signedIn()
    const signatures = await PUT(
      createMockRequest(url, { method: 'PUT', body: { step_key: 'signatures', fingerprint: 'v1.x' } }),
      params,
    )
    expect(signatures.status).toBe(400)
    const blank = await PUT(createMockRequest(url, { method: 'PUT', body: { step_key: 'tax', fingerprint: '  ' } }), params)
    expect(blank.status).toBe(400)
  })

  it('approves a step in the approver\'s own name', async () => {
    const { enqueue, supabase } = signedIn()
    enqueue({ data: { id: PERIOD_1 }, error: null })
    enqueue({ data: approvalRow, error: null })
    const response = await PUT(
      createMockRequest(url, { method: 'PUT', body: { step_key: 'income_statement', fingerprint: approvalRow.fingerprint } }),
      params,
    )
    expect(response.status).toBe(200)
    const { body } = await parseJsonResponse<{ data: unknown }>(response)
    expect(body.data).toEqual(approvalRow)
    expect(supabase.from).toHaveBeenCalledWith('annual_report_step_approvals')
  })

  it('answers 503 when the table is not migrated yet', async () => {
    const { enqueue } = signedIn()
    enqueue({ data: { id: PERIOD_1 }, error: null })
    enqueue({ data: null, error: { code: '42P01', message: 'relation does not exist' } })
    const response = await PUT(
      createMockRequest(url, { method: 'PUT', body: { step_key: 'tax', fingerprint: 'v1.x' } }),
      params,
    )
    expect(response.status).toBe(503)
  })

  it('refuses a viewer', async () => {
    signedIn()
    requireWriteMock.mockResolvedValue({
      ok: false,
      response: NextResponse.json({ error: 'Forbidden' }, { status: 403 }),
    })
    const response = await PUT(
      createMockRequest(url, { method: 'PUT', body: { step_key: 'tax', fingerprint: 'v1.x' } }),
      params,
    )
    expect(response.status).toBe(403)
  })

  it('withdraws an approval', async () => {
    const { enqueue } = signedIn()
    enqueue({ data: { id: PERIOD_1 }, error: null })
    enqueue({ data: null, error: null })
    const response = await DELETE(createMockRequest(`${url}?step_key=notes`, { method: 'DELETE' }), params)
    expect(response.status).toBe(204)
  })

  it('returns 400 for a withdrawal without a step', async () => {
    signedIn()
    const response = await DELETE(createMockRequest(url, { method: 'DELETE' }), params)
    expect(response.status).toBe(400)
  })
})
