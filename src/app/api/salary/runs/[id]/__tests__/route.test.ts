import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextResponse } from 'next/server'
import {
  createQueuedMockSupabase,
  createMockRequest,
  parseJsonResponse,
  createMockRouteParams,
} from '@/tests/helpers'
import { PAYSLIP_SEND_UNCONFIRMED } from '@/lib/salary/payslips/delivery-status'

// Route path ids are uuids: the route answers its 404 to anything else before it reads.
const RUN_1 = 'ebdc9458-7643-58fb-bdd9-6b0e8334baa0'
const RUN_2 = 'd211a30e-75ab-58d3-a8a2-58f40b10f871'

// ── Mocks ────────────────────────────────────────────────────
// The route is wrapped in withRouteContext, which resolves auth via
// requireAuth() (the only path that enforces MFA/AAL2 on hosted) and the active
// company via getActiveCompanyId(). Mock those, not createClient/getUser.

vi.mock('@/lib/init', () => ({
  ensureInitialized: vi.fn(),
}))

vi.mock('@/lib/auth/require-auth', () => ({
  requireAuth: vi.fn(),
}))

vi.mock('@/lib/company/context', () => ({
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
}))

vi.mock('@/lib/auth/require-write', () => ({
  requireWritePermission: vi.fn().mockResolvedValue({ ok: true }),
}))

import { DELETE, GET, PATCH } from '../route'
import { requireAuth } from '@/lib/auth/require-auth'
import { encryptPersonnummer } from '@/lib/salary/personnummer'
import { invalidateRunCalculation } from '@/lib/salary/invalidate-calculation'

// The step every input write takes has its own suite (invalidate-calculation.test.ts).
vi.mock('@/lib/salary/invalidate-calculation', async (original) => ({
  ...(await original<typeof import('@/lib/salary/invalidate-calculation')>()),
  invalidateRunCalculation: vi.fn(async () => null),
  invalidateRunCalculationAgain: vi.fn(async () => undefined),
}))

// ── Test data ────────────────────────────────────────────────

const mockUser = { id: 'user-1', email: 'test@test.se' }

// ── Tests ────────────────────────────────────────────────────

