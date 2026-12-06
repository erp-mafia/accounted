/**
 * POST /api/deadlines: Ny deadline. The rule is lib/deadlines/creation.ts,
 * shared with gnubok_create_deadline.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextResponse } from 'next/server'
import { createMockRequest, createQueuedMockSupabase, parseJsonResponse } from '@/tests/helpers'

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

import { POST } from '../route'

const CUSTOMER_ID = 'c0c0c0c0-c0c0-4c0c-8c0c-c0c0c0c0c0c0'
const BODY = { title: 'Leverera rapporten', due_date: '2026-12-18', deadline_type: 'delivery' }

beforeEach(() => {
  vi.clearAllMocks()
  requireWriteMock.mockResolvedValue({ ok: true })
})

function auth(supabase: unknown) {
  requireAuthMock.mockResolvedValue({ user: { id: 'user-1' }, supabase, error: null })
}

const ROUTE_CTX = { params: Promise.resolve({}) }

describe('POST /api/deadlines', () => {
  it('returns 401 when not authenticated', async () => {
    requireAuthMock.mockResolvedValue({
      user: null,
      supabase: {},
      error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    })
    const res = await POST(createMockRequest('/api/deadlines', { method: 'POST', body: BODY }), ROUTE_CTX)
    expect(res.status).toBe(401)
  })

  it('rejects a body without a due date with 400', async () => {
    const { supabase } = createQueuedMockSupabase()
    auth(supabase)
    const { status } = await parseJsonResponse(
      await POST(createMockRequest('/api/deadlines', { method: 'POST', body: { title: 'Leverera rapporten' } }), ROUTE_CTX),
    )
    expect(status).toBe(400)
  })

  it("adds the deadline as the company's own, with the form's priority default", async () => {
    const { supabase, enqueue, findCall } = createQueuedMockSupabase()
    auth(supabase)
    enqueue({ data: { id: 'deadline-1', ...BODY, priority: 'normal', source: 'user', customer: null } })

    const { status, body } = await parseJsonResponse<{ data: { id: string; source: string } }>(
      await POST(createMockRequest('/api/deadlines', { method: 'POST', body: BODY }), ROUTE_CTX),
    )

    expect(status).toBe(200)
    expect(body.data).toMatchObject({ id: 'deadline-1', source: 'user' })
    expect(findCall('deadlines', 'insert')).toEqual([
      expect.objectContaining({
        title: BODY.title,
        due_date: BODY.due_date,
        deadline_type: 'delivery',
        priority: 'normal',
        source: 'user',
        user_id: 'user-1',
        company_id: 'company-1',
      }),
    ])
  })

  it("answers 404 for a customer that is not the company's, and adds nothing", async () => {
    const { supabase, enqueue, findCall } = createQueuedMockSupabase()
    auth(supabase)
    enqueue({ data: null })

    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(
      await POST(createMockRequest('/api/deadlines', { method: 'POST', body: { ...BODY, customer_id: CUSTOMER_ID } }), ROUTE_CTX),
    )

    expect(status).toBe(404)
    expect(body.error.code).toBe('CUSTOMER_NOT_FOUND')
    expect(findCall('customers', 'eq')).toEqual(['id', CUSTOMER_ID])
    expect(findCall('deadlines', 'insert')).toBeUndefined()
  })
})
