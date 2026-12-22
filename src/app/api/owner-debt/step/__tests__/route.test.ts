import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createQueuedMockSupabase, createMockRequest, parseJsonResponse } from '@/tests/helpers'

vi.mock('@/lib/init', () => ({ ensureInitialized: vi.fn() }))
vi.mock('@/lib/auth/require-auth', () => ({ requireAuth: vi.fn() }))
vi.mock('@/lib/company/context', () => ({
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
  requireCompanyId: vi.fn().mockResolvedValue('company-1'),
}))
vi.mock('@/lib/dates/iso', async (orig) => ({ ...(await orig<typeof import('@/lib/dates/iso')>()), todayIsoStockholm: () => '2026-12-21' }))
vi.mock('@/lib/owner-debt/agi-step', () => ({ ownerInterestForAgiPeriod: vi.fn() }))

import { GET } from '../route'
import { requireAuth } from '@/lib/auth/require-auth'
import { ownerInterestForAgiPeriod } from '@/lib/owner-debt/agi-step'

beforeEach(() => {
  vi.clearAllMocks()
  const mock = createQueuedMockSupabase()
  vi.mocked(requireAuth).mockResolvedValue({ user: { id: 'user-1' } as never, supabase: mock.supabase as never, error: null })
})

describe('GET /api/owner-debt/step', () => {
  it('returns the step for the payment date\'s month, credited on that date', async () => {
    const step = { enabled: true, booked: [], pending: { from: '2026-11-25', through: '2026-12-25', gross: 530, tax: 159, net: 371 } }
    vi.mocked(ownerInterestForAgiPeriod).mockResolvedValueOnce(step)
    const res = await GET(createMockRequest('/api/owner-debt/step?date=2026-12-25'), { params: Promise.resolve({}) } as never)
    expect(res.status).toBe(200)
    expect((await parseJsonResponse<{ data: unknown }>(res)).body.data).toEqual(step)
    expect(ownerInterestForAgiPeriod).toHaveBeenCalledWith(expect.anything(), 'company-1', 2026, 12, '2026-12-21', '2026-12-25')
  })

  it('refuses a missing or malformed date', async () => {
    const res = await GET(createMockRequest('/api/owner-debt/step?date=2026-13-40'), { params: Promise.resolve({}) } as never)
    expect(res.status).toBe(400)
    expect(ownerInterestForAgiPeriod).not.toHaveBeenCalled()
  })
})