describe('DELETE /api/salary/runs/[id]', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('returns 401 when not authenticated', async () => {
    vi.mocked(requireAuth).mockResolvedValue({
      user: null as never,
      supabase: {} as never,
      error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    })

    const request = createMockRequest(`/api/salary/runs/${RUN_1}`, { method: 'DELETE' })
    const response = await DELETE(request, createMockRouteParams({ id: RUN_1 }))
    const { status, body } = await parseJsonResponse(response)

    expect(status).toBe(401)
    expect(body).toEqual({ error: 'Unauthorized' })
  })

  it('returns 404 when salary run not found', async () => {
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    vi.mocked(requireAuth).mockResolvedValue({
      user: mockUser as never,
      supabase: supabase as never,
      error: null,
    })

    enqueueMany([
      { data: null }, // salary_runs lookup: no row
    ])

    const request = createMockRequest(`/api/salary/runs/${RUN_1}`, { method: 'DELETE' })
    const response = await DELETE(request, createMockRouteParams({ id: RUN_1 }))
    const { status, body } = await parseJsonResponse<{ error: string }>(response)

    expect(status).toBe(404)
    expect(body.error).toContain('hittades inte')
  })

  it('returns 400 when the run is not a draft (booked must be storno-reversed)', async () => {
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    vi.mocked(requireAuth).mockResolvedValue({
      user: mockUser as never,
      supabase: supabase as never,
      error: null,
    })

    enqueueMany([
      { data: { id: RUN_1, status: 'booked' } }, // salary_runs lookup
    ])

    const request = createMockRequest(`/api/salary/runs/${RUN_1}`, { method: 'DELETE' })
    const response = await DELETE(request, createMockRouteParams({ id: RUN_1 }))
    const { status, body } = await parseJsonResponse<{ error: string }>(response)

    expect(status).toBe(400)
    expect(body.error).toContain('utkast')
  })

  it('refuses when the run left draft between the check and the delete (status lock)', async () => {
    const { supabase, enqueueMany, findCalls } = createQueuedMockSupabase()
    vi.mocked(requireAuth).mockResolvedValue({
      user: mockUser as never,
      supabase: supabase as never,
      error: null,
    })

    enqueueMany([
      { data: { id: RUN_1, status: 'draft' } }, // salary_runs lookup sees a draft
      { data: null, count: 0 },                    // the locked delete matches no row
    ])

    const request = createMockRequest(`/api/salary/runs/${RUN_1}`, { method: 'DELETE' })
    const response = await DELETE(request, createMockRouteParams({ id: RUN_1 }))
    const { status, body } = await parseJsonResponse<{ error: string }>(response)

    expect(status).toBe(400)
    expect(body.error).toContain('utkast')
    // The write itself is locked to a draft with no posted verifikat.
    expect(findCalls('salary_runs', 'eq')).toContainEqual(['status', 'draft'])
    expect(findCalls('salary_runs', 'is')).toEqual([
      ['salary_entry_id', null],
      ['avgifter_entry_id', null],
      ['vacation_entry_id', null],
    ])
  })

  it.each([
    {
      held: 'late days carried to it',
      constraint: 'salary_absence_days_carried_to_run_fkey',
      table: 'salary_absence_days',
      code: 'SALARY_RUN_DELETE_BLOCKED_BY_LATE_DAYS',
      sentence: 'sent kända dagar',
    },
    {
      held: 'a payment that was sent to the bank',
      constraint: 'fk_payment_orders_salary_run',
      table: 'payment_orders',
      code: 'SALARY_RUN_DELETE_BLOCKED_BY_BANK_PAYMENT',
      sentence: 'en bankbetalning för den har lagts upp för signering eller skickats till banken',
    },
  ])('answers 409 with the registry code when a draft is held by $held', async ({ constraint, table, code, sentence }) => {
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    vi.mocked(requireAuth).mockResolvedValue({
      user: mockUser as never,
      supabase: supabase as never,
      error: null,
    })

    enqueueMany([
      { data: { id: RUN_1, status: 'draft' } }, // salary_runs lookup
      {
        data: null,
        error: {
          code: '23503',
          message: `update or delete on table "salary_runs" violates foreign key constraint "${constraint}" on table "${table}"`,
          details: null,
          hint: null,
        },
      },
    ])

    const request = createMockRequest(`/api/salary/runs/${RUN_1}`, { method: 'DELETE' })
    const response = await DELETE(request, createMockRouteParams({ id: RUN_1 }))
    const { status, body } = await parseJsonResponse<{ error: { code: string; message: string; details: Record<string, unknown> } }>(response)

    expect(status).toBe(409)
    expect(body.error.code).toBe(code)
    expect(body.error.message).toContain(sentence)
    expect(body.error.details).toMatchObject({ salary_run_id: RUN_1, referenced_by: table })
  })

  it('still answers 500 for a database failure that is not a refused delete', async () => {
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    vi.mocked(requireAuth).mockResolvedValue({
      user: mockUser as never,
      supabase: supabase as never,
      error: null,
    })

    enqueueMany([
      { data: { id: RUN_1, status: 'draft' } }, // salary_runs lookup
      { data: null, error: { code: '57014', message: 'canceling statement due to statement timeout', details: null, hint: null } },
    ])

    const request = createMockRequest(`/api/salary/runs/${RUN_1}`, { method: 'DELETE' })
    const response = await DELETE(request, createMockRouteParams({ id: RUN_1 }))

    expect(response.status).toBe(500)
  })

  it('deletes a draft run and returns success', async () => {
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    vi.mocked(requireAuth).mockResolvedValue({
      user: mockUser as never,
      supabase: supabase as never,
      error: null,
    })

    enqueueMany([
      { data: { id: RUN_1, status: 'draft' } }, // salary_runs lookup
      { data: null, count: 1 },                    // salary_runs delete (cascade handles children)
    ])

    const request = createMockRequest(`/api/salary/runs/${RUN_1}`, { method: 'DELETE' })
    const response = await DELETE(request, createMockRouteParams({ id: RUN_1 }))
    const { status, body } = await parseJsonResponse<{ data: { id: string; deleted: boolean } }>(response)

    expect(status).toBe(200)
    expect(body.data).toEqual({ id: RUN_1, deleted: true })
  })
})

// ── PATCH (draft-only header edit) ───────────────────────────────────────────

