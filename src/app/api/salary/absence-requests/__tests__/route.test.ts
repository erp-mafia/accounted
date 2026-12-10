/**
 * GET /api/salary/absence-requests through the real withRouteContext: 401,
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

describe('GET /api/salary/absence-requests', () => {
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
    expect((await GET(createMockRequest('/api/salary/absence-requests'), {} as never)).status).toBe(401)
  })

  it('returns 400 for an employee filter that is not an id', async () => {
    const response = await GET(
      createMockRequest('/api/salary/absence-requests', { searchParams: { employee_id: 'nope' } }),
      {} as never,
    )
    expect(response.status).toBe(400)
  })

  it("lists the waiting requests with each employee named, and marks the reader's own", async () => {
    const request = {
      employee_id: 'emp-1',
      date_from: '2026-12-07',
      date_to: '2026-12-07',
      absence_type: 'vab',
      hours_per_day: null,
      note: null,
      status: 'pending',
      decided_at: null,
      decision_note: null,
      created_at: '2026-12-07T07:00:00Z',
    }
    enqueue({
      data: [
        { ...request, id: 'req-1', requested_by: 'employee-user' },
        { ...request, id: 'req-2', employee_id: 'emp-2', requested_by: 'user-1' },
      ],
    })
    enqueue({
      data: [
        { id: 'emp-1', first_name: 'Anna', last_name: 'Andersson' },
        { id: 'emp-2', first_name: 'Mia', last_name: 'Medlem' },
      ],
    })
    const { status, body } = await parseJsonResponse<{ data: Array<Record<string, unknown>> }>(
      await GET(createMockRequest('/api/salary/absence-requests'), {} as never),
    )
    expect(status).toBe(200)
    expect(body.data).toEqual([
      expect.objectContaining({ id: 'req-1', employee_name: 'Anna Andersson', own: false }),
      // The reader's own request, made through an employee login of their own: someone else decides it.
      expect.objectContaining({ id: 'req-2', employee_name: 'Mia Medlem', own: true }),
    ])
    // Who reported stays on the server: the list says only whether it was the reader.
    for (const row of body.data) expect(row).not.toHaveProperty('requested_by')
  })
})
