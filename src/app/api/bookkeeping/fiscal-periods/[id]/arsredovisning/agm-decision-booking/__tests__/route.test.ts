import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextResponse } from 'next/server'
import { createMockRequest, createMockRouteParams, createQueuedMockSupabase, parseJsonResponse } from '@/tests/helpers'

// Route path ids are uuids: the route answers its 404 to anything else before it reads.
const PERIOD_1 = '967b285e-2dcb-5661-91f6-68a799845858'

const requireAuthMock = vi.fn()
vi.mock('@/lib/auth/require-auth', () => ({
  requireAuth: (...args: unknown[]) => requireAuthMock(...args),
}))
vi.mock('@/lib/company/context', () => ({
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
}))
vi.mock('@/lib/bokslut/arsredovisning/agm-decision-booking', () => ({ agmDecisionBooking: vi.fn() }))

import { agmDecisionBooking } from '@/lib/bokslut/arsredovisning/agm-decision-booking'
import { GET } from '../route'

function get(id = PERIOD_1) {
  return GET(
    createMockRequest(`/api/bookkeeping/fiscal-periods/${id}/arsredovisning/agm-decision-booking`),
    createMockRouteParams({ id }),
  )
}

function signedIn(period: { data?: unknown; error?: unknown }) {
  const { supabase, enqueue } = createQueuedMockSupabase()
  enqueue(period)
  requireAuthMock.mockResolvedValue({ user: { id: 'user-1' }, supabase, error: null })
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('GET /api/bookkeeping/fiscal-periods/:id/arsredovisning/agm-decision-booking', () => {
  it('answers 401 when not signed in', async () => {
    requireAuthMock.mockResolvedValue({
      user: null,
      supabase: {},
      error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    })
    expect((await get()).status).toBe(401)
    expect(agmDecisionBooking).not.toHaveBeenCalled()
  })

  it('answers 404 for a period id that is no uuid and for a period the company does not have', async () => {
    signedIn({ data: null })
    expect((await get('not-a-period')).status).toBe(404)
    expect((await get()).status).toBe(404)
    expect(agmDecisionBooking).not.toHaveBeenCalled()
  })

  it('answers the status for a period of the company', async () => {
    signedIn({ data: { id: PERIOD_1 } })
    const booking = { status: 'booked' as const, from_account: '2098', retained_account: '2091', dividend_booked: true }
    vi.mocked(agmDecisionBooking).mockResolvedValue(booking)

    const { status, body } = await parseJsonResponse<{ data: unknown }>(await get())

    expect(status).toBe(200)
    expect(body.data).toEqual(booking)
    expect(agmDecisionBooking).toHaveBeenCalledWith(expect.anything(), 'company-1', PERIOD_1)
  })

  it('answers an error, not a 404, when the period could not be read', async () => {
    signedIn({ error: { message: 'timeout', code: '57014' } })
    expect((await get()).status).toBeGreaterThanOrEqual(500)
  })
})