describe('PATCH /api/salary/runs/[id]', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  function authorize(supabase: unknown) {
    vi.mocked(requireAuth).mockResolvedValue({
      user: mockUser as never,
      supabase: supabase as never,
      error: null,
    })
  }

  const DRAFT_RUN = {
    id: RUN_1,
    status: 'draft',
    payment_date: '2026-07-25',
    period_year: 2026,
    period_month: 7,
  }

  it('returns 400 when the run is not a draft', async () => {
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    authorize(supabase)

    enqueueMany([
      { data: { ...DRAFT_RUN, status: 'review' } }, // lookup
    ])

    const request = createMockRequest(`/api/salary/runs/${RUN_1}`, {
      method: 'PATCH',
      body: { payment_date: '2026-07-23' },
    })
    const response = await PATCH(request, createMockRouteParams({ id: RUN_1 }))
    const { status, body } = await parseJsonResponse<{ error: { code: string; message: string } }>(response)

    expect(status).toBe(400)
    // The code the v1 PATCH and the MCP update tool answer for the same run
    // (lib/salary/update-run.ts).
    expect(body.error.code).toBe('SALARY_RUN_PATCH_NOT_DRAFT')
    expect(body.error.message).toContain('utkast')
  })

  it('answers 404 SALARY_RUN_NOT_FOUND for a run outside the company', async () => {
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    authorize(supabase)
    enqueueMany([{ data: null }])

    const request = createMockRequest(`/api/salary/runs/${RUN_1}`, {
      method: 'PATCH',
      body: { notes: 'x' },
    })
    const response = await PATCH(request, createMockRouteParams({ id: RUN_1 }))
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(response)

    expect(status).toBe(404)
    expect(body.error.code).toBe('SALARY_RUN_NOT_FOUND')
  })

  it('answers a body naming none of the three fields with the run unchanged, writing nothing', async () => {
    const { supabase, enqueueMany, findCall } = createQueuedMockSupabase()
    authorize(supabase)
    enqueueMany([{ data: DRAFT_RUN }])

    const request = createMockRequest(`/api/salary/runs/${RUN_1}`, {
      method: 'PATCH',
      body: { status: 'booked' },
    })
    const response = await PATCH(request, createMockRouteParams({ id: RUN_1 }))
    const { status, body } = await parseJsonResponse<{ data: { status: string } }>(response)

    expect(status).toBe(200)
    expect(body.data.status).toBe('draft')
    expect(findCall('salary_runs', 'update')).toBeUndefined()
  })

  it('updates payment_date on a draft and clears roster calculation_breakdown', async () => {
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    authorize(supabase)

    enqueueMany([
      { data: DRAFT_RUN }, // lookup
      { data: { ...DRAFT_RUN, payment_date: '2026-07-23' } }, // update
    ])

    const request = createMockRequest(`/api/salary/runs/${RUN_1}`, {
      method: 'PATCH',
      body: { payment_date: '2026-07-23' },
    })
    const response = await PATCH(request, createMockRouteParams({ id: RUN_1 }))
    const { status, body } = await parseJsonResponse<{ data: { payment_date: string } }>(response)

    expect(status).toBe(200)
    expect(body.data.payment_date).toBe('2026-07-23')
    // The new date invalidates any existing calculation: skatteavdrag and the
    // AGI redovisningsperiod follow the payment month, and the book preflights
    // refuse roster rows without a breakdown until a recalculation runs.
    expect(invalidateRunCalculation).toHaveBeenCalledWith(supabase, expect.anything(), { salaryRunId: RUN_1 })
  })

  it('does not clear calculations when only notes change', async () => {
    const { supabase, enqueueMany, findCall } = createQueuedMockSupabase()
    authorize(supabase)

    enqueueMany([
      { data: DRAFT_RUN }, // lookup
      { data: { ...DRAFT_RUN, notes: 'Julbonus' } }, // update
    ])

    const request = createMockRequest(`/api/salary/runs/${RUN_1}`, {
      method: 'PATCH',
      body: { notes: 'Julbonus' },
    })
    const response = await PATCH(request, createMockRouteParams({ id: RUN_1 }))
    const { status } = await parseJsonResponse(response)

    expect(status).toBe(200)
    expect(findCall('salary_run_employees', 'update')).toBeUndefined()
  })

  it('accepts a payment_date in the month after the period (lön i efterskott, #2191)', async () => {
    // The AGI redovisningsperiod follows payment_date, so a July run paid in
    // August is legal: it is declared for August.
    const { supabase, enqueueMany, findCall } = createQueuedMockSupabase()
    authorize(supabase)

    enqueueMany([
      { data: DRAFT_RUN }, // lookup: period 2026-07, paid 2026-07-25
      { data: { ...DRAFT_RUN, payment_date: '2026-08-25' } }, // update
    ])

    const request = createMockRequest(`/api/salary/runs/${RUN_1}`, {
      method: 'PATCH',
      body: { payment_date: '2026-08-25' },
    })
    const response = await PATCH(request, createMockRouteParams({ id: RUN_1 }))
    const { status } = await parseJsonResponse(response)

    expect(status).toBe(200)
    expect(findCall('salary_runs', 'update')).toEqual([
      expect.objectContaining({ payment_date: '2026-08-25' }),
    ])
  })

  it('still day-adjusts a run whose date already sits outside the period', async () => {
    const { supabase, enqueueMany, findCall } = createQueuedMockSupabase()
    authorize(supabase)

    enqueueMany([
      { data: { ...DRAFT_RUN, payment_date: '2026-08-05' } }, // period 2026-07, paid in August
      { data: { ...DRAFT_RUN, payment_date: '2026-08-07' } }, // update
    ])

    const request = createMockRequest(`/api/salary/runs/${RUN_1}`, {
      method: 'PATCH',
      body: { payment_date: '2026-08-07' },
    })
    const response = await PATCH(request, createMockRouteParams({ id: RUN_1 }))
    const { status } = await parseJsonResponse(response)

    expect(status).toBe(200)
    expect(findCall('salary_runs', 'update')).toEqual([expect.objectContaining({ payment_date: '2026-08-07' })])
  })

  it('rejects an invalid voucher_series value', async () => {
    const { supabase, enqueueMany, findCall } = createQueuedMockSupabase()
    authorize(supabase)

    enqueueMany([
      { data: DRAFT_RUN }, // lookup
    ])

    const request = createMockRequest(`/api/salary/runs/${RUN_1}`, {
      method: 'PATCH',
      body: { voucher_series: 'AB' },
    })
    const response = await PATCH(request, createMockRouteParams({ id: RUN_1 }))
    const { status, body } = await parseJsonResponse<{ error: { code: string; message: string } }>(response)

    expect(status).toBe(400)
    expect(body.error.code).toBe('VALIDATION_ERROR')
    expect(body.error.message).toBe('Verifikationsserie måste vara en bokstav A-Z')
    expect(findCall('salary_runs', 'update')).toBeUndefined()
  })

  it('returns 400 when the run advances past draft between fetch and update (race)', async () => {
    const { supabase, enqueueMany, findCall } = createQueuedMockSupabase()
    authorize(supabase)

    enqueueMany([
      { data: DRAFT_RUN }, // lookup still sees draft
      { data: null }, // status-locked update matches no row
    ])

    const request = createMockRequest(`/api/salary/runs/${RUN_1}`, {
      method: 'PATCH',
      body: { payment_date: '2026-07-23' },
    })
    const response = await PATCH(request, createMockRouteParams({ id: RUN_1 }))
    const { status, body } = await parseJsonResponse<{ error: { code: string; message: string } }>(response)

    expect(status).toBe(400)
    expect(body.error.code).toBe('SALARY_RUN_PATCH_NOT_DRAFT')
    expect(body.error.message).toContain('utkast')
    // The clear must not run when the locked update matched nothing.
    expect(findCall('salary_run_employees', 'update')).toBeUndefined()
  })
})

