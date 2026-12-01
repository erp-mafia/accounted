/**
 * Tests for /api/reports/vat-declaration/filings/earlier: marking every
 * earlier VAT period as filed in one step. The store is mocked (its own tests
 * are in lib/vat/__tests__/earlier-periods-filed.test.ts); what matters here
 * is the wrapper contract (401/403), the Zod contract (400) and the mapping of
 * the store's refusals (400/404/409).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextResponse } from 'next/server'
import { createMockRequest, parseJsonResponse } from '@/tests/helpers'

const requireAuthMock = vi.fn()
vi.mock('@/lib/auth/require-auth', () => ({
  requireAuth: (...args: unknown[]) => requireAuthMock(...args),
}))

vi.mock('@/lib/company/context', () => ({
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
  requireCompanyId: vi.fn().mockResolvedValue('company-1'),
}))

const requireWriteMock = vi.fn()
vi.mock('@/lib/auth/require-write', () => ({
  requireWritePermission: (...args: unknown[]) => requireWriteMock(...args),
}))

const store = vi.hoisted(() => ({
  listEarlierVatPeriods: vi.fn(),
  markEarlierVatPeriodsFiled: vi.fn(),
}))
vi.mock('@/lib/vat/filing-record-store', () => store)

import { GET as getRoute, POST as postRoute } from '../route'

// A static route still receives Next's route context as its second argument.
const noParams = () => ({ params: Promise.resolve({}) })
const GET = (request: Request) => getRoute(request, noParams())
const POST = (request: Request) => postRoute(request, noParams())

const PATH = '/api/reports/vat-declaration/filings/earlier'

const PERIOD = {
  period_type: 'quarterly',
  year: 2025,
  period: 1,
  tax_period: '2025-Q1',
  period_start: '2025-01-01',
  period_end: '2025-03-31',
}

const RECORD = {
  deadline_id: '11111111-1111-4111-8111-111111111111',
  ...PERIOD,
  filed_on: '2026-02-20',
  source: 'manual',
  reference: null,
}

function auth() {
  requireAuthMock.mockResolvedValue({ user: { id: 'user-1' }, supabase: {}, error: null })
}

function unauthenticated() {
  requireAuthMock.mockResolvedValue({
    user: null,
    supabase: {},
    error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
  })
}

const validBody = { period_type: 'quarterly', year: 2025, period: 4 }

beforeEach(() => {
  vi.clearAllMocks()
  requireWriteMock.mockResolvedValue({ ok: true })
})

describe('GET /api/reports/vat-declaration/filings/earlier', () => {
  it('returns 401 when not authenticated', async () => {
    unauthenticated()
    const res = await GET(createMockRequest(`${PATH}?period_type=quarterly`))
    expect(res.status).toBe(401)
    expect(store.listEarlierVatPeriods).not.toHaveBeenCalled()
  })

  it('returns 400 for an unknown cadence', async () => {
    auth()
    const res = await GET(createMockRequest(`${PATH}?period_type=weekly`))
    expect(res.status).toBe(400)
    expect(store.listEarlierVatPeriods).not.toHaveBeenCalled()
  })

  it('lists the ended periods of the books with where each stands', async () => {
    auth()
    const periods = [
      { ...PERIOD, state: 'filed' },
      { ...PERIOD, period: 2, tax_period: '2025-Q2', period_start: '2025-04-01', period_end: '2025-06-30', state: 'unfiled' },
    ]
    store.listEarlierVatPeriods.mockResolvedValue(periods)
    const res = await GET(createMockRequest(`${PATH}?period_type=quarterly`))
    const { status, body } = await parseJsonResponse<{ data: { periods: unknown[] } }>(res)
    expect(status).toBe(200)
    expect(body.data.periods).toEqual(periods)
    expect(store.listEarlierVatPeriods).toHaveBeenCalledWith({}, 'company-1', 'quarterly')
  })
})

describe('POST /api/reports/vat-declaration/filings/earlier', () => {
  it('returns 401 when not authenticated', async () => {
    unauthenticated()
    const res = await POST(createMockRequest(PATH, { method: 'POST', body: validBody }))
    expect(res.status).toBe(401)
    expect(store.markEarlierVatPeriodsFiled).not.toHaveBeenCalled()
  })

  it('returns 403 for a viewer', async () => {
    auth()
    requireWriteMock.mockResolvedValue({
      ok: false,
      response: NextResponse.json({ error: 'Forbidden' }, { status: 403 }),
    })
    const res = await POST(createMockRequest(PATH, { method: 'POST', body: validBody }))
    expect(res.status).toBe(403)
    expect(store.markEarlierVatPeriodsFiled).not.toHaveBeenCalled()
  })

  it('returns 400 for a period outside its cadence', async () => {
    auth()
    const quarter = await POST(createMockRequest(PATH, { method: 'POST', body: { ...validBody, period: 5 } }))
    expect(quarter.status).toBe(400)
    const year = await POST(
      createMockRequest(PATH, { method: 'POST', body: { period_type: 'yearly', year: 2025, period: 2 } }),
    )
    expect(year.status).toBe(400)
    expect(store.markEarlierVatPeriodsFiled).not.toHaveBeenCalled()
  })

  it('returns 400 for a first period after the last one, or outside the cadence', async () => {
    auth()
    const after = await POST(
      createMockRequest(PATH, { method: 'POST', body: { ...validBody, from: { year: 2026, period: 1 } } }),
    )
    expect(after.status).toBe(400)
    const sameYearLater = await POST(
      createMockRequest(PATH, { method: 'POST', body: { ...validBody, period: 2, from: { year: 2025, period: 3 } } }),
    )
    expect(sameYearLater.status).toBe(400)
    const outside = await POST(
      createMockRequest(PATH, { method: 'POST', body: { ...validBody, from: { year: 2024, period: 5 } } }),
    )
    expect(outside.status).toBe(400)
    expect(store.markEarlierVatPeriodsFiled).not.toHaveBeenCalled()
  })

  it('returns 400 for a cadence other than the saved redovisningsperiod', async () => {
    auth()
    store.markEarlierVatPeriodsFiled.mockResolvedValue({ ok: false, code: 'VAT_FILING_CADENCE_MISMATCH' })
    const res = await POST(
      createMockRequest(PATH, { method: 'POST', body: { period_type: 'monthly', year: 2025, period: 12 } }),
    )
    const { status, body } = await parseJsonResponse<{ error: { code: string; message: string } }>(res)
    expect(status).toBe(400)
    expect(body.error.code).toBe('VAT_FILING_CADENCE_MISMATCH')
    expect(body.error.message).toContain('redovisningsperiod')
  })

  it('returns 400 when the last period has not ended', async () => {
    auth()
    store.markEarlierVatPeriodsFiled.mockResolvedValue({ ok: false, code: 'VAT_FILING_PERIOD_NOT_ENDED' })
    const res = await POST(createMockRequest(PATH, { method: 'POST', body: { ...validBody, year: 2099 } }))
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(res)
    expect(status).toBe(400)
    expect(body.error.code).toBe('VAT_FILING_PERIOD_NOT_ENDED')
  })

  it('returns 404 when every period up to the one named is already filed', async () => {
    auth()
    store.markEarlierVatPeriodsFiled.mockResolvedValue({ ok: false, code: 'VAT_FILING_NOTHING_TO_MARK' })
    const res = await POST(createMockRequest(PATH, { method: 'POST', body: validBody }))
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(res)
    expect(status).toBe(404)
    expect(body.error.code).toBe('VAT_FILING_NOTHING_TO_MARK')
  })

  it('answers 409 when the rows keep changing under the write', async () => {
    auth()
    store.markEarlierVatPeriodsFiled.mockResolvedValue({ ok: false, code: 'CONFLICT' })
    const res = await POST(createMockRequest(PATH, { method: 'POST', body: validBody }))
    expect(res.status).toBe(409)
  })

  it('marks the periods up to the one named and returns their records', async () => {
    auth()
    store.markEarlierVatPeriodsFiled.mockResolvedValue({ ok: true, marked: [RECORD] })
    const res = await POST(createMockRequest(PATH, { method: 'POST', body: validBody }))
    const { status, body } = await parseJsonResponse<{ data: { marked: unknown[] } }>(res)
    expect(status).toBe(200)
    expect(body.data.marked).toEqual([RECORD])
    expect(store.markEarlierVatPeriodsFiled).toHaveBeenCalledWith({}, 'company-1', {
      periodType: 'quarterly',
      year: 2025,
      period: 4,
      from: undefined,
      userId: 'user-1',
    })
  })

  it('passes the first period on when one is named', async () => {
    auth()
    store.markEarlierVatPeriodsFiled.mockResolvedValue({ ok: true, marked: [RECORD] })
    const res = await POST(
      createMockRequest(PATH, { method: 'POST', body: { ...validBody, from: { year: 2025, period: 1 } } }),
    )
    expect(res.status).toBe(200)
    expect(store.markEarlierVatPeriodsFiled).toHaveBeenCalledWith({}, 'company-1', {
      periodType: 'quarterly',
      year: 2025,
      period: 4,
      from: { year: 2025, period: 1 },
      userId: 'user-1',
    })
  })
})
