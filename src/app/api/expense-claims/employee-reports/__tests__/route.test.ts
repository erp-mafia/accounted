/**
 * GET /api/expense-claims/employee-reports through the real withRouteContext:
 * 401, and the waiting list read on the member's session with each employee
 * named and the reader's own report marked.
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

const waiting = {
  id: 'report-1',
  employee_id: 'emp-1',
  expense_date: '2026-12-07',
  amount_sek: '349.50',
  description: 'Tågbiljett',
  document_id: 'doc-1',
  status: 'pending',
  created_at: '2026-12-07T17:00:00Z',
}

describe('GET /api/expense-claims/employee-reports', () => {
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
    expect((await GET(createMockRequest('/api/expense-claims/employee-reports'), {} as never)).status).toBe(401)
  })

  it('lists the waiting reports with each employee named, the receipt and the amount as a number', async () => {
    enqueue({
      data: [
        { ...waiting, requested_by: 'user-9' },
        { ...waiting, id: 'report-2', requested_by: 'user-1' },
      ],
    })
    enqueue({ data: [{ id: 'emp-1', first_name: 'Anna', last_name: 'Andersson' }] })
    const { status, body } = await parseJsonResponse<{ data: Array<Record<string, unknown>> }>(
      await GET(createMockRequest('/api/expense-claims/employee-reports'), {} as never),
    )
    expect(status).toBe(200)
    expect(body.data).toEqual([
      { ...waiting, amount_sek: 349.5, stated_amount_sek: null, employee_name: 'Anna Andersson', own: false },
      // The reader made this one through an employee login of their own: someone else decides it.
      { ...waiting, id: 'report-2', amount_sek: 349.5, stated_amount_sek: null, employee_name: 'Anna Andersson', own: true },
    ])
  })

  it('answers 500 when the list cannot be read', async () => {
    enqueue({ data: null, error: { message: 'boom' } })
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(
      await GET(createMockRequest('/api/expense-claims/employee-reports'), {} as never),
    )
    expect(status).toBe(500)
    expect(body.error.code).toBe('INTERNAL_ERROR')
  })
})
