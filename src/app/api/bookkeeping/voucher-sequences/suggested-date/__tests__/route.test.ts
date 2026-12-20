import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createMockRequest, parseJsonResponse } from '@/tests/helpers'

const mockAuth = vi.fn()
vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn().mockResolvedValue({
    auth: {
      getUser: () => mockAuth(),
      mfa: { listFactors: async () => ({ data: { all: [], totp: [], phone: [] }, error: null }) },
    },
  }),
}))
vi.mock('@/lib/company/context', () => ({
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
  requireCompanyId: vi.fn().mockResolvedValue('company-1'),
}))
const mockRead = vi.fn()
vi.mock('@/lib/bookkeeping/suggested-voucher-date', () => ({
  readSuggestedVoucherDate: (...args: unknown[]) => mockRead(...args),
}))

import { GET } from '../route'

const PERIOD = '22222222-2222-4222-8222-222222222222'
const get = (query: string) =>
  GET(createMockRequest(`/api/bookkeeping/voucher-sequences/suggested-date${query}`), { params: Promise.resolve({}) })

beforeEach(() => {
  vi.clearAllMocks()
  mockAuth.mockResolvedValue({ data: { user: { id: 'user-1' } } })
  mockRead.mockResolvedValue({ date: '2026-03-12', voucher: 'A12' })
})

describe('GET /api/bookkeeping/voucher-sequences/suggested-date', () => {
  it('returns 401 when not authenticated', async () => {
    mockAuth.mockResolvedValue({ data: { user: null } })
    expect((await get('?series=A')).status).toBe(401)
    expect(mockRead).not.toHaveBeenCalled()
  })

  it.each(['', '?series=AB', '?series=A&period_id=nope'])('refuses %j with 400', async (query) => {
    expect((await get(query)).status).toBe(400)
    expect(mockRead).not.toHaveBeenCalled()
  })

  it("answers the suggestion for the company's series and picked year", async () => {
    const { status, body } = await parseJsonResponse(await get(`?series=A&period_id=${PERIOD}`))
    expect(status).toBe(200)
    expect(body).toEqual({ data: { date: '2026-03-12', voucher: 'A12' } })
    expect(mockRead).toHaveBeenCalledWith(expect.anything(), 'company-1', { series: 'A', periodId: PERIOD })
  })

  it('answers null when today is the better date', async () => {
    mockRead.mockResolvedValue(null)
    const { status, body } = await parseJsonResponse(await get('?series=B'))
    expect(status).toBe(200)
    expect(body).toEqual({ data: null })
  })

  it('answers an error, not a date, when the books cannot be read', async () => {
    mockRead.mockRejectedValue(new Error('boom'))
    expect((await get('?series=A')).status).toBe(500)
  })
})
