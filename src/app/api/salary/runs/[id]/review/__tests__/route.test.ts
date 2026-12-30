import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextResponse } from 'next/server'
import {
  createQueuedMockSupabase,
  createMockRequest,
  parseJsonResponse,
  createMockRouteParams,
} from '@/tests/helpers'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import { createPayrollFakeDb } from '@/lib/salary/__tests__/payroll-fake-db'

vi.mock('@/lib/init', () => ({ ensureInitialized: vi.fn() }))
vi.mock('@/lib/auth/require-auth', () => ({ requireAuth: vi.fn() }))
vi.mock('@/lib/company/context', () => ({
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
  requireCompanyId: vi.fn().mockResolvedValue('company-1'),
}))
vi.mock('@/lib/auth/require-write', () => ({
  requireWritePermission: vi.fn().mockResolvedValue({ ok: true }),
}))

import { POST } from '../route'
import { requireAuth } from '@/lib/auth/require-auth'
import { requireWritePermission } from '@/lib/auth/require-write'

const mockUser = { id: 'user-1', email: 'test@test.se' }

const CALCULATED_DRAFT = {
  id: 'run-1',
  status: 'draft',
  calculation_params: { configYear: 2026, avgifterTotal: 0.3142 },
}
const BREAKDOWN = { steps: [{ label: 'Bruttolön', formula: '45556', output: 45556 }] }

function rosterRow(overrides: Record<string, unknown> = {}) {
  return {
    employee_id: 'emp-1',
    calculation_breakdown: BREAKDOWN,
    employee: { first_name: 'Anna', last_name: 'A', f_skatt_status: 'a_skatt' },
    ...overrides,
  }
}

function authed() {
  const mock = createQueuedMockSupabase()
  vi.mocked(requireAuth).mockResolvedValue({
    user: mockUser as never,
    supabase: mock.supabase as never,
    error: null,
  })
  return mock
}

function review() {
  return POST(
    createMockRequest('/api/salary/runs/run-1/review', { method: 'POST' }),
    createMockRouteParams({ id: 'run-1' }),
  )
}

