/**
 * Tests for the dashboard /api/salary/employees/[id]/opening-balances route
 * (the employee page's Ingående saldon panel).
 *
 * Runs the route through the real withRouteContext wrapper; mocks auth,
 * company and write permission and injects a queued Supabase mock. The GET
 * must report the booked-run lock even when no balances row exists yet
 * (crm#1788): otherwise the panel renders an editable form for a save the
 * PUT can only answer with 409.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextResponse } from 'next/server'
import { createQueuedMockSupabase, createMockRequest, parseJsonResponse } from '@/tests/helpers'

// Route path ids are uuids: the route answers its 404 to anything else before it reads.
const EMP_1 = 'fcd49043-9489-5813-aacd-a04b3e121e68'

const { supabase, enqueue, reset, findCalls } = createQueuedMockSupabase()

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

vi.mock('@/lib/salary/invalidate-calculation', async (original) => ({
  ...(await original<typeof import('@/lib/salary/invalidate-calculation')>()),
  invalidateRunCalculation: vi.fn(async () => null),
  invalidateRunCalculationAgain: vi.fn(async () => undefined),
}))

vi.mock('@/lib/salary/vacation-ledger', async (original) => ({
  ...(await original<typeof import('@/lib/salary/vacation-ledger')>()),
  syncVacationLedgerForEmployees: vi.fn(async () => ({ ok: true })),
}))

import { syncVacationLedgerForEmployees } from '@/lib/salary/vacation-ledger'
import { GET, PUT } from '../route'

const params = { params: Promise.resolve({ id: EMP_1 }) } as never

const CUTOVER_YEAR = new Date().getFullYear()

const STORED_ROW = {
  id: 'ob-1',
  employee_id: EMP_1,
  cutover_date: `${CUTOVER_YEAR}-01-01`,
  ytd_gross: 0,
  ytd_tax: 0,
  ytd_net: 0,
  vacation_paid_days_remaining: 10,
  vacation_days_taken_this_year: 0,
  vacation_saved_days_by_year: {},
  opening_semester_liability: 0,
  opening_semester_liability_avgifter: 0,
  karens_periods_adjustment: 0,
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-01T00:00:00Z',
}

function get() {
  return createMockRequest(`/api/salary/employees/${EMP_1}/opening-balances`, { method: 'GET' })
}

function put(body: unknown) {
  return createMockRequest(`/api/salary/employees/${EMP_1}/opening-balances`, { method: 'PUT', body })
}

interface GetBody {
  data: { employee_opening_balances_id: string; locked: boolean } | null
  locked: boolean
  locked_by_run_id: string | null
}

describe('GET /api/salary/employees/[id]/opening-balances', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    requireAuthMock.mockResolvedValue({ user: { id: 'user-1' }, supabase })
  })

  it('returns 401 when unauthenticated', async () => {
    requireAuthMock.mockResolvedValue({
      user: null,
      supabase,
      error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    })

    const response = await GET(get(), params)
    expect(response.status).toBe(401)
  })

  it('returns 404 when the employee is not in the company', async () => {
    enqueue({ data: null }) // employee lookup

    const response = await GET(get(), params)
    const { status, body } = await parseJsonResponse<{ code: string }>(response)

    expect(status).toBe(404)
    expect(body.code).toBe('EMPLOYEE_NOT_FOUND')
  })

  it('returns the stored row with its lock state at the top level too (happy path)', async () => {
    enqueue({ data: { id: EMP_1 } }) // employee lookup
    enqueue({ data: STORED_ROW }) // opening balances row
    enqueue({ data: [] }) // booked-run lock lookup: none

    const response = await GET(get(), params)
    const { status, body } = await parseJsonResponse<GetBody>(response)

    expect(status).toBe(200)
    expect(body.data?.employee_opening_balances_id).toBe('ob-1')
    expect(body.data?.locked).toBe(false)
    expect(body.locked).toBe(false)
    expect(body.locked_by_run_id).toBeNull()
  })

  // crm#1788: an employee moved over from another payroll system after the
  // first run here was booked has no row yet, and the form must still know
  // it cannot be saved.
  it('reports the booked-run lock when no balances row exists yet', async () => {
    enqueue({ data: { id: EMP_1 } }) // employee lookup
    enqueue({ data: null }) // no opening balances row
    enqueue({ data: [{ employee_id: EMP_1, salary_run: { id: 'run-1', status: 'booked' } }] })

    const response = await GET(get(), params)
    const { status, body } = await parseJsonResponse<GetBody>(response)

    expect(status).toBe(200)
    expect(body.data).toBeNull()
    expect(body.locked).toBe(true)
    expect(body.locked_by_run_id).toBe('run-1')
    // Scoped to the company and to booked runs: the same lookup the PUT uses.
    expect(findCalls('salary_run_employees', 'eq')).toEqual(
      expect.arrayContaining([
        ['company_id', 'company-1'],
        ['salary_run.status', 'booked'],
      ]),
    )
  })

  it('reports unlocked when no row exists and no run is booked', async () => {
    enqueue({ data: { id: EMP_1 } }) // employee lookup
    enqueue({ data: null }) // no opening balances row
    enqueue({ data: [] }) // no booked runs

    const response = await GET(get(), params)
    const { status, body } = await parseJsonResponse<GetBody>(response)

    expect(status).toBe(200)
    expect(body.data).toBeNull()
    expect(body.locked).toBe(false)
    expect(body.locked_by_run_id).toBeNull()
  })

  it('returns 500 when the lock lookup fails', async () => {
    enqueue({ data: { id: EMP_1 } }) // employee lookup
    enqueue({ data: null }) // no opening balances row
    enqueue({ data: null, error: { message: 'connection failure' } })

    const response = await GET(get(), params)
    expect(response.status).toBe(500)
  })
})

describe('PUT /api/salary/employees/[id]/opening-balances', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    requireAuthMock.mockResolvedValue({ user: { id: 'user-1' }, supabase })
    requireWriteMock.mockResolvedValue({ ok: true })
  })

  it('returns 400 for a cutover date that is not the first of a month', async () => {
    const response = await PUT(put({ cutover_date: `${CUTOVER_YEAR}-01-15` }), params)
    expect(response.status).toBe(400)
  })

  // The rule the GET now surfaces up front stays enforced on the write.
  it('keeps answering 409 OPENING_BALANCES_LOCKED when a booked run exists', async () => {
    enqueue({ data: [{ id: EMP_1, employment_start: '2024-01-01', is_active: true }] }) // employees
    enqueue({ data: [{ employee_id: EMP_1, salary_run: { id: 'run-1', status: 'booked' } }] })
    enqueue({ data: [] }) // no stored row

    const response = await PUT(put({ cutover_date: `${CUTOVER_YEAR}-01-01`, ytd_gross: 280000 }), params)
    const { status, body } = await parseJsonResponse<{ code: string; error: string }>(response)

    expect(status).toBe(409)
    expect(body.code).toBe('OPENING_BALANCES_LOCKED')
    expect(body.error).toContain('ytd_gross')
    expect(findCalls('employee_opening_balances', 'upsert')).toHaveLength(0)
  })

  it('answers 409 when a locked stored row would change anything but the förskott', async () => {
    enqueue({ data: [{ id: EMP_1, employment_start: '2024-01-01', is_active: true }] }) // employees
    enqueue({ data: [{ employee_id: EMP_1, salary_run: { id: 'run-1', status: 'booked' } }] })
    enqueue({ data: [{ ...STORED_ROW, created_by: 'user-0' }] }) // stored row

    const response = await PUT(
      put({ cutover_date: STORED_ROW.cutover_date, vacation_paid_days_remaining: 12, vacation_advance_days_remaining: 5 }),
      params,
    )
    const { status, body } = await parseJsonResponse<{ code: string; error: string }>(response)

    expect(status).toBe(409)
    expect(body.code).toBe('OPENING_BALANCES_LOCKED')
    expect(body.error).toContain('vacation_paid_days_remaining')
    expect(findCalls('employee_opening_balances', 'upsert')).toHaveLength(0)
    expect(syncVacationLedgerForEmployees).not.toHaveBeenCalled()
  })

  it('names the stored cutover date when a locked row is sent another one', async () => {
    enqueue({ data: [{ id: EMP_1, employment_start: '2024-01-01', is_active: true }] }) // employees
    enqueue({ data: [{ employee_id: EMP_1, salary_run: { id: 'run-1', status: 'booked' } }] })
    enqueue({ data: [{ ...STORED_ROW, created_by: 'user-0' }] }) // stored row

    const response = await PUT(
      put({ cutover_date: `${CUTOVER_YEAR}-02-01`, vacation_paid_days_remaining: 10, vacation_advance_days_remaining: 5 }),
      params,
    )
    const { status, body } = await parseJsonResponse<{ code: string; error: string }>(response)

    expect(status).toBe(409)
    expect(body.code).toBe('OPENING_BALANCES_LOCKED')
    expect(body.error).toContain(`cutover_date (stored ${STORED_ROW.cutover_date})`)
    expect(findCalls('employee_opening_balances', 'upsert')).toHaveLength(0)
  })

  it('changes only the förskott on a locked stored row, writing every other figure as stored', async () => {
    enqueue({ data: [{ id: EMP_1, employment_start: '2024-01-01', is_active: true }] }) // employees
    enqueue({ data: [{ employee_id: EMP_1, salary_run: { id: 'run-1', status: 'booked' } }] })
    enqueue({ data: [{ ...STORED_ROW, vacation_saved_days_by_year: { '2025': 0 }, created_by: 'user-0' }] })
    enqueue({ data: [{ ...STORED_ROW, vacation_advance_days_remaining: 5, opening_advance_vacation_debt: 4500, advance_only: false }] })

    // The panel sends the stored figures back, the sparade dagar without the 0 entry.
    const response = await PUT(
      put({
        cutover_date: STORED_ROW.cutover_date,
        vacation_paid_days_remaining: 10,
        vacation_advance_days_remaining: 5,
        opening_advance_vacation_debt: 4500,
      }),
      params,
    )

    expect(response.status).toBe(200)
    const [rows] = findCalls('employee_opening_balances', 'upsert')[0] as [Array<Record<string, unknown>>]
    expect(rows[0]).toMatchObject({
      cutover_date: STORED_ROW.cutover_date,
      vacation_paid_days_remaining: 10,
      // As stored, so the lock trigger sees no change to it.
      vacation_saved_days_by_year: { '2025': 0 },
      vacation_advance_days_remaining: 5,
      opening_advance_vacation_debt: 4500,
      created_by: 'user-0',
    })
    // No row is or was advance_only: the key is left out, so the write works
    // before the migration that adds the column has run.
    expect(rows[0]).not.toHaveProperty('advance_only')
    // The open ledger rows of the booked runs pick up the new förskott pool now.
    expect(syncVacationLedgerForEmployees).toHaveBeenCalledWith(supabase, 'company-1', [EMP_1])
  })

  it('changes the förskott on a locked advance_only row whose stored net is NULL, keeping every other figure as stored', async () => {
    const stored = {
      ...STORED_ROW,
      vacation_paid_days_remaining: 0,
      ytd_net: null,
      vacation_advance_days_remaining: 10,
      advance_only: true,
      created_by: 'user-0',
    }
    enqueue({ data: [{ id: EMP_1, employment_start: '2024-01-01', is_active: true }] }) // employees
    enqueue({ data: [{ employee_id: EMP_1, salary_run: { id: 'run-1', status: 'booked' } }] })
    enqueue({ data: [stored] })
    enqueue({ data: [{ ...stored, opening_advance_vacation_debt: 2000 }] })

    // The caller sends the row back as read, the unknown net as null.
    const response = await PUT(
      put({ cutover_date: STORED_ROW.cutover_date, ytd_net: null, vacation_advance_days_remaining: 10, opening_advance_vacation_debt: 2000 }),
      params,
    )

    expect(response.status).toBe(200)
    const [rows] = findCalls('employee_opening_balances', 'upsert')[0] as [Array<Record<string, unknown>>]
    // NULL stays NULL: the lock trigger compares the row as stored.
    expect(rows[0]).toMatchObject({ ytd_net: null, opening_advance_vacation_debt: 2000, advance_only: true })
  })

  it('gives a locked employee without a row an advance_only row holding only the förskott', async () => {
    enqueue({ data: [{ id: EMP_1, employment_start: '2024-01-01', is_active: true }] }) // employees
    enqueue({ data: [{ employee_id: EMP_1, salary_run: { id: 'run-1', status: 'booked' } }] })
    enqueue({ data: [] }) // no stored row
    enqueue({ data: [{ ...STORED_ROW, vacation_paid_days_remaining: 0, vacation_advance_days_remaining: 30, advance_only: true }] })

    const response = await PUT(
      put({ cutover_date: `${CUTOVER_YEAR}-01-01`, ytd_net: null, vacation_advance_days_remaining: 30, opening_advance_vacation_debt: 41000 }),
      params,
    )

    expect(response.status).toBe(200)
    const [rows] = findCalls('employee_opening_balances', 'upsert')[0] as [Array<Record<string, unknown>>]
    expect(rows[0]).toMatchObject({
      cutover_date: `${CUTOVER_YEAR}-01-01`,
      ytd_gross: 0,
      ytd_net: 0,
      vacation_paid_days_remaining: 0,
      vacation_saved_days_by_year: {},
      vacation_as_of_date: null,
      vacation_advance_days_remaining: 30,
      opening_advance_vacation_debt: 41000,
      advance_only: true,
      created_by: 'user-1',
    })
  })

  // Förskottsskuld matters for five years (Semesterlagen 29 a §): a locked
  // row re-sends its stored date, which the year rule no longer covers.
  it('changes the förskott on a locked row whose cutover lies two years back, created_by NULL as stored', async () => {
    const oldCutover = `${CUTOVER_YEAR - 2}-09-01`
    enqueue({ data: [{ id: EMP_1, employment_start: '2020-01-01', is_active: true }] }) // employees
    enqueue({ data: [{ employee_id: EMP_1, salary_run: { id: 'run-1', status: 'booked' } }] })
    enqueue({ data: [{ ...STORED_ROW, cutover_date: oldCutover, created_by: null }] })
    enqueue({ data: [{ ...STORED_ROW, cutover_date: oldCutover, opening_advance_vacation_debt: 2000 }] })

    const response = await PUT(
      put({ cutover_date: oldCutover, vacation_paid_days_remaining: 10, opening_advance_vacation_debt: 2000 }),
      params,
    )

    expect(response.status).toBe(200)
    const [rows] = findCalls('employee_opening_balances', 'upsert')[0] as [Array<Record<string, unknown>>]
    // The trigger compares created_by too: NULL must stay NULL, not become the caller.
    expect(rows[0]).toMatchObject({ cutover_date: oldCutover, opening_advance_vacation_debt: 2000, created_by: null })
  })

  it('still refuses a written cutover date outside the current or previous year', async () => {
    enqueue({ data: [{ id: EMP_1, employment_start: '2020-01-01', is_active: true }] }) // employees
    enqueue({ data: [] }) // no booked run
    enqueue({ data: [] }) // no stored row

    const response = await PUT(put({ cutover_date: `${CUTOVER_YEAR - 2}-09-01` }), params)

    expect(response.status).toBe(400)
    expect(JSON.stringify(await response.json())).toContain('current or the previous year')
    expect(findCalls('employee_opening_balances', 'upsert')).toHaveLength(0)
  })

  it('lets a mid-month hire get förskott dated the first of the hire month', async () => {
    enqueue({ data: [{ id: EMP_1, employment_start: `${CUTOVER_YEAR}-01-15`, is_active: true }] }) // employees
    enqueue({ data: [{ employee_id: EMP_1, salary_run: { id: 'run-1', status: 'booked' } }] })
    enqueue({ data: [] }) // no stored row
    enqueue({ data: [{ ...STORED_ROW, vacation_advance_days_remaining: 25, advance_only: true }] })

    const response = await PUT(
      put({ cutover_date: `${CUTOVER_YEAR}-01-01`, vacation_advance_days_remaining: 25 }),
      params,
    )

    expect(response.status).toBe(200)
    const [rows] = findCalls('employee_opening_balances', 'upsert')[0] as [Array<Record<string, unknown>>]
    expect(rows[0]).toMatchObject({ cutover_date: `${CUTOVER_YEAR}-01-01`, advance_only: true })
  })

  it('keeps a full cutover row on or after the employment start day', async () => {
    enqueue({ data: [{ id: EMP_1, employment_start: `${CUTOVER_YEAR}-01-15`, is_active: true }] }) // employees
    enqueue({ data: [] }) // no booked run
    enqueue({ data: [] }) // no stored row

    const response = await PUT(put({ cutover_date: `${CUTOVER_YEAR}-01-01`, ytd_gross: 1000 }), params)

    expect(response.status).toBe(400)
    expect(JSON.stringify(await response.json())).toContain('employment_start')
    expect(findCalls('employee_opening_balances', 'upsert')).toHaveLength(0)
  })
})
