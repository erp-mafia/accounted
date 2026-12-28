import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextResponse } from 'next/server'
import {
  createQueuedMockSupabase,
  createMockRequest,
  parseJsonResponse,
  createMockRouteParams,
} from '@/tests/helpers'

// Route path ids are uuids: the route answers its 404 to anything else before it reads.
const EMP_1 = 'fcd49043-9489-5813-aacd-a04b3e121e68'
const RUN_1 = 'ebdc9458-7643-58fb-bdd9-6b0e8334baa0'
const RUN_X_ID = 'b72a999c-cb77-523a-bab6-6a0105418bd8'

// ── Mocks ────────────────────────────────────────────────────
// The route is wrapped in withRouteContext. We inject a queued Supabase mock
// through requireAuth and mock the company/write helpers the wrapper uses.

vi.mock('@/lib/init', () => ({ ensureInitialized: vi.fn() }))
vi.mock('@/lib/auth/require-auth', () => ({ requireAuth: vi.fn() }))
vi.mock('@/lib/company/context', () => ({
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
  requireCompanyId: vi.fn().mockResolvedValue('company-1'),
}))
vi.mock('@/lib/auth/require-write', () => ({
  requireWritePermission: vi.fn().mockResolvedValue({ ok: true }),
}))
import { GET, PATCH } from '../route'
import { requireAuth } from '@/lib/auth/require-auth'
import { requireWritePermission } from '@/lib/auth/require-write'
import { encryptPersonnummer } from '@/lib/salary/personnummer'

// The step every input write takes has its own suite (invalidate-calculation.test.ts).
vi.mock('@/lib/salary/invalidate-calculation', async (original) => ({
  ...(await original<typeof import('@/lib/salary/invalidate-calculation')>()),
  invalidateRunCalculation: vi.fn(async () => null),
  invalidateRunCalculationAgain: vi.fn(async () => undefined),
}))

const mockUser = { id: 'user-1', email: 'test@test.se' }

function authed() {
  const { supabase, enqueueMany, findCalls } = createQueuedMockSupabase()
  vi.mocked(requireAuth).mockResolvedValue({
    user: mockUser as never,
    supabase: supabase as never,
    error: null,
  })
  return { supabase, enqueueMany, findCalls }
}

describe('GET /api/salary/runs/[id]/employees/[employeeId]', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(requireWritePermission).mockResolvedValue({ ok: true } as never)
  })

  it('answers 404 for a run or an employee id that is not a uuid, before any query', async () => {
    // Postgres refused `new` in the uuid filter, and the route answered 500.
    const { findCalls } = authed()

    const badRun = await GET(createMockRequest(`/api/salary/runs/new/employees/${EMP_1}`), createMockRouteParams({ id: 'new', employeeId: EMP_1 }))
    const badEmployee = await GET(createMockRequest(`/api/salary/runs/${RUN_1}/employees/new`), createMockRouteParams({ id: RUN_1, employeeId: 'new' }))

    expect(badRun.status).toBe(404)
    expect((await parseJsonResponse<{ error: { code: string } }>(badRun)).body.error.code).toBe('SALARY_RUN_NOT_FOUND')
    expect(badEmployee.status).toBe(404)
    expect((await parseJsonResponse<{ error: { code: string } }>(badEmployee)).body.error.code).toBe('SALARY_RUN_EMPLOYEE_NOT_FOUND')
    expect(findCalls('salary_run_employees', 'select')).toEqual([])
  })

  it('masks the embedded employee: no ciphertext, no personnummer_last4', async () => {
    // The embed is employees(*), so personnummer_last4 rides along from the DB.
    // The mask is YYYYMMDD-XXXX: mask + last4 in the same payload would
    // reassemble the full personnummer, so both pn-derived columns must be
    // stripped before the payload leaves the server.
    const STORED_PNR = '190203040000' // synthetic
    const { enqueueMany } = authed()
    enqueueMany([
      {
        data: {
          id: 'sre-1',
          gross_salary: 30000,
          employee: {
            id: EMP_1,
            first_name: 'Test',
            last_name: 'Testsson',
            personnummer: encryptPersonnummer(STORED_PNR),
            personnummer_last4: '0000',
            employment_type: 'employee',
          },
          line_items: [],
        },
      },
    ])

    const response = await GET(
      createMockRequest(`/api/salary/runs/${RUN_1}/employees/${EMP_1}`),
      createMockRouteParams({ id: RUN_1, employeeId: EMP_1 }),
    )
    const { status, body } = await parseJsonResponse<{
      data: { employee: Record<string, unknown> }
    }>(response)

    expect(status).toBe(200)
    expect(body.data.employee.personnummer_masked).toBe('19020304-XXXX')
    expect(body.data.employee).not.toHaveProperty('personnummer')
    expect(body.data.employee).not.toHaveProperty('personnummer_last4')
    expect(JSON.stringify(body)).not.toContain(STORED_PNR)
  })
})

