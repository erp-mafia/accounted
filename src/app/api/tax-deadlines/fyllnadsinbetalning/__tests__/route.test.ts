import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextResponse } from 'next/server'
import { createMockRequest, createQueuedMockSupabase, parseJsonResponse } from '@/tests/helpers'

const { supabase, reset } = createQueuedMockSupabase()
const requireAuthMock = vi.fn()
const loadMock = vi.hoisted(() => vi.fn())

vi.mock('@/lib/auth/require-auth', () => ({
  requireAuth: (...args: unknown[]) => requireAuthMock(...args),
}))
vi.mock('@/lib/company/context', () => ({
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
}))
vi.mock('@/lib/tax/fyllnadsinbetalning-estimate', () => ({
  loadFyllnadsinbetalningEstimate: loadMock,
}))

import { GET } from '../route'

const CONTEXT = { params: Promise.resolve({}) }

const PERIOD_ID = '22222222-2222-4222-8222-222222222222'
const ESTIMATE = {
  fiscalYear: { id: PERIOD_ID, name: '2026', start: '2026-01-01', end: '2026-12-31' },
  preliminary: true,
  bolagsskatt: 103000,
  sarskildLoneskatt: 0,
  estimatedTax: 103000,
  debited: { amount: 60000, source: 'stated' },
  remaining: 43000,
  over30k: { amount: 13000, dueDate: '2027-02-12' },
  rest: { amount: 30000, dueDate: '2027-05-03' },
}

describe('GET /api/tax-deadlines/fyllnadsinbetalning', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    requireAuthMock.mockResolvedValue({ user: { id: 'user-1' }, supabase, error: null })
    loadMock.mockResolvedValue(ESTIMATE)
  })

  it('returns 401 when the user is not authenticated', async () => {
    requireAuthMock.mockResolvedValue({
      user: null,
      supabase,
      error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    })
    const response = await GET(createMockRequest('/api/tax-deadlines/fyllnadsinbetalning'), CONTEXT)
    expect(response.status).toBe(401)
    expect(loadMock).not.toHaveBeenCalled()
  })

  it('returns 400 for a fiscal_period_id that is not a uuid', async () => {
    const response = await GET(createMockRequest('/api/tax-deadlines/fyllnadsinbetalning?fiscal_period_id=2026'), CONTEXT)
    expect(response.status).toBe(400)
    expect(loadMock).not.toHaveBeenCalled()
  })

  it('returns 404 for a räkenskapsår the company does not have', async () => {
    loadMock.mockResolvedValue('not_found')
    const response = await GET(createMockRequest(`/api/tax-deadlines/fyllnadsinbetalning?fiscal_period_id=${PERIOD_ID}`), CONTEXT)
    expect(response.status).toBe(404)
  })

  it('returns 409 for a räkenskapsår that has not ended', async () => {
    loadMock.mockResolvedValue('not_ended')
    const response = await GET(createMockRequest(`/api/tax-deadlines/fyllnadsinbetalning?fiscal_period_id=${PERIOD_ID}`), CONTEXT)
    expect(response.status).toBe(409)
  })

  it('answers the estimate for the active company and the räkenskapsår asked for', async () => {
    const { status, body } = await parseJsonResponse<{ data: typeof ESTIMATE }>(
      await GET(createMockRequest(`/api/tax-deadlines/fyllnadsinbetalning?fiscal_period_id=${PERIOD_ID}`), CONTEXT),
    )
    expect(status).toBe(200)
    expect(body.data).toEqual(ESTIMATE)
    expect(loadMock).toHaveBeenCalledWith(supabase, 'company-1', expect.objectContaining({ fiscalPeriodId: PERIOD_ID }))
  })

  it('answers null when there is nothing to estimate (no INK2 form, no ended year)', async () => {
    loadMock.mockResolvedValue(null)
    const { status, body } = await parseJsonResponse<{ data: null }>(
      await GET(createMockRequest('/api/tax-deadlines/fyllnadsinbetalning'), CONTEXT),
    )
    expect(status).toBe(200)
    expect(body.data).toBeNull()
    expect(loadMock).toHaveBeenCalledWith(supabase, 'company-1', expect.objectContaining({ fiscalPeriodId: undefined }))
  })

  it('answers an error, not a figure, when the books cannot be read', async () => {
    loadMock.mockRejectedValue(new Error('Fiscal period not found'))
    const response = await GET(createMockRequest('/api/tax-deadlines/fyllnadsinbetalning'), CONTEXT)
    expect(response.status).toBeGreaterThanOrEqual(400)
  })
})