describe('POST /api/salary/runs/[id]/review', () => {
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
    const response = await review()
    expect(response.status).toBe(401)
  })

  it('returns 403 for a viewer', async () => {
    authed()
    vi.mocked(requireWritePermission).mockResolvedValue({
      ok: false,
      response: NextResponse.json({ error: 'Forbidden' }, { status: 403 }),
    } as never)
    const response = await review()
    expect(response.status).toBe(403)
  })

  it('moves a calculated draft run to review', async () => {
    const { enqueueMany, findCalls } = authed()
    enqueueMany([
      { data: CALCULATED_DRAFT }, // salary_runs: the draft
      { data: [rosterRow()] }, // salary_run_employees: calculated roster
      { data: { id: 'run-1', status: 'review' } }, // update draft → review
    ])
    const { status, body } = await parseJsonResponse<{ data: { status: string } }>(await review())
    expect(status).toBe(200)
    expect(body.data.status).toBe('review')
    // The roster read is scoped to the company, not only to the run id.
    expect(findCalls('salary_run_employees', 'eq')).toContainEqual(['company_id', 'company-1'])
    // Not while a calculation's save holds the run: its rows may be half written.
    expect(findCalls('salary_runs', 'is')).toContainEqual(['save_token', null])
  })

  it('moves a calculated empty roster (a nolldeklaration) to review', async () => {
    const { enqueueMany } = authed()
    enqueueMany([
      { data: CALCULATED_DRAFT },
      { data: [] },
      { data: { id: 'run-1', status: 'review' } },
    ])
    const response = await review()
    expect(response.status).toBe(200)
  })

  it('surfaces an F-skatt warning when an employee is unverified', async () => {
    const { enqueueMany } = authed()
    enqueueMany([
      { data: CALCULATED_DRAFT },
      { data: [rosterRow({ employee: { first_name: 'Anna', last_name: 'A', f_skatt_status: 'not_verified' } })] },
      { data: { id: 'run-1', status: 'review' } },
    ])
    const { status, body } = await parseJsonResponse<{ warnings?: string[] }>(await review())
    expect(status).toBe(200)
    expect(body.warnings?.[0]).toContain('F-skatten är inte kontrollerad')
  })

  it('returns 400 when the run is missing or not a draft, and writes nothing', async () => {
    const { enqueueMany, findCalls } = authed()
    enqueueMany([{ data: null }]) // no draft row with this id in the company
    const { status, body } = await parseJsonResponse<{ error: string }>(await review())
    expect(status).toBe(400)
    expect(body.error).toContain('ett utkast')
    expect(findCalls('salary_runs', 'update')).toHaveLength(0)
  })

  it('stops on a failed run read instead of answering "not a draft"', async () => {
    const { enqueueMany, findCalls } = authed()
    enqueueMany([{ data: null, error: { message: 'canceling statement due to statement timeout', code: '57014' } }])
    const response = await review()
    expect(response.status).toBeGreaterThanOrEqual(500)
    expect(findCalls('salary_runs', 'update')).toHaveLength(0)
  })

  it('stops on a failed roster read instead of freezing the run as if no row needed a calculation', async () => {
    const { enqueueMany, findCalls } = authed()
    enqueueMany([
      { data: CALCULATED_DRAFT },
      { data: null, error: { message: 'canceling statement due to statement timeout', code: '57014' } },
      { data: { id: 'run-1', status: 'review' } },
    ])
    const response = await review()
    expect(response.status).toBeGreaterThanOrEqual(500)
    expect(findCalls('salary_runs', 'update')).toHaveLength(0)
  })

  it('returns 400 when the run left draft between the read and the update', async () => {
    const { enqueueMany } = authed()
    enqueueMany([
      { data: CALCULATED_DRAFT },
      { data: [rosterRow()] },
      { data: null, error: { message: 'no rows' } }, // update finds no draft row
      { data: { status: 'approved', save_token: null } }, // the run as it is now
    ])
    const { status, body } = await parseJsonResponse<{ error: string }>(await review())
    expect(status).toBe(400)
    expect(body.error).toContain('ett utkast')
  })

  it("returns 409 while a calculation's save holds the draft, in flight or stopped half-way", async () => {
    const { enqueueMany, findCalls } = authed()
    enqueueMany([
      { data: CALCULATED_DRAFT },
      { data: [rosterRow()] },
      { data: null, error: { message: 'no rows' } }, // update: the save holds the run
      { data: { status: 'draft', save_token: 'save-1' } },
    ])
    const { status, body } = await parseJsonResponse<{ error: string }>(await review())
    expect(status).toBe(409)
    expect(body.error).toContain('beräknas just nu')
    expect(findCalls('salary_runs', 'is')).toContainEqual(['save_token', null])
  })

  it('refuses a draft whose payment date change cleared the calculation (crm#1001)', async () => {
    // The state the payment-date PATCH leaves: calculation_params and the
    // figures stay, every roster row's breakdown is gone.
    const { enqueueMany, findCalls } = authed()
    enqueueMany([
      { data: CALCULATED_DRAFT },
      { data: [rosterRow({ calculation_breakdown: null })] },
    ])
    const response = await review()
    const { status, body } = await parseJsonResponse<{
      error: { code: string; message: string; details: { employees: string[] } }
    }>(response)
    expect(status).toBe(400)
    expect(body.error.code).toBe('SALARY_RUN_NOT_CALCULATED')
    expect(body.error.details.employees).toEqual(['Anna A'])
    // What the run page's toast shows: the reason and the remedy, by name.
    const toast = getErrorMessage(body, { context: 'salary', statusCode: 400 })
    expect(toast).toContain('Beräkningen är inte aktuell för Anna A')
    expect(toast).toContain('beräkna om')
    // The run stays a draft, where it can be calculated again.
    expect(findCalls('salary_runs', 'update')).toHaveLength(0)
  })

  it('refuses a draft everyone was taken off after the calculation, and says that instead of naming nobody', async () => {
    // The fake reads only the columns the route asks for.
    const db = createPayrollFakeDb({
      salary_runs: [{ ...CALCULATED_DRAFT, company_id: 'company-1', total_vacation_accrual: 3600 }],
      salary_run_employees: [],
    })
    vi.mocked(requireAuth).mockResolvedValue({ user: mockUser as never, supabase: db.supabase as never, error: null })

    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(await review())
    expect(status).toBe(400)
    expect(body.error.code).toBe('SALARY_RUN_NOT_CALCULATED')
    expect(getErrorMessage(body, { context: 'salary', statusCode: 400 })).toBe(
      'Lönekörningen har belopp men inga anställda: beräkna om den innan den skickas till granskning.',
    )
    expect(db.rows('salary_runs')[0]?.status).toBe('draft')
  })

  it('names only the employees without a current calculation', async () => {
    const { enqueueMany } = authed()
    enqueueMany([
      { data: CALCULATED_DRAFT },
      {
        data: [
          rosterRow(),
          rosterRow({
            employee_id: 'emp-2',
            calculation_breakdown: null,
            employee: { first_name: 'Erik', last_name: 'E', f_skatt_status: 'a_skatt' },
          }),
        ],
      },
    ])
    const { status, body } = await parseJsonResponse<{
      error: { code: string; details: { employees: string[] } }
    }>(await review())
    expect(status).toBe(400)
    expect(body.error.details.employees).toEqual(['Erik E'])
  })

  it('refuses a draft that was never calculated', async () => {
    const { enqueueMany, findCalls } = authed()
    enqueueMany([
      { data: { ...CALCULATED_DRAFT, calculation_params: null } },
      { data: [rosterRow({ calculation_breakdown: null })] },
    ])
    const response = await review()
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(response)
    expect(status).toBe(400)
    expect(body.error.code).toBe('SALARY_RUN_NOT_CALCULATED')
    expect(getErrorMessage(body, { context: 'salary', statusCode: 400 })).toContain('inte beräknad')
    expect(findCalls('salary_runs', 'update')).toHaveLength(0)
  })
})
