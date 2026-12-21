import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextResponse } from 'next/server'
import {
  createQueuedMockSupabase,
  createMockRequest,
  parseJsonResponse,
  createMockRouteParams,
} from '@/tests/helpers'

// The route is wrapped in withRouteContext (auth via requireAuth, company via
// getActiveCompanyId, write gate via requireWritePermission) - mock those.
vi.mock('@/lib/init', () => ({ ensureInitialized: vi.fn() }))
vi.mock('@/lib/auth/require-auth', () => ({ requireAuth: vi.fn() }))
vi.mock('@/lib/company/context', () => ({
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
}))
vi.mock('@/lib/auth/require-write', () => ({
  requireWritePermission: vi.fn().mockResolvedValue({ ok: true }),
}))
vi.mock('@/lib/events', () => ({ eventBus: { emit: vi.fn().mockResolvedValue(undefined) } }))

import { POST } from '../route'
import { requireAuth } from '@/lib/auth/require-auth'
import { eventBus } from '@/lib/events'

const RUN = '7d3c2a1e-5b4f-4c6d-9e8f-0a1b2c3d4e5f'
const CLAIM = 'c1a1c1a1-0000-4000-8000-000000000001'
const mockUser = { id: 'user-1', email: 'test@test.se' }

function authed(supabase: unknown) {
  vi.mocked(requireAuth).mockResolvedValue({
    user: mockUser as never,
    supabase: supabase as never,
    error: null,
  })
}

const paidRun = {
  id: RUN,
  status: 'paid',
  is_correction: false,
  agi_submitted_at: null,
  paid_at: '2026-12-20T10:00:00Z',
  salary_entry_id: null,
  avgifter_entry_id: null,
  vacation_entry_id: null,
  pension_entry_id: null,
}

/** The reads before the claim: the run, then its AGI declarations (none). */
const beforeClaim = [{ data: paidRun }, { data: [] }]
const RELEASE = [{ booking_claim_id: null, booking_claimed_at: null }]

async function post(id = RUN) {
  const request = createMockRequest(`/api/salary/runs/${id}/unmark-paid`, { method: 'POST' })
  const response = await POST(request, createMockRouteParams({ id }))
  return parseJsonResponse<{ data?: Record<string, unknown>; error?: { code: string; message: string } }>(response)
}

