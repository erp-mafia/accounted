import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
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
// What the books say about the years (closed-in-previous-system.ts, tested there).
const provenMock = vi.fn()
const ownResultMock = vi.fn()
vi.mock('@/lib/onboarding/closed-in-previous-system', () => ({
  closedInPreviousSystem: (...args: unknown[]) => provenMock(...args),
  yearsWithOwnResult: (...args: unknown[]) => ownResultMock(...args),
}))

// The fetch of the previous program's underlag (lib/providers/underlag-fetch.ts, tested there).
const underlagFetchMock = vi.fn()
vi.mock('@/lib/providers/underlag-fetch', () => ({
  readUnderlagFetch: (...args: unknown[]) => underlagFetchMock(...args),
}))

import { GET } from '../route'

const year = (n: number) => ({
  id: `fy-${n}`,
  name: `Räkenskapsår ${n}`,
  period_start: `${n}-01-01`,
  period_end: `${n}-12-31`,
  is_closed: false,
  closed_externally: false,
  locked_at: null,
})

async function ask(result: { data?: unknown; error?: unknown }) {
  const { supabase, enqueue } = createQueuedMockSupabase()
  enqueue(result)
  requireAuthMock.mockResolvedValue({ user: { id: 'user-1' }, supabase, error: null })
  return parseJsonResponse<{ data?: { fiscal_period_ids: string[]; underlag_fetch: unknown }; error?: { code: string } }>(
    await GET(createMockRequest('/x'), { params: Promise.resolve({}) }),
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-09-24T09:00:00Z'))
  provenMock.mockResolvedValue(false)
  ownResultMock.mockResolvedValue(new Set())
  underlagFetchMock.mockResolvedValue(null)
})
afterEach(() => {
  vi.useRealTimers()
})

describe('GET /api/bookkeeping/fiscal-periods/closable-earlier-years', () => {
  const years = [year(2026), year(2025), year(2024), year(2023)]

  it('returns 401 when not authenticated', async () => {
    requireAuthMock.mockResolvedValue({
      user: null,
      supabase: {},
      error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    })
    expect((await GET(createMockRequest('/x'), { params: Promise.resolve({}) })).status).toBe(401)
  })

  it('offers imported years, and the latest ended one only on proof, oldest first', async () => {
    expect((await ask({ data: years })).body.data?.fiscal_period_ids).toEqual(['fy-2023', 'fy-2024'])
    provenMock.mockResolvedValue(true)
    expect((await ask({ data: years })).body.data?.fiscal_period_ids).toEqual(['fy-2023', 'fy-2024', 'fy-2025'])
    // One question over the earlier years, not one per year.
    expect(ownResultMock).toHaveBeenCalledTimes(2)
    expect(ownResultMock).toHaveBeenCalledWith(expect.anything(), 'company-1', ['fy-2023', 'fy-2024'])
  })

  it('leaves out an earlier year with a result booked here', async () => {
    ownResultMock.mockResolvedValue(new Set(['fy-2024']))
    expect((await ask({ data: years })).body.data?.fiscal_period_ids).toEqual(['fy-2023'])
  })

  it('leaves the latest ended year out when its proof could not be read', async () => {
    provenMock.mockRejectedValue(new Error('timeout'))
    expect((await ask({ data: years })).body.data?.fiscal_period_ids).toEqual(['fy-2023', 'fy-2024'])
  })

  it('never answers the running 2026 in January 2027 with bookings made here', async () => {
    vi.setSystemTime(new Date('2027-01-15T09:00:00Z'))
    const { body } = await ask({ data: [year(2026), year(2027)] })
    expect(body.data?.fiscal_period_ids).toEqual([])
    expect(provenMock).toHaveBeenCalledWith(expect.anything(), 'company-1', expect.objectContaining({ id: 'fy-2026' }))
  })

  it('answers a failed read as the failure it is, offering nothing', async () => {
    ownResultMock.mockRejectedValue(new Error('timeout'))
    const { status, body } = await ask({ data: years })
    expect(status).toBe(503)
    expect(body.data).toBeUndefined()
  })

  // The years stay in the answer: the offer says why they wait, and how far the fetch has come.
  it('answers the fetch of the previous program\'s underlag beside the years, null when there is none', async () => {
    expect((await ask({ data: years })).body.data?.underlag_fetch).toBeNull()

    const fetch = { state: 'running', provider: 'fortnox', providerName: 'Fortnox', scanned: 4120, total: 6916 }
    underlagFetchMock.mockResolvedValue(fetch)
    expect((await ask({ data: years })).body.data).toEqual({ fiscal_period_ids: ['fy-2023', 'fy-2024'], underlag_fetch: fetch })
    expect(underlagFetchMock).toHaveBeenCalledWith(expect.anything(), 'company-1')
  })

  it('offers nothing when the fetch could not be read', async () => {
    underlagFetchMock.mockRejectedValue(Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' }))
    const { status, body } = await ask({ data: years })
    expect(status).toBe(503)
    expect(body.data).toBeUndefined()
  })
})
