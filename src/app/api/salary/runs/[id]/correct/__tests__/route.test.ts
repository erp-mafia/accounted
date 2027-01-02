import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextResponse } from 'next/server'
import {
  createQueuedMockSupabase,
  createMockRequest,
  parseJsonResponse,
  createMockRouteParams,
} from '@/tests/helpers'

// The route is wrapped in withRouteContext. Auth/company/write are injected via
// mocks; the storno engine and payslip-link revocation are stubbed.
vi.mock('@/lib/init', () => ({ ensureInitialized: vi.fn() }))
vi.mock('@/lib/auth/require-auth', () => ({ requireAuth: vi.fn() }))
vi.mock('@/lib/company/context', () => ({
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
  requireCompanyId: vi.fn().mockResolvedValue('company-1'),
}))
vi.mock('@/lib/auth/require-write', () => ({
  requireWritePermission: vi.fn().mockResolvedValue({ ok: true }),
}))
vi.mock('@/lib/bookkeeping/engine', () => ({ reverseEntry: vi.fn() }))
vi.mock('@/lib/salary/payslips/links', () => ({ revokeLinksForRun: vi.fn() }))

import { POST } from '../route'
import { requireAuth } from '@/lib/auth/require-auth'
import { requireWritePermission } from '@/lib/auth/require-write'
import { reverseEntry } from '@/lib/bookkeeping/engine'
import { TargetPeriodLockedError } from '@/lib/bookkeeping/errors'
import { getErrorMessage } from '@/lib/errors/get-error-message'

const mockUser = { id: 'user-1', email: 'test@test.se' }

function authed() {
  const { supabase, enqueueMany } = createQueuedMockSupabase()
  vi.mocked(requireAuth).mockResolvedValue({
    user: mockUser as never,
    supabase: supabase as never,
    error: null,
  })
  return { supabase, enqueueMany }
}

