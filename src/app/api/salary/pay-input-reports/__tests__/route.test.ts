/**
 * GET /api/salary/pay-input-reports through the real withRouteContext: 401,
 * 400 for a malformed employee filter, and the waiting list on the member's
 * session, each with the employee's and the pay type's name.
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

const report = (over: Record<string, unknown>) => ({
  id: 'req-1',
  employee_id: 'emp-1',
  pay_type_id: 'pt-1',
  input_date: '2026-12-07',
  quantity: '2.50',
  note: 'Resa till kund',
  status: 'pending',
  decided_at: null,
  decision_note: null,
  created_at: '2026-12-07T07:00:00Z',
  requested_by: 'employee-user',
  ...over,
})

describe('GET /api/salary/pay-input-reports', () => {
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
    expect((await GET(createMockRequest('/api/salary/pay-input-reports'), {} as never)).status).toBe(401)
  })

  it('returns 400 for an employee filter that is not an id', async () => {
    const response = await GET(
      createMockRequest('/api/salary/pay-input-reports', { searchParams: { employee_id: 'nope' } }),
      {} as never,
    )
    expect(response.status).toBe(400)
  })

  it('lists the waiting reports with each employee and pay type named, quantity as a number', async () => {
    enqueue({ data: [report({}), report({ id: 'req-2', employee_id: 'emp-2', requested_by: 'user-1' })] })
    enqueue({ data: [{ id: 'pt-1', name: 'Restid', default_unit_price: '150.00', is_active: true, employee_reportable: true }] })
    enqueue({
      data: [
        { id: 'emp-1', first_name: 'Anna', last_name: 'Andersson' },
        { id: 'emp-2', first_name: 'Mia', last_name: 'Medlem' },
      ],
    })
    const { status, body } = await parseJsonResponse<{ data: Array<Record<string, unknown>> }>(
      await GET(createMockRequest('/api/salary/pay-input-reports'), {} as never),
    )
    expect(status).toBe(200)
    expect(body.data).toEqual([
      expect.objectContaining({
        id: 'req-1',
        quantity: 2.5,
        pay_type_name: 'Restid',
        unit_price: 150,
        employee_name: 'Anna Andersson',
        own: false,
      }),
      // The reader's own report, made through an employee login of their own: someone else decides it.
      expect.objectContaining({ id: 'req-2', employee_name: 'Mia Medlem', own: true }),
    ])
    expect(body.data[0]).not.toHaveProperty('requested_by')
  })
})