describe('PATCH /api/salary/runs/[id]/employees/[employeeId]: monthly salary edit', () => {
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

    const request = createMockRequest(`/api/salary/runs/${RUN_1}/employees/${EMP_1}`, {
      method: 'PATCH',
      body: { monthly_salary: 30000 },
    })
    const response = await PATCH(
      request,
      createMockRouteParams({ id: RUN_1, employeeId: EMP_1 }),
    )
    expect(response.status).toBe(401)
  })

  it('returns 403 for a viewer (no write permission)', async () => {
    authed()
    vi.mocked(requireWritePermission).mockResolvedValue({
      ok: false,
      response: NextResponse.json({ error: 'Forbidden' }, { status: 403 }),
    } as never)

    const request = createMockRequest(`/api/salary/runs/${RUN_1}/employees/${EMP_1}`, {
      method: 'PATCH',
      body: { monthly_salary: 30000 },
    })
    const response = await PATCH(
      request,
      createMockRouteParams({ id: RUN_1, employeeId: EMP_1 }),
    )
    expect(response.status).toBe(403)
  })

  it('updates the per-run monthly salary while the run is a draft', async () => {
    const { enqueueMany } = authed()
    enqueueMany([
      { data: { id: RUN_1, status: 'draft' } }, // service: salary_runs draft gate
      {
        data: { id: 'sre-1', employee_id: EMP_1, employment_degree: 100, salary_type: 'monthly', monthly_salary: 25000 },
      }, // service: salary_run_employees select
      { data: null }, // service: salary_run_employees update
      { data: null }, // service: salary_line_items Grundlön refresh
    ])

    const request = createMockRequest(`/api/salary/runs/${RUN_1}/employees/${EMP_1}`, {
      method: 'PATCH',
      body: { monthly_salary: 30000 },
    })
    const response = await PATCH(
      request,
      createMockRouteParams({ id: RUN_1, employeeId: EMP_1 }),
    )
    const { status, body } = await parseJsonResponse<{ data: { monthly_salary: number } }>(response)

    expect(status).toBe(200)
    expect(body.data.monthly_salary).toBe(30000)
  })

  it('allows a zero monthly salary (nollkörning) on a draft', async () => {
    const { enqueueMany } = authed()
    enqueueMany([
      { data: { id: RUN_1, status: 'draft' } },
      { data: { id: 'sre-1', employee_id: EMP_1, employment_degree: 100, salary_type: 'monthly', monthly_salary: 25000 } },
      { data: null },
      { data: null },
    ])

    const request = createMockRequest(`/api/salary/runs/${RUN_1}/employees/${EMP_1}`, {
      method: 'PATCH',
      body: { monthly_salary: 0 },
    })
    const response = await PATCH(
      request,
      createMockRouteParams({ id: RUN_1, employeeId: EMP_1 }),
    )
    const { status } = await parseJsonResponse(response)

    expect(status).toBe(200)
  })

  it('rejects a monthly salary edit when the run is no longer a draft', async () => {
    const { enqueueMany } = authed()
    enqueueMany([
      { data: { id: RUN_1, status: 'review' } }, // not a draft
    ])

    const request = createMockRequest(`/api/salary/runs/${RUN_1}/employees/${EMP_1}`, {
      method: 'PATCH',
      body: { monthly_salary: 30000 },
    })
    const response = await PATCH(
      request,
      createMockRouteParams({ id: RUN_1, employeeId: EMP_1 }),
    )
    const { status, body } = await parseJsonResponse<{ error: string }>(response)

    expect(status).toBe(400)
    expect(body.error).toContain('utkast')
  })

  it('rejects mixing a salary edit with a tax override in one request', async () => {
    authed()

    const request = createMockRequest(`/api/salary/runs/${RUN_1}/employees/${EMP_1}`, {
      method: 'PATCH',
      body: { monthly_salary: 30000, tax_withheld_override: 5000, reason: 'test' },
    })
    const response = await PATCH(
      request,
      createMockRouteParams({ id: RUN_1, employeeId: EMP_1 }),
    )
    const { status } = await parseJsonResponse(response)

    expect(status).toBe(400)
  })
})

