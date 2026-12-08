/**
 * GET /api/salary/worked-hours-reports through the real withRouteContext: 401,
 * 400 for a malformed employee filter, and the waiting list on the
 * member's session.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextResponse } from 'next/server'
import { createMockRequest, createQueuedMockSupabase, parseJsonResponse } from '@/tests/helpers'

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

describe('GET /api/salary/worked-hours-reports', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    requireAuthMock.mockResolvedValue({ user: { id: 'user-1' }, supabase })
  })

  it('returns 401 without a session', async () => {
    requireAuthMock.mockResolvedValue({
      user: null,
      supabase,
      error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    })
    expect((await GET(createMockRequest('/api/salary/worked-hours-reports'), {} as never)).status).toBe(401)
  })

  it('returns 400 for an employee filter that is not an id', async () => {
    const response = await GET(
      createMockRequest('/api/salary/worked-hours-reports', { searchParams: { employee_id: 'nope' } }),
      {} as never,
    )
    expect(response.status).toBe(400)
  })

  it('lists the waiting reports with each employee named, hours as a number', async () => {
    enqueue({
      data: [
        {
          id: 'req-1',
          employee_id: 'emp-1',
          work_date: '2026-12-07',
          hours: '6.00',
          start_time: null,
          end_time: null,
          note: null,
          status: 'pending',
          decided_at: null,
          decision_note: null,
          created_at: '2026-12-07T07:00:00Z',
        },
      ],
    })
    enqueue({ data: [{ id: 'emp-1', first_name: 'Anna', last_name: 'Andersson' }] })
    const { status, body } = await parseJsonResponse<{ data: Array<{ id: string; employee_name: string }> }>(
      await GET(createMockRequest('/api/salary/worked-hours-reports'), {} as never),
    )
    expect(status).toBe(200)
    expect(body.data).toEqual([expect.objectContaining({ id: 'req-1', hours: 6, employee_name: 'Anna Andersson' })])
  })
})
