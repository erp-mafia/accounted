/**
 * POST /api/salary/pay-input-reports/[id]/decision through the real
 * withRouteContext: 401, 403 for a viewer, 400 for a body without a
 * decision, 404 for a report outside the company or an id that is not one,
 * a register refusal passed on with its run, and the decision made as the
 * signed-in member.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextResponse } from 'next/server'
import { createMockRequest, createQueuedMockSupabase, parseJsonResponse } from '@/tests/helpers'

const { supabase, reset } = createQueuedMockSupabase()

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
vi.mock('@/lib/init', () => ({ ensureInitialized: vi.fn() }))
const service = { tag: 'service-client' }
vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => supabase),
  createServiceClient: vi.fn(() => service),
}))
const decideMock = vi.fn()
vi.mock('@/lib/salary/pay-input-reports', () => ({
  decidePayInputReport: (...args: unknown[]) => decideMock(...args),
}))

import { POST } from '../route'

const REPORT_ID = 'ffffffff-ffff-4fff-8fff-ffffffffffff'
const params = { params: Promise.resolve({ id: REPORT_ID }) } as never
const post = (body: unknown, id = REPORT_ID) =>
  createMockRequest(`/api/salary/pay-input-reports/${id}/decision`, { method: 'POST', body })

describe('POST /api/salary/pay-input-reports/[id]/decision', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    requireAuthMock.mockResolvedValue({ user: { id: 'user-1' }, supabase })
    requireWriteMock.mockResolvedValue({ ok: true })
  })

  it('returns 401 without a session', async () => {
    requireAuthMock.mockResolvedValue({
      user: null,
      supabase,
      error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    })
    expect((await POST(post({ decision: 'approve' }), params)).status).toBe(401)
  })

  it('returns 403 for a viewer and decides nothing', async () => {
    requireWriteMock.mockResolvedValue({
      ok: false,
      response: NextResponse.json({ error: 'Forbidden' }, { status: 403 }),
    })
    expect((await POST(post({ decision: 'approve' }), params)).status).toBe(403)
    expect(decideMock).not.toHaveBeenCalled()
  })

  it('returns 400 without a decision', async () => {
    expect((await POST(post({ decision: 'maybe' }), params)).status).toBe(400)
    expect(decideMock).not.toHaveBeenCalled()
  })

  it('returns 404 for an id that is not an id, and decides nothing', async () => {
    const response = await POST(post({ decision: 'approve' }, 'x'), { params: Promise.resolve({ id: 'x' }) } as never)
    expect(response.status).toBe(404)
    expect(decideMock).not.toHaveBeenCalled()
  })

  it('returns 404 for a report outside the company', async () => {
    decideMock.mockResolvedValue({ ok: false, code: 'EMPLOYEE_PAY_INPUT_REPORT_NOT_FOUND' })
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(
      await POST(post({ decision: 'reject' }), params),
    )
    expect(status).toBe(404)
    expect(body.error.code).toBe('EMPLOYEE_PAY_INPUT_REPORT_NOT_FOUND')
  })

  it('passes a register refusal on with the run that read the date', async () => {
    decideMock.mockResolvedValue({
      ok: false,
      code: 'SALARY_REGISTER_DATES_LOCKED_BY_RUN',
      details: { salary_run_id: 'run-1', locked_dates: ['2026-11-02'], period_year: 2026, period_month: 11 },
    })
    const { status, body } = await parseJsonResponse<{ error: { code: string; details?: { salary_run_id: string } } }>(
      await POST(post({ decision: 'approve' }), params),
    )
    expect(status).toBe(409)
    expect(body.error.code).toBe('SALARY_REGISTER_DATES_LOCKED_BY_RUN')
    expect(body.error.details?.salary_run_id).toBe('run-1')
  })

  it('approves as the signed-in member in the active company', async () => {
    decideMock.mockResolvedValue({ ok: true, data: { id: REPORT_ID, status: 'approved' } })
    const { status, body } = await parseJsonResponse<{ data: { status: string } }>(
      await POST(post({ decision: 'approve', note: 'Tack' }), params),
    )
    expect(status).toBe(200)
    expect(body.data).toEqual({ id: REPORT_ID, status: 'approved' })
    // The decision runs on the server client; the pay input on the member's session.
    expect(decideMock).toHaveBeenCalledWith(supabase, service, {
      companyId: 'company-1',
      reportId: REPORT_ID,
      decision: 'approve',
      userId: 'user-1',
      note: 'Tack',
    })
  })
})