describe('POST /api/salary/runs/[id]/correct', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(requireWritePermission).mockResolvedValue({ ok: true } as never)
  })

  it('returns 401 when not authenticated', async () => {
    vi.mocked(requireAuth).mockResolvedValue({
      user: null,
      supabase: null as never,
      error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    })
    const response = await POST(
      createMockRequest('/api/salary/runs/run-1/correct', { method: 'POST' }),
      createMockRouteParams({ id: 'run-1' }),
    )
    expect(response.status).toBe(401)
  })

  it('returns 403 for a viewer', async () => {
    authed()
    vi.mocked(requireWritePermission).mockResolvedValue({
      ok: false,
      response: NextResponse.json({ error: 'Forbidden' }, { status: 403 }),
    } as never)
    const response = await POST(
      createMockRequest('/api/salary/runs/run-1/correct', { method: 'POST' }),
      createMockRouteParams({ id: 'run-1' }),
    )
    expect(response.status).toBe(403)
  })

  it('creates a correction run for a booked original', async () => {
    const { enqueueMany } = authed()
    enqueueMany([
      // original booked run (no entry ids → no reversal loop)
      {
        data: {
          id: 'run-1',
          status: 'booked',
          period_year: 2026,
          period_month: 3,
          payment_date: '2026-03-25',
          voucher_series: 'A',
          salary_entry_id: null,
          avgifter_entry_id: null,
          vacation_entry_id: null,
          pension_entry_id: null,
        },
      },
      { data: null }, // update original → corrected
      { data: { id: 'corr-1', period_year: 2026, period_month: 3 } }, // insert correction run
      { data: [] }, // original employees (none to copy)
    ])

    const response = await POST(
      createMockRequest('/api/salary/runs/run-1/correct', { method: 'POST' }),
      createMockRouteParams({ id: 'run-1' }),
    )
    const { status, body } = await parseJsonResponse<{ data: { id: string }; reversed_entry_count: number }>(
      response,
    )

    expect(status).toBe(201)
    expect(body.data.id).toBe('corr-1')
    expect(body.reversed_entry_count).toBe(0)
  })

  it('points to the correction of a run somebody has corrected meanwhile, and names another run in the way', async () => {
    const corrected = { id: 'run-1', status: 'corrected', period_year: 2026, period_month: 3, payment_date: '2026-03-25', voucher_series: 'A' }
    const conflict = { data: null, error: { code: '23505', message: 'duplicate key' } }
    const refusal = async (...answers: Array<{ data: unknown; error?: unknown }>) => {
      authed().enqueueMany([{ data: corrected }, ...answers])
      const response = await POST(createMockRequest('/api/salary/runs/run-1/correct', { method: 'POST' }), createMockRouteParams({ id: 'run-1' }))
      return parseJsonResponse<{ error: unknown }>(response)
    }
    const alreadyCorrected = { status: 409, body: { error: { code: 'SALARY_RUN_ALREADY_CORRECTED' } } }
    expect(await refusal({ data: { id: 'corr-1' } })).toMatchObject(alreadyCorrected)
    // Made between the look and the insert.
    expect(await refusal({ data: null }, conflict, { data: { id: 'corr-1' } })).toMatchObject(alreadyCorrected)
    expect(await refusal({ data: null }, conflict, { data: null })).toMatchObject({ status: 409, body: { error: expect.stringContaining('Ta bort den först') } })
  })

  describe('stopped with verifikat of the run reversed', () => {
    const booked = {
      id: 'run-1', status: 'booked', period_year: 2026, period_month: 3, payment_date: '2026-03-25', voucher_series: 'A',
      salary_entry_id: 'je-1', avgifter_entry_id: 'je-2', vacation_entry_id: null, pension_entry_id: null,
    }
    const correct = async (...answers: Array<{ data: unknown; error?: unknown }>) => {
      authed().enqueueMany([{ data: booked }, ...answers])
      const response = await POST(createMockRequest('/api/salary/runs/run-1/correct', { method: 'POST' }), createMockRouteParams({ id: 'run-1' }))
      const { status, body } = await parseJsonResponse<{ error: unknown }>(response)
      // What the page shows, in each language.
      return { status, body, sv: getErrorMessage(body, { context: 'salary', statusCode: status }), en: getErrorMessage(body, { context: 'salary', statusCode: status, locale: 'en' }) }
    }

    it('says how many were reversed and that correcting again goes on from there', async () => {
      vi.mocked(reverseEntry).mockResolvedValueOnce({ id: 'storno-1' } as never).mockRejectedValueOnce(new TargetPeriodLockedError('2026-03-25', '2026-03-31'))

      const { status, body, sv, en } = await correct()

      expect(status).toBe(409)
      expect(body).toMatchObject({ error: { code: 'VOUCHER_POSTED_THEN_FAILED' } })
      expect(sv).toMatch(/^Korrigeringen avbröts när 1 av 2 verifikat hade vänts \(storno\): .*låst.* Korrigera den igen/)
      expect(en).toMatch(/^The correction stopped when 1 of 2 vouchers had been reversed .* Correct it again/)
    })

    it('says that the correction run is missing when it could not be created', async () => {
      vi.mocked(reverseEntry).mockResolvedValue({ id: 'storno' } as never)

      const { status, sv, en } = await correct({ data: null }, { data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } })

      expect(status).toBe(409)
      expect(sv).toMatch(/^Originalets verifikat är vända \(storno\), men rättelsekörningen skapades inte: .* Korrigera lönekörningen igen/)
      expect(en).toMatch(/^The run's vouchers are reversed .* Correct the salary run again/)
    })
  })

  it('rejects correcting a run that is not booked', async () => {
    const { enqueueMany } = authed()
    enqueueMany([{ data: null, error: { message: 'no rows' } }]) // status filter excludes it

    const response = await POST(
      createMockRequest('/api/salary/runs/run-1/correct', { method: 'POST' }),
      createMockRouteParams({ id: 'run-1' }),
    )
    const { status, body } = await parseJsonResponse<{ error: string }>(response)

    expect(status).toBe(400)
    expect(body.error).toContain('bokförda')
  })
})
