import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextResponse } from 'next/server'
import { createQueuedMockSupabase, createMockRequest, parseJsonResponse } from '@/tests/helpers'
import type { ResultatrapportMonthsReport } from '@/lib/reports/resultatrapport-months'

const { supabase, enqueue, reset } = createQueuedMockSupabase()

const requireAuthMock = vi.fn()
vi.mock('@/lib/auth/require-auth', () => ({
  requireAuth: (...args: unknown[]) => requireAuthMock(...args),
}))

vi.mock('@/lib/company/context', () => ({
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
  requireCompanyId: vi.fn().mockResolvedValue('company-1'),
}))

vi.mock('@/lib/reports/resultatrapport-months', () => ({
  generateResultatrapportMonths: vi.fn(),
}))

import { generateResultatrapportMonths } from '@/lib/reports/resultatrapport-months'
import { GET } from '../route'

const mockGenerate = vi.mocked(generateResultatrapportMonths)
const noParams = { params: Promise.resolve({}) }
const URL_PATH = '/api/reports/resultatrapport/months'

const REPORT: ResultatrapportMonthsReport = {
  months: [{ month: '2026-01', start: '2026-01-01', end: '2026-01-31', complete: true }],
  groups: [
    {
      class: 3,
      class_label: '3 Rörelsens inkomster/intäkter',
      rows: [{ account_number: '3001', account_name: 'Försäljning', months: [100], total: 100 }],
      subtotal: { months: [100], total: 100 },
    },
  ],
  net_result: { months: [100], total: 100 },
  period: { start: '2026-01-01', end: '2026-01-31' },
  left_out_entry_ids: [],
}

beforeEach(() => {
  vi.clearAllMocks()
  reset()
  requireAuthMock.mockResolvedValue({ user: { id: 'user-1' }, supabase, error: null })
})

describe('GET /api/reports/resultatrapport/months', () => {
  it('returns 401 when not authenticated', async () => {
    requireAuthMock.mockResolvedValue({
      user: null,
      supabase,
      error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    })
    const res = await GET(createMockRequest(URL_PATH, { searchParams: { period_id: 'period-1' } }), noParams)
    expect(res.status).toBe(401)
    expect(mockGenerate).not.toHaveBeenCalled()
  })

  it('returns 400 without a period', async () => {
    const res = await GET(createMockRequest(URL_PATH), noParams)
    expect(res.status).toBe(400)
  })

  it('returns 400 for half a dimension filter', async () => {
    const res = await GET(
      createMockRequest(URL_PATH, { searchParams: { period_id: 'period-1', dim_no: '6' } }),
      noParams,
    )
    expect(res.status).toBe(400)
    expect(mockGenerate).not.toHaveBeenCalled()
  })

  it('returns 404 for a period that is not the company\'s', async () => {
    enqueue({ data: null })
    const res = await GET(createMockRequest(URL_PATH, { searchParams: { period_id: 'period-x' } }), noParams)
    expect(res.status).toBe(404)
    expect(mockGenerate).not.toHaveBeenCalled()
  })

  it('answers the grid for the company\'s year with the dimension filter', async () => {
    enqueue({ data: { id: 'period-1' } })
    mockGenerate.mockResolvedValue(REPORT)
    const res = await GET(
      createMockRequest(URL_PATH, { searchParams: { period_id: 'period-1', dim_no: '6', dim_code: 'P1' } }),
      noParams,
    )
    const { status, body } = await parseJsonResponse<{ data: ResultatrapportMonthsReport }>(res)
    expect(status).toBe(200)
    expect(body.data).toEqual(REPORT)
    expect(mockGenerate).toHaveBeenCalledWith(supabase, 'company-1', 'period-1', { dimensions: { '6': 'P1' } })
  })

  it('returns 500 when the report cannot be generated', async () => {
    enqueue({ data: { id: 'period-1' } })
    mockGenerate.mockRejectedValue(new Error('boom'))
    const res = await GET(createMockRequest(URL_PATH, { searchParams: { period_id: 'period-1' } }), noParams)
    expect(res.status).toBe(500)
  })
})