describe('PATCH /api/salary/runs/[id]/employees/[employeeId]: hourly total hours (accounted#1)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(requireWritePermission).mockResolvedValue({ ok: true } as never)
  })

  const draftRun = {
    id: RUN_1,
    status: 'draft',
    period_year: 2026,
    period_month: 9,
    deviation_period_start: null,
    deviation_period_end: null,
  }
  const hourlyRow = {
    id: 'sre-1',
    employee_id: EMP_1,
    employment_degree: 100,
    salary_type: 'hourly',
    monthly_salary: 0,
    hours_worked: null,
    employee: { salary_type: 'hourly', employment_type: 'employee' },
  }

  function patch(body: Record<string, unknown>) {
    return PATCH(
      createMockRequest(`/api/salary/runs/${RUN_1}/employees/${EMP_1}`, { method: 'PATCH', body }),
      createMockRouteParams({ id: RUN_1, employeeId: EMP_1 }),
    )
  }

  it('returns 401 when not authenticated', async () => {
    vi.mocked(requireAuth).mockResolvedValue({
      user: null,
      supabase: null as never,
      error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    })
    const response = await patch({ hours_worked: 26 })
    expect(response.status).toBe(401)
  })

  it('returns 400 for hours outside 0 to 744 and writes nothing', async () => {
    const { findCalls } = authed()
    const negative = await patch({ hours_worked: -1 })
    const tooMany = await patch({ hours_worked: 745 })
    expect(negative.status).toBe(400)
    expect(tooMany.status).toBe(400)
    expect(findCalls('salary_run_employees', 'update')).toHaveLength(0)
  })

  it('returns 400 when both monthly_salary and hours_worked are sent', async () => {
    const { findCalls } = authed()
    const response = await patch({ monthly_salary: 30000, hours_worked: 26 })
    expect(response.status).toBe(400)
    expect(findCalls('salary_run_employees', 'update')).toHaveLength(0)
  })

  it('returns 404 when the run does not exist', async () => {
    const { enqueueMany } = authed()
    enqueueMany([{ data: null }])
    const response = await patch({ hours_worked: 26 })
    expect(response.status).toBe(404)
  })

  it('sets the total on the run row and prices the Timlön line', async () => {
    const { enqueueMany, findCalls } = authed()
    enqueueMany([
      { data: draftRun }, // service: salary_runs draft gate
      { data: hourlyRow }, // service: salary_run_employees select
      { data: [] }, // service: salary_worked_days in the period, none
      { data: { hourly_rate: 187.5 } }, // service: employees hourly_rate
      { data: null }, // service: salary_run_employees update
      { data: null }, // service: salary_line_items Timlön refresh
    ])

    const response = await patch({ hours_worked: 26 })
    const { status, body } = await parseJsonResponse<{ data: { hours_worked: number; salary_type: string } }>(response)

    expect(status).toBe(200)
    expect(body.data).toMatchObject({ hours_worked: 26, salary_type: 'hourly' })
    expect(findCalls('salary_run_employees', 'update')[0]![0]).toEqual({
      hours_worked: 26,
      hours_worked_from_calendar: false,
      calculation_breakdown: null,
    })
    expect(findCalls('salary_line_items', 'update')[0]![0]).toEqual({ amount: 4875, quantity: 26, unit_price: 187.5 })
  })

  it('refuses with 409 when the period already has days in the calendar', async () => {
    const { enqueueMany, findCalls } = authed()
    enqueueMany([
      { data: draftRun },
      { data: hourlyRow },
      { data: [{ hours: 20 }, { hours: 6 }] }, // calendar days in the period
    ])

    const response = await patch({ hours_worked: 30 })
    const { status, body } = await parseJsonResponse<{ error: string; code: string }>(response)

    expect(status).toBe(409)
    expect(body.code).toBe('SALARY_RUN_HOURS_FROM_CALENDAR')
    expect(body.error).toContain('kalendern')
    expect(findCalls('salary_run_employees', 'update')).toHaveLength(0)
  })

  it('refuses with 409 on a run whose pay lines are given, writing nothing', async () => {
    const { enqueueMany, findCalls } = authed()
    enqueueMany([{ data: { ...draftRun, external_pay_lines: true } }])

    const response = await patch({ hours_worked: 30 })
    const { status, body } = await parseJsonResponse<{ error: string; code: string }>(response)

    expect(status).toBe(409)
    expect(body.code).toBe('SALARY_RUN_PAY_LINES_GIVEN')
    expect(body.error).toContain('annat system')
    expect(findCalls('salary_run_employees', 'update')).toHaveLength(0)
    expect(findCalls('salary_line_items', 'update')).toHaveLength(0)
  })

  it('refuses hours for a monthly-paid employee by its own reason', async () => {
    const { enqueueMany } = authed()
    enqueueMany([
      { data: draftRun },
      { data: { ...hourlyRow, salary_type: 'monthly', employee: { salary_type: 'monthly', employment_type: 'employee' } } },
    ])

    const response = await patch({ hours_worked: 26 })
    const { status, body } = await parseJsonResponse<{ error: string; code: string }>(response)

    expect(status).toBe(400)
    expect(body.code).toBe('SALARY_RUN_SALARY_FIELD_MISMATCH')
    expect(body.error).toContain('timavlönade')
  })
})