// ── GET detail additions (previous_run, corrected_by_run_id, deliveries) ────
//
// GET consumes queue entries in from() order. The run loads first; the rest
// fire together in a Promise.all, so their from() calls resolve in this order:
//   1 run, 2 employees, 3 settings (arbetsgivare), 4 previous-run lookup,
//   [corrected_by lookup when status is 'corrected'], deliveries,
//   [previous-run employees when found - nested after the lookup's await, so
//   it lands last].

const GET_RUN = {
  id: RUN_2,
  company_id: 'company-1',
  status: 'draft',
  period_year: 2026,
  period_month: 7,
  payment_date: '2026-07-25',
}

describe('GET /api/salary/runs/[id] — additive detail fields', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  function authed(supabase: unknown) {
    vi.mocked(requireAuth).mockResolvedValue({
      user: mockUser as never,
      supabase: supabase as never,
      error: null,
    })
  }

  it('returns previous_run with effective (override-coalesced) values', async () => {
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    authed(supabase)

    enqueueMany([
      { data: GET_RUN },
      { data: [] }, // employees in this run
      { data: { org_number: '5566778899', entity_type: 'aktiebolag' } },
      { data: { id: RUN_1, period_year: 2026, period_month: 6 } }, // previous-run lookup
      { data: [] }, // deliveries
      {
        // previous-run employees - nested after the lookup's await, resolves last
        data: [
          {
            employee_id: 'emp-1',
            gross_salary: 35000,
            tax_withheld: 8000,
            tax_withheld_override: 7000,
            net_salary: 27000,
          },
        ],
      },
    ])

    const response = await GET(
      createMockRequest(`/api/salary/runs/${RUN_2}`),
      createMockRouteParams({ id: RUN_2 }),
    )
    const { status, body } = await parseJsonResponse<{
      data: {
        previous_run: {
          id: string
          by_employee: Record<string, { gross: number; tax: number; net: number }>
        } | null
        corrected_by_run_id: string | null
        payslip_deliveries_summary: { sent: number; failed: number; skipped: number }
      }
    }>(response)

    expect(status).toBe(200)
    expect(body.data.previous_run?.id).toBe(RUN_1)
    // Override coalesced: tax 7000, net compensated +1000
    expect(body.data.previous_run?.by_employee['emp-1']).toEqual({
      gross: 35000,
      tax: 7000,
      net: 28000,
    })
    expect(body.data.corrected_by_run_id).toBeNull()
    expect(body.data.payslip_deliveries_summary).toMatchObject({ sent: 0, failed: 0, skipped: 0 })
  })

  it('fails when the payslip deliveries cannot be read, instead of showing none sent', async () => {
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    authed(supabase)

    enqueueMany([
      { data: GET_RUN },
      { data: [] },
      { data: null }, // settings
      { data: null }, // no previous booked run
      { data: null, error: { message: 'canceling statement due to statement timeout', code: '57014' } }, // deliveries
    ])

    const response = await GET(
      createMockRequest(`/api/salary/runs/${RUN_2}`),
      createMockRouteParams({ id: RUN_2 }),
    )
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(response)

    expect(status).toBe(503)
    expect(body.error.code).toBe('TRANSIENT_ERROR')
  })

  describe('the AGI of the month marked as filed outside Accounted', () => {
    const BOOKED = { ...GET_RUN, status: 'booked', is_correction: false, paid_at: '2026-07-24T08:00:00+00:00' }
    const DEADLINE_ROW = {
      id: '5c1f0000-0000-4000-8000-0000000000d1',
      status: 'upcoming',
      is_completed: true,
      completed_at: '2026-08-10T12:00:00+00:00',
      status_changed_at: '2026-08-11T07:00:00+00:00',
    }

    async function read(run: Record<string, unknown>, deadlines: { data: unknown; error?: unknown }) {
      const { supabase, enqueueMany, findCalls } = createQueuedMockSupabase()
      authed(supabase)
      enqueueMany([
        { data: run },
        { data: [] }, // employees
        { data: null }, // settings
        { data: null }, // no previous booked run
        { data: [] }, // deliveries
        deadlines,
      ])
      const response = await GET(
        createMockRequest(`/api/salary/runs/${RUN_2}`),
        createMockRouteParams({ id: RUN_2 }),
      )
      const answer = await parseJsonResponse<{ data: { agi_filing_mark: unknown }; error: { code: string } }>(response)
      return { ...answer, asked: findCalls('deadlines', 'eq') }
    }

    it('a booked run carries the mark on the deadline of its payout month', async () => {
      const { status, body, asked } = await read({ ...BOOKED, payment_date: '2026-08-05' }, { data: [DEADLINE_ROW] })
      expect(status).toBe(200)
      expect(body.data.agi_filing_mark).toEqual({
        deadline_id: DEADLINE_ROW.id,
        marked: true,
        completed_at: DEADLINE_ROW.completed_at,
      })
      expect(asked).toContainEqual(['tax_period', '2026-08'])
      expect(asked).toContainEqual(['company_id', 'company-1'])
    })

    it.each([
      ['a run not booked yet', { ...BOOKED, status: 'paid' }],
      ['a correction, which declares the month anew,', { ...BOOKED, is_correction: true }],
    ])('%s has none, and no deadline is read', async (_which, run) => {
      const { body, asked } = await read(run, { data: [DEADLINE_ROW] })
      expect(body.data.agi_filing_mark).toBeNull()
      expect(asked).toEqual([])
    })

    it('fails when the deadline cannot be read, instead of showing the AGI as not filed', async () => {
      const { status, body } = await read(BOOKED, {
        data: null,
        error: { message: 'canceling statement due to statement timeout', code: '57014' },
      })
      expect(status).toBe(503)
      expect(body.error.code).toBe('TRANSIENT_ERROR')
    })
  })

  it('returns previous_run null on the first-ever run', async () => {
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    authed(supabase)

    enqueueMany([
      { data: GET_RUN },
      { data: [] },
      { data: null }, // settings
      { data: null }, // no previous booked run
      { data: [] }, // deliveries
    ])

    const response = await GET(
      createMockRequest(`/api/salary/runs/${RUN_2}`),
      createMockRouteParams({ id: RUN_2 }),
    )
    const { status, body } = await parseJsonResponse<{ data: { previous_run: unknown } }>(response)

    expect(status).toBe(200)
    expect(body.data.previous_run).toBeNull()
  })

  it('names the employer in its 12-digit form for AGI', async () => {
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    authed(supabase)

    enqueueMany([
      { data: GET_RUN },
      { data: [] },
      { data: { org_number: '556677-8899', entity_type: 'aktiebolag' } },
      { data: null }, // no previous booked run
      { data: [] }, // deliveries
    ])

    const response = await GET(
      createMockRequest(`/api/salary/runs/${RUN_2}`),
      createMockRouteParams({ id: RUN_2 }),
    )
    const { status, body } = await parseJsonResponse<{ data: { arbetsgivare: string | null } }>(response)

    expect(status).toBe(200)
    expect(body.data.arbetsgivare).toBe('165566778899')
  })

  it('a number that does not convert leaves the page without an employer, not a 500', async () => {
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    authed(supabase)

    enqueueMany([
      { data: GET_RUN },
      { data: [] },
      { data: { org_number: '12345', entity_type: 'aktiebolag' } },
      { data: null }, // no previous booked run
      { data: [] }, // deliveries
      { data: { org_number: '12345', entity_type: 'aktiebolag' } }, // companies, read after settings
    ])

    const response = await GET(
      createMockRequest(`/api/salary/runs/${RUN_2}`),
      createMockRouteParams({ id: RUN_2 }),
    )
    const { status, body } = await parseJsonResponse<{ data: { arbetsgivare: string | null } }>(response)

    expect(status).toBe(200)
    expect(body.data.arbetsgivare).toBeNull()
  })

  it('masks embedded employees: no ciphertext, no personnummer_last4', async () => {
    // The mask is YYYYMMDD-XXXX; a payload carrying the mask AND the last four
    // digits would reassemble the full personnummer by concatenation.
    const STORED_PNR = '190203040000' // synthetic
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    authed(supabase)

    enqueueMany([
      { data: GET_RUN },
      {
        data: [
          {
            id: 'sre-1',
            gross_salary: 30000,
            employee: {
              id: 'emp-1',
              first_name: 'Test',
              last_name: 'Testsson',
              personnummer: encryptPersonnummer(STORED_PNR),
              personnummer_last4: '0000',
              employment_type: 'employee',
              default_dimensions: {},
            },
            line_items: [],
          },
        ],
      },
      { data: null }, // settings
      { data: null }, // no previous booked run
      { data: [] }, // deliveries
    ])

    const response = await GET(
      createMockRequest(`/api/salary/runs/${RUN_2}`),
      createMockRouteParams({ id: RUN_2 }),
    )
    const { status, body } = await parseJsonResponse<{
      data: { employees: Array<{ employee: Record<string, unknown> }> }
    }>(response)

    expect(status).toBe(200)
    const employee = body.data.employees[0].employee
    expect(employee.personnummer_masked).toBe('19020304-XXXX')
    expect(employee).not.toHaveProperty('personnummer')
    expect(employee).not.toHaveProperty('personnummer_last4')
    // Neither the plaintext nor the suffix may appear anywhere in the payload.
    expect(JSON.stringify(body)).not.toContain(STORED_PNR)
  })

  it('says that a corrected run has no correction only when that was read', async () => {
    const correctedBy = async (lookup: { data: unknown; error?: unknown }) => {
      const { supabase, enqueueMany } = createQueuedMockSupabase()
      authed(supabase)
      enqueueMany([{ data: { ...GET_RUN, status: 'corrected' } }, { data: [] }, { data: null }, { data: null }, lookup, { data: [] }])
      const response = await GET(createMockRequest(`/api/salary/runs/${RUN_2}`), createMockRouteParams({ id: RUN_2 }))
      const { status, body } = await parseJsonResponse<{ data: { corrected_by_run_id?: string | null } }>(response)
      expect(status).toBe(200)
      return body.data
    }
    // The draft that corrected it was deleted: the page offers to correct it again.
    expect(await correctedBy({ data: null })).toHaveProperty('corrected_by_run_id', null)
    expect(await correctedBy({ data: null, error: { message: 'canceling statement due to statement timeout', code: '57014' } })).not.toHaveProperty('corrected_by_run_id')
  })

  it('exposes corrected_by_run_id on corrected originals and counts latest deliveries', async () => {
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    authed(supabase)

    enqueueMany([
      { data: { ...GET_RUN, status: 'corrected' } },
      { data: [] },
      { data: null }, // settings
      { data: null }, // previous booked run
      { data: { id: 'run-correction' } }, // corrected_by lookup
      {
        data: [
          // newest first (route orders sent_at desc): emp-1 latest = sent
          { employee_id: 'emp-1', status: 'sent', sent_at: '2026-07-01T10:00:00Z' },
          { employee_id: 'emp-1', status: 'failed', sent_at: '2026-06-30T10:00:00Z' },
          { employee_id: 'emp-2', status: 'skipped', sent_at: '2026-07-01T10:00:00Z' },
          // May have arrived, and a refusal: both failed in the table.
          { employee_id: 'emp-3', status: 'failed', sent_at: '2026-07-01T10:00:00Z', error_message: PAYSLIP_SEND_UNCONFIRMED },
          { employee_id: 'emp-4', status: 'failed', sent_at: '2026-07-01T10:00:00Z', error_message: 'rejected' },
        ],
      },
    ])

    const response = await GET(
      createMockRequest(`/api/salary/runs/${RUN_2}`),
      createMockRouteParams({ id: RUN_2 }),
    )
    const { status, body } = await parseJsonResponse<{
      data: {
        corrected_by_run_id: string | null
        payslip_deliveries_summary: { sent: number; failed: number; skipped: number }
      }
    }>(response)

    expect(status).toBe(200)
    expect(body.data.corrected_by_run_id).toBe('run-correction')
    // Latest attempt per employee: emp-1 sent (failure superseded), emp-2 skipped
    expect(body.data.payslip_deliveries_summary).toMatchObject({
      sent: 1,
      failed: 2,
      unconfirmed: 1,
      skipped: 1,
    })
  })

  it('counts a payslip that bounced as not sent and names whose it was; one marked as spam arrived', async () => {
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    authed(supabase)
    const onRun = (id: string, first_name: string) => ({ employee_id: id, employee: { id, first_name, last_name: 'Testsson', personnummer: encryptPersonnummer('190203040000'), personnummer_last4: '0000' } })
    enqueueMany([
      { data: { ...GET_RUN, status: 'approved' } },
      { data: [onRun('emp-1', 'Alva'), onRun('emp-2', 'Bo'), onRun('emp-3', 'Cleo')] },
      { data: null }, // settings
      { data: null }, // previous booked run
      {
        data: [
          { employee_id: 'emp-1', status: 'bounced', sent_at: '2026-07-01T10:00:00Z', error_message: 'Mailbox unavailable' },
          { employee_id: 'emp-2', status: 'complained', sent_at: '2026-07-01T10:00:00Z' },
          { employee_id: 'emp-3', status: 'delivered', sent_at: '2026-07-01T10:00:00Z' },
        ],
      },
    ])

    const response = await GET(createMockRequest(`/api/salary/runs/${RUN_2}`), createMockRouteParams({ id: RUN_2 }))
    const { status, body } = await parseJsonResponse<{ data: { payslip_deliveries_summary: Record<string, unknown> } }>(response)

    expect(status).toBe(200)
    expect(body.data.payslip_deliveries_summary).toMatchObject({ sent: 2, failed: 1, unconfirmed: 0, not_reached: ['Alva Testsson'] })
  })
})
