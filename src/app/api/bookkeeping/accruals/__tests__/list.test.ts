/**
 * Tests for GET /api/bookkeeping/accruals - status filter validation and the
 * due_count derivation.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createQueuedMockSupabase, createMockRequest, parseJsonResponse } from '@/tests/helpers'

const { supabase, enqueue, reset } = createQueuedMockSupabase()

const requireAuthMock = vi.fn()
vi.mock('@/lib/auth/require-auth', () => ({
  requireAuth: (...args: unknown[]) => requireAuthMock(...args),
}))

vi.mock('@/lib/company/context', () => ({
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
  requireCompanyId: vi.fn().mockResolvedValue('company-1'),
}))

vi.mock('@/lib/init', () => ({ ensureInitialized: vi.fn() }))

import { GET } from '../route'

const routeParams = { params: Promise.resolve({}) }

beforeEach(() => {
  vi.clearAllMocks()
  reset()
  requireAuthMock.mockResolvedValue({ user: { id: 'user-1' }, supabase, error: null })
})

describe('GET /api/bookkeeping/accruals', () => {
  it('returns 400 for an unknown status filter', async () => {
    const req = createMockRequest('/api/bookkeeping/accruals', {
      searchParams: { status: 'garbage' },
    })
    const { status } = await parseJsonResponse(await GET(req, routeParams))
    expect(status).toBe(400)
  })

  it('lists schedules and counts due pending installments', async () => {
    enqueue({
      data: [
        {
          id: 'sched-1',
          status: 'active',
          created_at: '2026-01-01T00:00:00Z',
          installments: [
            { id: 'i1', period_month: '2020-01-01', status: 'pending' },
            { id: 'i2', period_month: '2099-01-01', status: 'pending' },
            { id: 'i3', period_month: '2020-02-01', status: 'posted' },
          ],
        },
      ],
    })

    const { status, body } = await parseJsonResponse<{ data: unknown[]; due_count: number }>(
      await GET(createMockRequest('/api/bookkeeping/accruals'), routeParams)
    )

    expect(status).toBe(200)
    expect(body.data).toHaveLength(1)
    // Only the past-month pending installment counts as due.
    expect(body.due_count).toBe(1)
  })

  it('lists every schedule past the first thousand, and counts their months', async () => {
    const row = (id: string, status: string) => ({ id, status, installments: [{ id: `${id}-1`, period_month: '2020-01-01', status: status === 'active' ? 'pending' : 'posted' }] })
    enqueue({ data: Array.from({ length: 1000 }, (_, i) => row(`closed-${i}`, 'completed')) })
    enqueue({ data: [row('oldest', 'active')] })

    const { body } = await parseJsonResponse<{ data: { id: string }[]; due_count: number }>(
      await GET(createMockRequest('/api/bookkeeping/accruals', { searchParams: { status: 'all' } }), routeParams)
    )

    expect(body.data).toHaveLength(1001)
    expect(body.data.at(-1)?.id).toBe('oldest')
    expect(body.due_count).toBe(1)
  })

  it('counts no month of a schedule whose invoice is credited: the posting run books none', async () => {
    enqueue({
      data: [
        {
          id: 'sched-1',
          status: 'active',
          created_at: '2026-01-01T00:00:00Z',
          supplier_invoice: { status: 'credited' },
          invoice: null,
          installments: [{ id: 'i1', period_month: '2020-01-01', status: 'pending' }],
        },
      ],
    })

    const { body } = await parseJsonResponse<{ data: unknown[]; due_count: number }>(
      await GET(createMockRequest('/api/bookkeeping/accruals'), routeParams)
    )

    expect(body.data).toHaveLength(1)
    expect(body.due_count).toBe(0)
  })
})
