/**
 * Auth-wiring + contract tests for GET /api/expense-claims/friskvard-allowance.
 * The read is mocked (lib/expenses/__tests__/friskvard-allowance.test.ts
 * covers it); these pin the 401, the query 400s and the answers.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextResponse } from 'next/server'
import { createQueuedMockSupabase, createMockRequest, parseJsonResponse } from '@/tests/helpers'

const { supabase, reset } = createQueuedMockSupabase()

const requireAuthMock = vi.fn()
vi.mock('@/lib/auth/require-auth', () => ({
  requireAuth: (...args: unknown[]) => requireAuthMock(...args),
}))

vi.mock('@/lib/company/context', () => ({
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
  requireCompanyId: vi.fn().mockResolvedValue('company-1'),
}))

vi.mock('@/lib/init', () => ({ ensureInitialized: vi.fn() }))

const readMock = vi.fn()
vi.mock('@/lib/expenses/friskvard-allowance-read', () => ({
  readFriskvardAllowance: (...args: unknown[]) => readMock(...args),
}))

import { GET } from '../route'

const EMPLOYEE = '5a0a4f0e-3b1c-4d2e-9f6a-7b8c9d0e1f2a'

function get(query: string) {
  return GET(createMockRequest(`/api/expense-claims/friskvard-allowance?${query}`), {} as never)
}

describe('GET /api/expense-claims/friskvard-allowance', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    requireAuthMock.mockResolvedValue({ user: { id: 'user-1' }, supabase })
  })

  it('returns 401 when unauthenticated', async () => {
    requireAuthMock.mockResolvedValue({
      user: null,
      supabase,
      error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    })
    const response = await get(`employee_id=${EMPLOYEE}&year=2026`)
    expect(response.status).toBe(401)
    expect(readMock).not.toHaveBeenCalled()
  })

  it.each([['employee_id=anna&year=2026'], [`employee_id=${EMPLOYEE}`], [`employee_id=${EMPLOYEE}&year=26`]])(
    'returns 400 for %s',
    async (query) => {
      const response = await get(query)
      expect(response.status).toBe(400)
      expect(readMock).not.toHaveBeenCalled()
    },
  )

  it("answers the year's limit and what the employee has used, in the active company", async () => {
    readMock.mockResolvedValue({ year: 2026, limit_sek: 5000, used_sek: 3200 })
    const { status, body } = await parseJsonResponse<{ data: unknown }>(await get(`employee_id=${EMPLOYEE}&year=2026`))
    expect(status).toBe(200)
    expect(body.data).toEqual({ year: 2026, limit_sek: 5000, used_sek: 3200 })
    expect(readMock).toHaveBeenCalledWith(supabase, 'company-1', { employeeId: EMPLOYEE, year: 2026 })
  })

  it('answers null for a year without loaded figures', async () => {
    readMock.mockResolvedValue(null)
    const { status, body } = await parseJsonResponse<{ data: unknown }>(await get(`employee_id=${EMPLOYEE}&year=2019`))
    expect(status).toBe(200)
    expect(body.data).toBeNull()
  })
})
