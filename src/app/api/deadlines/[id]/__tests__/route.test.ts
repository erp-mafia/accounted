/**
 * Tests for /api/deadlines/[id] - validated PUT and count-checked DELETE.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextResponse } from 'next/server'
import { createMockRequest, createQueuedMockSupabase, parseJsonResponse } from '@/tests/helpers'

// Route path ids are uuids: the route answers its 404 to anything else before it reads.
const DEADLINE_1 = 'f88a772a-6f47-51b7-a1fc-772f4c4d1096'
const CUSTOMER_1 = '3c1d9a52-0f4e-4b8a-9d77-5e2a6b1c8f04'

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

import { PUT, DELETE } from '../route'

const idParams = { params: Promise.resolve({ id: DEADLINE_1 }) }

function createCapturingSupabase(
  results: { data?: unknown; error?: unknown; count?: number | null }[]
) {
  let idx = 0
  const makeBuilder = () => {
    const result = results[idx++] ?? { data: null, error: null, count: null }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const b: any = {}
    for (const m of ['select', 'eq', 'neq', 'is', 'update', 'delete', 'single', 'maybeSingle']) {
      b[m] = () => b
    }
    b.then = (resolve: (v: unknown) => void) =>
      resolve({ data: result.data ?? null, error: result.error ?? null, count: result.count ?? null })
    return b
  }
  return { from: () => makeBuilder() }
}

beforeEach(() => {
  vi.clearAllMocks()
  requireWriteMock.mockResolvedValue({ ok: true })
})

function auth(supabase: unknown) {
  requireAuthMock.mockResolvedValue({ user: { id: 'user-1' }, supabase, error: null })
}

describe('PUT /api/deadlines/[id]', () => {
  it('rejects a malformed body (bad due_date) with 400', async () => {
    auth(createCapturingSupabase([]))
    const req = createMockRequest(`/api/deadlines/${DEADLINE_1}`, {
      method: 'PUT',
      body: { due_date: 'banana' },
    })
    const { status } = await parseJsonResponse(await PUT(req, idParams))
    expect(status).toBe(400)
  })

  it('rejects an empty body with 400', async () => {
    auth(createCapturingSupabase([]))
    const req = createMockRequest(`/api/deadlines/${DEADLINE_1}`, { method: 'PUT', body: {} })
    const { status } = await parseJsonResponse(await PUT(req, idParams))
    expect(status).toBe(400)
  })

  it('maps zero-rows to 404', async () => {
    auth(createCapturingSupabase([{ error: { code: 'PGRST116', message: 'no rows' } }]))
    const req = createMockRequest(`/api/deadlines/${DEADLINE_1}`, {
      method: 'PUT',
      body: { title: 'Momsdeklaration Q3' },
    })
    const { status } = await parseJsonResponse(await PUT(req, idParams))
    expect(status).toBe(404)
  })

  it("answers 404 for a customer that is not one of the company's, and changes nothing", async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    auth(supabase)
    enqueue({ data: null }) // no such customer in the company
    const req = createMockRequest(`/api/deadlines/${DEADLINE_1}`, {
      method: 'PUT',
      body: { title: 'Ring kunden', customer_id: CUSTOMER_1 },
    })
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(await PUT(req, idParams))
    expect(status).toBe(404)
    expect(body.error.code).toBe('CUSTOMER_NOT_FOUND')
    expect(findCalls('customers', 'eq')).toEqual([
      ['id', CUSTOMER_1],
      ['company_id', 'company-1'],
    ])
    expect(findCalls('deadlines', 'update')).toEqual([])
  })

  it('changes nothing when the customer cannot be read', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    auth(supabase)
    enqueue({ data: null, error: { message: 'connection reset' } })
    const req = createMockRequest(`/api/deadlines/${DEADLINE_1}`, {
      method: 'PUT',
      body: { customer_id: CUSTOMER_1 },
    })
    const { status } = await parseJsonResponse(await PUT(req, idParams))
    expect(status).toBe(500)
    expect(findCalls('deadlines', 'update')).toEqual([])
  })

  it.each([
    ['the company\'s own customer', CUSTOMER_1, [{ data: { id: CUSTOMER_1 } }]],
    ['no customer', null, []],
  ])('saves %s', async (_label, customerId, lookups) => {
    auth(createCapturingSupabase([...lookups, { data: { id: DEADLINE_1, customer_id: customerId } }]))
    const req = createMockRequest(`/api/deadlines/${DEADLINE_1}`, {
      method: 'PUT',
      body: { customer_id: customerId },
    })
    const { status, body } = await parseJsonResponse<{ data: { customer_id: string | null } }>(await PUT(req, idParams))
    expect(status).toBe(200)
    expect(body.data.customer_id).toBe(customerId)
  })

  it('updates the deadline', async () => {
    auth(createCapturingSupabase([{ data: { id: DEADLINE_1, title: 'Momsdeklaration Q3' } }]))
    const req = createMockRequest(`/api/deadlines/${DEADLINE_1}`, {
      method: 'PUT',
      body: { title: 'Momsdeklaration Q3' },
    })
    const { status, body } = await parseJsonResponse<{ data: { title: string } }>(
      await PUT(req, idParams)
    )
    expect(status).toBe(200)
    expect(body.data.title).toBe('Momsdeklaration Q3')
  })
})

describe('DELETE /api/deadlines/[id]', () => {
  it('returns 401 when not authenticated', async () => {
    requireAuthMock.mockResolvedValue({
      user: null,
      supabase: {},
      error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    })
    const res = await DELETE(createMockRequest('/x', { method: 'DELETE' }), idParams)
    expect(res.status).toBe(401)
  })

  it('returns 404 instead of phantom success when no row matches', async () => {
    // First result: the source lookup finds nothing.
    auth(createCapturingSupabase([{ data: null }]))
    const { status } = await parseJsonResponse(
      await DELETE(createMockRequest('/x', { method: 'DELETE' }), idParams)
    )
    expect(status).toBe(404)
  })

  it('answers the 404 in the canonical envelope (the rule is shared with gnubok_delete_deadline)', async () => {
    auth(createCapturingSupabase([{ data: null }]))
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(
      await DELETE(createMockRequest('/x', { method: 'DELETE' }), idParams)
    )
    expect(status).toBe(404)
    expect(body.error.code).toBe('DEADLINE_NOT_FOUND')
  })

  it('hard-deletes a user-created deadline', async () => {
    auth(createCapturingSupabase([
      { data: { id: DEADLINE_1, source: 'user' } },
      { count: 1 },
    ]))
    const { status, body } = await parseJsonResponse<{ success: boolean; dismissed?: boolean }>(
      await DELETE(createMockRequest('/x', { method: 'DELETE' }), idParams)
    )
    expect(status).toBe(200)
    expect(body.success).toBe(true)
    expect(body.dismissed).toBeUndefined()
  })

  it('dismisses a system deadline instead of deleting it', async () => {
    // A hard-deleted system row is recreated by the nightly backfill cron;
    // the route must soft-dismiss so the opt-out is durable.
    auth(createCapturingSupabase([
      { data: { id: DEADLINE_1, source: 'system' } },
      { data: [{ id: DEADLINE_1 }] },
    ]))
    const { status, body } = await parseJsonResponse<{ success: boolean; dismissed?: boolean }>(
      await DELETE(createMockRequest('/x', { method: 'DELETE' }), idParams)
    )
    expect(status).toBe(200)
    expect(body.success).toBe(true)
    expect(body.dismissed).toBe(true)
  })

  it('returns 404 when the system row vanished before the dismissal landed', async () => {
    // Concurrent regeneration can delete the row between lookup and update;
    // a phantom "dismissed" success would persist nothing.
    auth(createCapturingSupabase([
      { data: { id: DEADLINE_1, source: 'system' } },
      { data: [] },
    ]))
    const { status } = await parseJsonResponse(
      await DELETE(createMockRequest('/x', { method: 'DELETE' }), idParams)
    )
    expect(status).toBe(404)
  })
})
