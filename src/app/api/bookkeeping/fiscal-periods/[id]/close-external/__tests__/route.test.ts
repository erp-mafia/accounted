/**
 * Tests for POST /api/bookkeeping/fiscal-periods/[id]/close-external
 * ("klarmarkera": period closed in a previous bookkeeping system).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { NextResponse } from 'next/server'
import { createMockRequest, createQueuedMockSupabase, parseJsonResponse } from '@/tests/helpers'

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

vi.mock('@/lib/core/bookkeeping/period-service', () => ({
  markPeriodClosedExternally: vi.fn(),
  assertPeriodExternallyClosable: vi.fn(),
}))

// What the books say about the years (closed-in-previous-system.ts, tested there).
const provenMock = vi.fn()
const ownResultMock = vi.fn()
vi.mock('@/lib/onboarding/closed-in-previous-system', () => ({
  closedInPreviousSystem: (...args: unknown[]) => provenMock(...args),
  yearsWithOwnResult: (...args: unknown[]) => ownResultMock(...args),
}))

import { assertPeriodExternallyClosable, markPeriodClosedExternally } from '@/lib/core/bookkeeping/period-service'
import { codedRefusal } from '@/lib/errors/refusal'
import { userFacing } from '@/lib/errors/user-facing'
import { POST } from '../route'

const mockMark = vi.mocked(markPeriodClosedExternally)
const mockAssert = vi.mocked(assertPeriodExternallyClosable)
const idParams = { params: Promise.resolve({ id: 'period-1' }) }

beforeEach(() => {
  vi.clearAllMocks()
  requireAuthMock.mockResolvedValue({ user: { id: 'user-1' }, supabase: {}, error: null })
  requireWriteMock.mockResolvedValue({ ok: true })
})

describe('POST /api/bookkeeping/fiscal-periods/[id]/close-external', () => {
  it('returns 401 when not authenticated', async () => {
    requireAuthMock.mockResolvedValue({
      user: null,
      supabase: {},
      error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    })
    const res = await POST(createMockRequest('/x', { method: 'POST', body: {} }), idParams)
    expect(res.status).toBe(401)
  })

  it('returns 403 when the caller lacks write permission', async () => {
    requireWriteMock.mockResolvedValue({
      ok: false,
      response: NextResponse.json({ error: 'forbidden' }, { status: 403 }),
    })
    const res = await POST(createMockRequest('/x', { method: 'POST', body: {} }), idParams)
    expect(res.status).toBe(403)
    expect(mockMark).not.toHaveBeenCalled()
  })

  // The refusal answers a registry code in the canonical envelope (it used
  // to be a bare { error: string } 400 for every refusal).
  it('maps a service refusal to its registry code', async () => {
    mockMark.mockRejectedValue(codedRefusal('FISCAL_PERIOD_CLOSE_EXTERNAL_ALREADY_CLOSED', 'Period is already closed'))
    const { status, body } = await parseJsonResponse<{ error: { code: string; message: string } }>(
      await POST(createMockRequest('/x', { method: 'POST', body: {} }), idParams)
    )
    expect(status).toBe(409)
    expect(body.error.code).toBe('FISCAL_PERIOD_CLOSE_EXTERNAL_ALREADY_CLOSED')
    expect(body.error.message.length).toBeGreaterThan(0)
  })

  it('passes the Swedish unbooked-transactions sentence through', async () => {
    mockMark.mockRejectedValue(
      userFacing(
        new Error('Kan inte klarmarkera period: 2 banktransaktion(er) i perioden saknar bokföring (2 ej hanterade).'),
        'PERIOD_HAS_UNBOOKED_TRANSACTIONS',
      ),
    )
    const { status, body } = await parseJsonResponse<{ error: { code: string; message: string } }>(
      await POST(createMockRequest('/x', { method: 'POST', body: {} }), idParams)
    )
    expect(status).toBe(400)
    expect(body.error.code).toBe('PERIOD_HAS_UNBOOKED_TRANSACTIONS')
    expect(body.error.message).toMatch(/2 banktransaktion\(er\)/)
  })

  it('marks the period on the happy path', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    mockMark.mockResolvedValue({ id: 'period-1', is_closed: true, closed_externally: true } as any)
    const { status, body } = await parseJsonResponse<{
      data: { is_closed: boolean; closed_externally: boolean }
    }>(await POST(createMockRequest('/x', { method: 'POST', body: {} }), idParams))
    expect(status).toBe(200)
    expect(body.data.is_closed).toBe(true)
    expect(body.data.closed_externally).toBe(true)
    expect(mockMark).toHaveBeenCalledWith(expect.anything(), 'company-1', 'user-1', 'period-1')
  })
})

// ?earlier_years=1: the offer that closes several earlier years in one press.
describe('POST /api/bookkeeping/fiscal-periods/[id]/close-external?earlier_years=1', () => {
  const year = (n: number, extra: Record<string, unknown> = {}) => ({
    id: `fy-${n}`,
    name: `Räkenskapsår ${n}`,
    period_start: `${n}-01-01`,
    period_end: `${n}-12-31`,
    is_closed: false,
    closed_externally: false,
    closing_entry_id: null,
    locked_at: null,
    ...extra,
  })
  const years = [year(2024), year(2025), year(2026), year(2027)]
  const press = (id: string) =>
    POST(createMockRequest('/x', { method: 'POST', searchParams: { earlier_years: '1' } }), {
      params: Promise.resolve({ id }),
    })

  function signedInWith(...results: { data?: unknown; error?: unknown }[]) {
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    enqueueMany(results)
    requireAuthMock.mockResolvedValue({ user: { id: 'user-1' }, supabase, error: null })
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2027-01-15T09:00:00Z'))
    provenMock.mockResolvedValue(false)
    ownResultMock.mockResolvedValue(new Set())
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('closes an earlier ended year', async () => {
    signedInWith({ data: years })
    mockMark.mockResolvedValue(year(2025, { is_closed: true, closed_externally: true }) as never)
    const res = await press('fy-2025')
    expect(res.status).toBe(200)
    expect(mockMark).toHaveBeenCalledWith(expect.anything(), 'company-1', 'user-1', 'fy-2025')
  })

  // 2024 imported to June and kept here from July, with no bokslut made.
  it('refuses an earlier year with a result booked here, and closes nothing', async () => {
    ownResultMock.mockResolvedValue(new Set(['fy-2024']))
    signedInWith({ data: years }, { data: year(2024) })
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(await press('fy-2024'))
    expect(status).toBe(409)
    expect(body.error.code).toBe('FISCAL_PERIOD_CLOSE_EXTERNAL_NOT_EARLIER_YEAR')
    expect(ownResultMock).toHaveBeenCalledWith(expect.anything(), 'company-1', ['fy-2024'])
    expect(mockMark).not.toHaveBeenCalled()
  })

  it('closes nothing when it cannot read whether an earlier year was kept here', async () => {
    ownResultMock.mockRejectedValue(new Error('timeout'))
    signedInWith({ data: years })
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(await press('fy-2024'))
    expect(status).toBe(503)
    expect(body.error.code).toBe('FISCAL_PERIOD_CLOSE_EXTERNAL_CHECK_FAILED')
    expect(mockMark).not.toHaveBeenCalled()
  })

  // The offer was on the page before the previous program's underlag started to come in.
  it('keeps the year open while its underlag are being fetched, and says how far that has come', async () => {
    const message = 'Räkenskapsår 2024 kan inte markeras som avslutat än. Underlagen från Fortnox hämtas just nu, 4 av 9 filer är genomgångna.'
    mockMark.mockRejectedValue(userFacing(new Error(message), 'PERIOD_UNDERLAG_FETCH_UNFINISHED'))
    signedInWith({ data: years })
    const { status, body } = await parseJsonResponse<{ error: { code: string; message: string } }>(await press('fy-2024'))
    expect(status).toBe(409)
    expect(body.error).toMatchObject({ code: 'PERIOD_UNDERLAG_FETCH_UNFINISHED', message })
  })

  // 2024 and 2025 imported with their bokslut during 2026.
  it('closes the latest ended year when the books prove it was closed in the previous system', async () => {
    vi.setSystemTime(new Date('2026-09-24T09:00:00Z'))
    provenMock.mockResolvedValue(true)
    signedInWith({ data: [year(2024), year(2025), year(2026)] })
    mockMark.mockResolvedValue(year(2025, { is_closed: true, closed_externally: true }) as never)
    const res = await press('fy-2025')
    expect(res.status).toBe(200)
    expect(provenMock).toHaveBeenCalledWith(expect.anything(), 'company-1', expect.objectContaining({ id: 'fy-2025' }))
    expect(mockMark).toHaveBeenCalledWith(expect.anything(), 'company-1', 'user-1', 'fy-2025')
  })

  it('leaves the latest ended year out when the proof could not be read', async () => {
    provenMock.mockRejectedValue(new Error('timeout'))
    signedInWith({ data: years }, { data: year(2026) })
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(await press('fy-2026'))
    expect(status).toBe(409)
    expect(body.error.code).toBe('FISCAL_PERIOD_CLOSE_EXTERNAL_NOT_EARLIER_YEAR')
    expect(mockMark).not.toHaveBeenCalled()
  })

  it('refuses the latest ended year, also when a later year exists, and closes nothing', async () => {
    signedInWith({ data: years }, { data: year(2026) })
    const { status, body } = await parseJsonResponse<{ error: { code: string; message: string } }>(await press('fy-2026'))
    expect(status).toBe(409)
    expect(body.error.code).toBe('FISCAL_PERIOD_CLOSE_EXTERNAL_NOT_EARLIER_YEAR')
    expect(body.error.message).toMatch(/visar inte att bokslutet är gjort/)
    expect(mockMark).not.toHaveBeenCalled()
  })

  it('keeps the year\'s own refusal when klarmarkera would refuse it anyway', async () => {
    signedInWith({ data: years }, { data: year(2027) })
    mockAssert.mockRejectedValueOnce(codedRefusal('FISCAL_PERIOD_CLOSE_EXTERNAL_NOT_ENDED', 'not ended'))
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(await press('fy-2027'))
    expect(status).toBe(409)
    expect(body.error.code).toBe('FISCAL_PERIOD_CLOSE_EXTERNAL_NOT_ENDED')
    expect(mockMark).not.toHaveBeenCalled()
  })

  it('answers 404 for a year of another company', async () => {
    signedInWith({ data: years }, { data: null })
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(await press('fy-other'))
    expect(status).toBe(404)
    expect(body.error.code).toBe('PERIOD_NOT_FOUND')
  })

  it('answers 400 for another value', async () => {
    const res = await POST(createMockRequest('/x', { method: 'POST', searchParams: { earlier_years: 'ja' } }), idParams)
    expect(res.status).toBe(400)
    expect(mockMark).not.toHaveBeenCalled()
  })

  it('the single-year Klarmarkera still closes the latest ended year', async () => {
    mockMark.mockResolvedValue(year(2026, { is_closed: true, closed_externally: true }) as never)
    const res = await POST(createMockRequest('/x', { method: 'POST' }), { params: Promise.resolve({ id: 'fy-2026' }) })
    expect(res.status).toBe(200)
    expect(mockMark).toHaveBeenCalledWith(expect.anything(), 'company-1', 'user-1', 'fy-2026')
  })
})