describe('PATCH /api/salary/runs/[id]/employees/[employeeId]: tax/avgifter override', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(requireWritePermission).mockResolvedValue({ ok: true } as never)
  })

  const SRE_AFTER = {
    id: 'sre-1',
    tax_withheld: 7000,
    tax_withheld_override: 9000,
    avgifter_amount: 9426,
    avgifter_amount_override: 0,
    avgifter_basis: 30000,
    avgifter_basis_override: 0,
    avgifter_category: 'standard',
    avgifter_rate: 0.3142,
    vacation_accrual: 3600,
    vacation_accrual_avgifter: 0,
    calculation_breakdown: { steps: [] },
    override_reason: 'test',
  }

  it('returns 401 when not authenticated', async () => {
    vi.mocked(requireAuth).mockResolvedValue({
      user: null,
      supabase: null as never,
      error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    })
    const response = await PATCH(
      createMockRequest(`/api/salary/runs/${RUN_1}/employees/${EMP_1}`, {
        method: 'PATCH',
        body: { tax_withheld_override: 9000, reason: 'test' },
      }),
      createMockRouteParams({ id: RUN_1, employeeId: EMP_1 }),
    )
    expect(response.status).toBe(401)
  })

  it('returns 404 when the run does not exist', async () => {
    const { enqueueMany } = authed()
    enqueueMany([{ data: null }])
    const response = await PATCH(
      createMockRequest(`/api/salary/runs/${RUN_X_ID}/employees/${EMP_1}`, {
        method: 'PATCH',
        body: { tax_withheld_override: 9000, reason: 'test' },
      }),
      createMockRouteParams({ id: RUN_X_ID, employeeId: EMP_1 }),
    )
    expect(response.status).toBe(404)
  })

  it('refuses an override outside review', async () => {
    const { enqueueMany, findCalls } = authed()
    enqueueMany([{ data: { id: RUN_1, status: 'draft' } }])
    const response = await PATCH(
      createMockRequest(`/api/salary/runs/${RUN_1}/employees/${EMP_1}`, {
        method: 'PATCH',
        body: { tax_withheld_override: 9000, reason: 'test' },
      }),
      createMockRouteParams({ id: RUN_1, employeeId: EMP_1 }),
    )
    expect(response.status).toBe(400)
    expect(findCalls('salary_runs', 'update')).toHaveLength(0)
  })

  it('refuses an avgiftsunderlag of 0 without an avgift of 0 (crm#1372) and writes nothing', async () => {
    // Underlag 0 declares the pay in the AGI as no underlag (FK131-FK134), so
    // Skatteverket charges nothing: a booked avgift next to it is for nothing.
    for (const avgifter_amount_override of [null, 141.39, undefined]) {
      const { findCalls } = authed()
      const response = await PATCH(
        createMockRequest(`/api/salary/runs/${RUN_1}/employees/${EMP_1}`, {
          method: 'PATCH',
          body: { avgifter_basis_override: 0, avgifter_amount_override, reason: 'Under 1 000 kr i år' },
        }),
        createMockRouteParams({ id: RUN_1, employeeId: EMP_1 }),
      )
      const { status, body } = await parseJsonResponse<{ error: string }>(response)
      expect(status).toBe(400)
      expect(JSON.stringify(body)).toContain('Sätt även arbetsgivaravgifterna till 0 kr')
      expect(findCalls('salary_run_employees', 'update')).toHaveLength(0)
    }
  })

  it('refuses a partial avgiftsunderlag above 0 (#91) and writes nothing', async () => {
    // The IU has no field for a bare reduced underlag: FK011 kept the full
    // pay while the booking and FK487 followed the override. With and without
    // a matching avgift override, the save is refused before any read.
    for (const avgifter_amount_override of [undefined, null, 9426]) {
      const { findCalls } = authed()
      const response = await PATCH(
        createMockRequest(`/api/salary/runs/${RUN_1}/employees/${EMP_1}`, {
          method: 'PATCH',
          body: { avgifter_basis_override: 30000, avgifter_amount_override, reason: 'Delvis underlag' },
        }),
        createMockRouteParams({ id: RUN_1, employeeId: EMP_1 }),
      )
      const { status, body } = await parseJsonResponse<{ error: string }>(response)
      expect(status).toBe(400)
      expect(JSON.stringify(body)).toContain('Ett delvis underlag går inte att redovisa i arbetsgivardeklarationen')
      expect(findCalls('salary_runs', 'select')).toHaveLength(0)
      expect(findCalls('salary_run_employees', 'update')).toHaveLength(0)
    }
  })

  it('accepts the no-underlag switch (underlag 0, avgift 0) and clearing it (null)', async () => {
    for (const body of [
      { avgifter_basis_override: 0, avgifter_amount_override: 0, reason: 'Under 1 000 kr i år' },
      { avgifter_basis_override: null, avgifter_amount_override: null, reason: null },
    ]) {
      const { enqueueMany, findCalls } = authed()
      enqueueMany([
        { data: { id: RUN_1, status: 'review' } },
        { data: { ...SRE_AFTER, tax_withheld_override: null, avgifter_basis_override: null } }, // the row as it is
        { data: { ...SRE_AFTER, avgifter_basis_override: body.avgifter_basis_override } },
        { data: [] },
        { data: [{ id: RUN_1 }] },
      ])
      const response = await PATCH(
        createMockRequest(`/api/salary/runs/${RUN_1}/employees/${EMP_1}`, { method: 'PATCH', body }),
        createMockRouteParams({ id: RUN_1, employeeId: EMP_1 }),
      )
      expect(response.status).toBe(200)
      const updates = findCalls('salary_run_employees', 'update')
      expect(updates).toHaveLength(1)
      expect(updates[0][0]).toMatchObject({ avgifter_basis_override: body.avgifter_basis_override })
    }
  })

  it('refuses a payslip without a current calculation in its own words, and saves nothing', async () => {
    const { enqueueMany, findCalls } = authed()
    enqueueMany([{ data: { id: RUN_1, status: 'review' } }, { data: { ...SRE_AFTER, calculation_breakdown: null } }])
    const response = await PATCH(
      createMockRequest(`/api/salary/runs/${RUN_1}/employees/${EMP_1}`, {
        method: 'PATCH',
        body: { tax_withheld_override: 9000, reason: 'test' },
      }),
      createMockRouteParams({ id: RUN_1, employeeId: EMP_1 }),
    )
    const { status, body } = await parseJsonResponse<{ error: string; code: string }>(response)
    expect(status).toBe(400)
    expect(body).toMatchObject({ code: 'SALARY_RUN_NOT_CALCULATED', error: expect.stringContaining('måste beräknas') })
    expect(findCalls('salary_run_employees', 'update')).toHaveLength(0)
  })

  it('answers 409 and saves nothing when the payslip changed while the adjustment was saved', async () => {
    const { enqueueMany, findCalls } = authed()
    enqueueMany([{ data: { id: RUN_1, status: 'review' } }, { data: SRE_AFTER }, { data: null }])
    const response = await PATCH(
      createMockRequest(`/api/salary/runs/${RUN_1}/employees/${EMP_1}`, {
        method: 'PATCH',
        body: { avgifter_basis_override: 0, avgifter_amount_override: 0, reason: 'Under 1 000 kr i år' },
      }),
      createMockRouteParams({ id: RUN_1, employeeId: EMP_1 }),
    )
    const { status, body } = await parseJsonResponse<{ error: string; code: string }>(response)
    expect(status).toBe(409)
    expect(body).toMatchObject({ code: 'SALARY_RUN_ADJUSTMENT_STALE', error: expect.stringContaining('sparades inte') })
    expect(findCalls('salary_runs', 'update')).toHaveLength(0)
  })

  it('refreshes the stored run totals from the effective per-employee figures', async () => {
    const { enqueueMany, findCalls } = authed()
    enqueueMany([
      { data: { id: RUN_1, status: 'review' } }, // salary_runs status gate
      { data: SRE_AFTER }, // salary_run_employees row as it is
      { data: SRE_AFTER }, // salary_run_employees override update
      {
        // refreshRunTotals: roster read (one page)
        data: [
          {
            id: 'sre-1',
            gross_salary: 30000,
            tax_withheld: 7000,
            tax_withheld_override: 9000,
            net_salary: 23000,
            avgifter_basis: 30000,
            avgifter_category: 'standard',
            avgifter_amount: 9426,
            avgifter_amount_override: 0,
            vacation_accrual: 3600,
            vacation_accrual_avgifter: 1131.12,
          },
          {
            id: 'sre-2',
            gross_salary: 20000,
            tax_withheld: 4000,
            tax_withheld_override: null,
            net_salary: 16000,
            avgifter_basis: 20000,
            avgifter_category: 'standard',
            avgifter_amount: 6284,
            avgifter_amount_override: null,
            vacation_accrual: 2400,
            vacation_accrual_avgifter: 754.08,
          },
        ],
      },
      { data: [{ id: RUN_1 }] }, // salary_runs totals update (status review matched)
    ])

    const response = await PATCH(
      createMockRequest(`/api/salary/runs/${RUN_1}/employees/${EMP_1}`, {
        method: 'PATCH',
        body: { tax_withheld_override: 9000, avgifter_amount_override: 0, avgifter_basis_override: 0, reason: 'test' },
      }),
      createMockRouteParams({ id: RUN_1, employeeId: EMP_1 }),
    )
    const { status, body } = await parseJsonResponse<{
      data: { tax_withheld_override: number; run_totals: Record<string, number> }
    }>(response)

    expect(status).toBe(200)
    expect(body.data.tax_withheld_override).toBe(9000)

    const expected = {
      total_tax: 13000, // 9000 (override) + 4000
      total_net: 37000, // 23000 - 2000 + 16000
      total_avgifter: 6284, // 0 (override) + 6284
      total_employer_cost: 64169.2, // 30000 + 0 + 3600 + 1131.12 + 20000 + 6284 + 2400 + 754.08
    }
    expect(body.data.run_totals).toEqual(expected)

    const runUpdates = findCalls('salary_runs', 'update')
    expect(runUpdates).toHaveLength(1)
    expect(runUpdates[0][0]).toEqual(expected)
    // Scoped to the run and the company.
    const runEqs = findCalls('salary_runs', 'eq').map((a) => a.join('='))
    expect(runEqs).toEqual(expect.arrayContaining([`id=${RUN_1}`, 'company_id=company-1', 'status=review']))
  })

  it('keeps the saved override (200) and returns run_totals null when the run left review before the totals write', async () => {
    const { enqueueMany } = authed()
    enqueueMany([
      { data: { id: RUN_1, status: 'review' } },
      { data: SRE_AFTER }, // the row as it is
      { data: SRE_AFTER },
      { data: [] }, // roster read
      { data: [] }, // salary_runs update matched no review run
    ])
    const response = await PATCH(
      createMockRequest(`/api/salary/runs/${RUN_1}/employees/${EMP_1}`, {
        method: 'PATCH',
        body: { tax_withheld_override: 9000, reason: 'test' },
      }),
      createMockRouteParams({ id: RUN_1, employeeId: EMP_1 }),
    )
    const { status, body } = await parseJsonResponse<{ data: { run_totals: unknown } }>(response)
    expect(status).toBe(200)
    expect(body.data.run_totals).toBeNull()
  })

  it('does not fail the request when the totals refresh fails after the override was saved', async () => {
    const { enqueueMany } = authed()
    enqueueMany([
      { data: { id: RUN_1, status: 'review' } },
      { data: SRE_AFTER }, // the row as it is
      { data: SRE_AFTER },
      { data: null, error: { message: 'statement timeout', code: '57014' } }, // roster read fails
    ])
    const response = await PATCH(
      createMockRequest(`/api/salary/runs/${RUN_1}/employees/${EMP_1}`, {
        method: 'PATCH',
        body: { tax_withheld_override: 9000, reason: 'test' },
      }),
      createMockRouteParams({ id: RUN_1, employeeId: EMP_1 }),
    )
    const { status, body } = await parseJsonResponse<{ data: { tax_withheld_override: number; run_totals: unknown } }>(response)
    expect(status).toBe(200)
    expect(body.data.tax_withheld_override).toBe(9000)
    expect(body.data.run_totals).toBeNull()
  })
})
