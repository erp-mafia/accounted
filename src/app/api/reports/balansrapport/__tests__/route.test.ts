import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextResponse } from 'next/server'
import { createQueuedMockSupabase, createMockRequest, parseJsonResponse } from '@/tests/helpers'
import type { BalansrapportReport } from '@/types'
import type { ComputedResultCheck } from '@/lib/reports/computed-result-check'

const { supabase, enqueue, reset } = createQueuedMockSupabase()

const requireAuthMock = vi.fn()
vi.mock('@/lib/auth/require-auth', () => ({
  requireAuth: (...args: unknown[]) => requireAuthMock(...args),
}))

vi.mock('@/lib/company/context', () => ({
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
  requireCompanyId: vi.fn().mockResolvedValue('company-1'),
}))

vi.mock('@/lib/reports/balansrapport', () => ({ generateBalansrapport: vi.fn() }))
vi.mock('@/lib/reports/computed-result-check', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/reports/computed-result-check')>()
  // The comparison is the real one; the read of the resultatrapport is stubbed.
  return { ...actual, resultatrapportResultForBalance: vi.fn() }
})

import { generateBalansrapport } from '@/lib/reports/balansrapport'
import { resultatrapportResultForBalance } from '@/lib/reports/computed-result-check'
import { GET } from '../route'

const mockGenerate = vi.mocked(generateBalansrapport)
const mockResultatrapport = vi.mocked(resultatrapportResultForBalance)
const noParams = { params: Promise.resolve({}) }
const URL_PATH = '/api/reports/balansrapport'
const PERIOD = { period_start: '2026-01-01', period_end: '2026-12-31' }

const REPORT: BalansrapportReport = {
  groups: [],
  total_assets_ub: 1000,
  total_equity_liabilities_ub: -750,
  beraknat_resultat: 250,
  differens: 0,
  is_balanced: true,
  period: { start: '2026-01-01', end: '2026-06-30' },
}

type Body = { data: BalansrapportReport & { result_check: ComputedResultCheck | null } }

beforeEach(() => {
  vi.clearAllMocks()
  reset()
  requireAuthMock.mockResolvedValue({ user: { id: 'user-1' }, supabase, error: null })
  mockGenerate.mockResolvedValue(REPORT)
})

async function get(query: Record<string, string>) {
  enqueue({ data: PERIOD })
  return GET(createMockRequest(URL_PATH, { searchParams: query }), noParams)
}

describe('GET /api/reports/balansrapport: Beräknat resultat against the resultatrapport', () => {
  it('returns 401 when not authenticated', async () => {
    requireAuthMock.mockResolvedValue({
      user: null,
      supabase,
      error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    })
    const res = await GET(createMockRequest(URL_PATH, { searchParams: { period_id: 'p1' } }), noParams)
    expect(res.status).toBe(401)
    expect(mockResultatrapport).not.toHaveBeenCalled()
  })

  it('returns 400 for a window outside the year, and checks nothing', async () => {
    const res = await get({ period_id: 'p1', to_date: '2027-01-31' })
    expect(res.status).toBe(400)
    expect(mockResultatrapport).not.toHaveBeenCalled()
  })

  it('says the two agree for the same period, the year start to the window end', async () => {
    mockResultatrapport.mockResolvedValue(250)
    const { status, body } = await parseJsonResponse<Body>(
      await get({ period_id: 'p1', from_date: '2026-04-01', to_date: '2026-06-30' }),
    )
    expect(status).toBe(200)
    expect(body.data.result_check).toEqual({ agrees: true })
    expect(body.data.beraknat_resultat).toBe(250)
    expect(mockResultatrapport).toHaveBeenCalledWith(supabase, 'company-1', 'p1', '2026-06-30')
  })

  it('gives the difference when they do not agree', async () => {
    mockResultatrapport.mockResolvedValue(200.5)
    const { body } = await parseJsonResponse<Body>(await get({ period_id: 'p1' }))
    expect(body.data.result_check).toEqual({ agrees: false, difference: 49.5 })
  })

  it('has no check after bokslut, and no check when the read fails, and still answers the report', async () => {
    mockResultatrapport.mockResolvedValue(null)
    let parsed = await parseJsonResponse<Body>(await get({ period_id: 'p1' }))
    expect(parsed.status).toBe(200)
    expect(parsed.body.data.result_check).toBeNull()

    mockResultatrapport.mockRejectedValue(new Error('timeout'))
    parsed = await parseJsonResponse<Body>(await get({ period_id: 'p1' }))
    expect(parsed.status).toBe(200)
    expect(parsed.body.data.result_check).toBeNull()
    expect(parsed.body.data.total_assets_ub).toBe(1000)
  })
})