describe('POST /api/salary/runs/[id]/unmark-paid', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('returns 401 when not authenticated', async () => {
    vi.mocked(requireAuth).mockResolvedValue({
      user: null as never,
      supabase: {} as never,
      error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    })

    const { status } = await post()

    expect(status).toBe(401)
  })

  it('returns 404 for an id that is not a uuid, before any read', async () => {
    const { supabase, findCall } = createQueuedMockSupabase()
    authed(supabase)

    const { status, body } = await post('not-a-run')

    expect(status).toBe(404)
    expect(body.error?.code).toBe('SALARY_RUN_NOT_FOUND')
    expect(findCall('salary_runs', 'select')).toBeUndefined()
  })

  it('returns 404 when the salary run is not found', async () => {
    const { supabase, enqueueMany, findCall } = createQueuedMockSupabase()
    authed(supabase)
    enqueueMany([{ data: null }]) // salary_runs lookup

    const { status, body } = await post()

    expect(status).toBe(404)
    expect(body.error?.code).toBe('SALARY_RUN_NOT_FOUND')
    expect(findCall('salary_runs', 'update')).toBeUndefined()
  })

  it('returns 400 when the run is not paid', async () => {
    const { supabase, enqueueMany, findCall } = createQueuedMockSupabase()
    authed(supabase)
    enqueueMany([{ data: { ...paidRun, status: 'booked' } }])

    const { status, body } = await post()

    expect(status).toBe(400)
    expect(body.error?.code).toBe('SALARY_RUN_UNMARK_PAID_NOT_PAID')
    expect(body.error?.message).toContain('betald')
    expect(findCall('salary_runs', 'update')).toBeUndefined()
  })

  it('refuses a run that points at a verifikat of its own', async () => {
    const { supabase, enqueueMany, findCall } = createQueuedMockSupabase()
    authed(supabase)
    enqueueMany([{ data: { ...paidRun, salary_entry_id: 'je-1' } }])

    const { status, body } = await post()

    expect(status).toBe(409)
    expect(body.error?.code).toBe('SALARY_RUN_UNMARK_PAID_BOOKED')
    expect(supabase.rpc).not.toHaveBeenCalled()
    expect(findCall('salary_runs', 'update')).toBeUndefined()
  })

  it('refuses a run whose AGI Skatteverket has, before it takes the run', async () => {
    const { supabase, enqueueMany, findCall } = createQueuedMockSupabase()
    authed(supabase)
    enqueueMany([
      { data: paidRun },
      { data: [{ id: 'agi-1', status: 'submitted' }] }, // agi_declarations
    ])

    const { status, body } = await post()

    expect(status).toBe(409)
    expect(body.error?.code).toBe('SALARY_RUN_UNMARK_PAID_AGI_FILED')
    expect(supabase.rpc).not.toHaveBeenCalled()
    expect(findCall('salary_runs', 'update')).toBeUndefined()
  })

  it('refuses a run that a live booking holds', async () => {
    const { supabase, enqueueMany, findCall } = createQueuedMockSupabase()
    authed(supabase)
    enqueueMany([
      ...beforeClaim,
      { data: null },               // claim_salary_run_booking: held by another call
      { data: { status: 'paid' } }, // claimSalaryRunBooking reads why
    ])

    const { status, body } = await post()

    expect(status).toBe(409)
    expect(body.error?.code).toBe('SALARY_RUN_UNMARK_PAID_BOOKED')
    expect(findCall('salary_runs', 'update')).toBeUndefined()
  })

  // An interrupted booking leaves the run paid with posted vouchers and no
  // entry id on the run: the ledger itself is read, under the claim.
  it('refuses a paid run with a posted voucher left by an interrupted booking, and hands back the claim', async () => {
    const { supabase, enqueueMany, findCalls } = createQueuedMockSupabase()
    authed(supabase)
    enqueueMany([
      ...beforeClaim,
      { data: CLAIM },             // claim_salary_run_booking
      { data: [{ id: 'je-1' }] },  // journal_entries: a posted voucher of the run
      { data: null },              // release of the claim
    ])

    const { status, body } = await post()

    expect(status).toBe(409)
    expect(body.error?.code).toBe('SALARY_RUN_UNMARK_PAID_BOOKED')
    // The only write is the release, filtered on this call's own token.
    expect(findCalls('salary_runs', 'update')).toEqual([RELEASE])
    expect(findCalls('salary_runs', 'eq')).toContainEqual(['booking_claim_id', CLAIM])
  })

  it('refuses and writes nothing but the release when the ledger read fails', async () => {
    const { supabase, enqueueMany, findCalls } = createQueuedMockSupabase()
    authed(supabase)
    enqueueMany([
      ...beforeClaim,
      { data: CLAIM },
      { data: null, error: { code: '57014', message: 'statement timeout' } },
      { data: null },
    ])

    const { status } = await post()

    // A statement timeout is answered as a retryable 503.
    expect(status).toBe(503)
    expect(findCalls('salary_runs', 'update')).toEqual([RELEASE])
  })

  it('refuses a run with a bank payment approved, at the bank or executed', async () => {
    const { supabase, enqueueMany, findCalls } = createQueuedMockSupabase()
    authed(supabase)
    enqueueMany([
      ...beforeClaim,
      { data: CLAIM },
      { data: [] },                // journal_entries: none
      { data: [{ id: 'po-1' }] },  // payment_orders: one live
      { data: null },              // release of the claim
    ])

    const { status, body } = await post()

    expect(status).toBe(409)
    expect(body.error?.code).toBe('SALARY_RUN_UNMARK_PAID_BANK_PAYMENT')
    // The live states, never a draft or a cancelled one.
    const inArgs = findCalls('payment_orders', 'in')[0]
    expect(inArgs?.[0]).toBe('status')
    expect(inArgs?.[1]).toEqual(
      expect.arrayContaining(['approved', 'submitted', 'awaiting_signature', 'awaiting_second_signer', 'accepted', 'executed']),
    )
    expect(inArgs?.[1]).not.toContain('draft')
    expect(findCalls('salary_runs', 'update')).toEqual([RELEASE])
  })

  it('moves a paid run that nothing has booked back to approved, under its claim, and logs who did it', async () => {
    const { supabase, enqueueMany, findCall, findCalls } = createQueuedMockSupabase()
    authed(supabase)
    enqueueMany([
      ...beforeClaim,
      { data: CLAIM },                                         // claim_salary_run_booking
      { data: [] },                                            // journal_entries: none
      { data: [] },                                            // payment_orders: none live
      { data: { id: RUN, status: 'approved', paid_at: null } }, // salary_runs update
    ])

    const { status, body } = await post()

    expect(status).toBe(200)
    expect(body.data).toMatchObject({ id: RUN, status: 'approved', paid_at: null })
    expect(supabase.rpc).toHaveBeenCalledWith('claim_salary_run_booking', { p_company_id: 'company-1', p_salary_run_id: RUN })
    expect(findCall('salary_runs', 'update')?.[0]).toEqual({
      status: 'approved',
      paid_at: null,
      booking_claim_id: null,
      booking_claimed_at: null,
    })
    // The update lands only on a run still paid and held by this call's claim.
    const eqs = findCalls('salary_runs', 'eq')
    expect(eqs).toContainEqual(['status', 'paid'])
    expect(eqs).toContainEqual(['booking_claim_id', CLAIM])
    // ...and whose AGI was not filed since the read: the claim does not hold a filing.
    expect(findCalls('salary_runs', 'is')).toContainEqual(['agi_submitted_at', null])
    expect(eventBus.emit).toHaveBeenCalledWith({
      type: 'salary_run.paid_mark_reverted',
      payload: {
        salaryRunId: RUN,
        revertedBy: 'user-1',
        markedPaidAt: '2026-12-20T10:00:00Z',
        userId: 'user-1',
        companyId: 'company-1',
      },
    })
  })

  it('returns 409 SALARY_RUN_STATUS_CHANGED when the claim was lost before the update', async () => {
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    authed(supabase)
    enqueueMany([
      ...beforeClaim,
      { data: CLAIM },
      { data: [] },
      { data: [] },
      { data: null, error: { code: 'PGRST116', message: 'no rows' } }, // update matched nothing
      { data: null },                                                  // release (a no-op)
    ])

    const { status, body } = await post()

    expect(status).toBe(409)
    expect(body.error?.code).toBe('SALARY_RUN_STATUS_CHANGED')
    expect(eventBus.emit).not.toHaveBeenCalled()
  })
})
