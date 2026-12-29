/**
 * Executor tests for the payroll gap-closure pending operations:
 * update_payslip_line + register_absence (1.7).
 *
 * Executors are private to commit.ts and reached through
 * commitPendingOperation (same pattern as dimension-value-executor.test.ts).
 * Staging-side coverage lives in
 * extensions/general/mcp-server/__tests__/payroll-staged-tools.test.ts.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { JAMKNING_ROW_INCOMPLETE } from '@/lib/salary/jamkning-rules'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { eventBus } from '@/lib/events'
import type { PendingOperation } from '@/types'

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(),
  createServiceClient: vi.fn(),
}))

const mockCloseYear = vi.fn()
vi.mock('@/lib/salary/semesterberedning', () => ({
  previewVacationYearClose: vi.fn(),
  commitVacationYearClose: (...a: unknown[]) => mockCloseYear(...a),
}))

const mockAdvanceAndBook = vi.fn()
vi.mock('@/lib/salary/book-run', () => ({
  advanceAndBookSalaryRun: (...a: unknown[]) => mockAdvanceAndBook(...a),
  bookPaidSalaryRun: vi.fn(),
}))

const mockGenerateAgi = vi.fn()
vi.mock('@/lib/salary/agi/generate-declaration', () => ({
  generateAgiDeclaration: (...a: unknown[]) => mockGenerateAgi(...a),
}))

const mockCreateRun = vi.fn()
vi.mock('@/lib/salary/create-run', async () => {
  const actual = await vi.importActual<typeof import('@/lib/salary/create-run')>('@/lib/salary/create-run')
  return { ...actual, createSalaryRunWithEmployees: (...a: unknown[]) => mockCreateRun(...a) }
})

import { BookkeepingDatabaseError } from '@/lib/bookkeeping/errors'
import { commitPendingOperation } from '../commit'

import { invalidateRunCalculation } from '@/lib/salary/invalidate-calculation'

// The step every input write takes has its own suite (invalidate-calculation.test.ts).
vi.mock('@/lib/salary/invalidate-calculation', async (original) => ({
  ...(await original<typeof import('@/lib/salary/invalidate-calculation')>()),
  invalidateRunCalculation: vi.fn(async () => null),
  invalidateRegisterReaders: vi.fn(async () => ({ ok: true, spared: [] })),
  invalidateRunCalculationAgain: vi.fn(async () => undefined),
}))

function makePendingOp(overrides: Partial<PendingOperation>): PendingOperation {
  return {
    id: 'op-1',
    user_id: 'user-1',
    company_id: 'company-1',
    operation_type: 'update_payslip_line',
    status: 'pending',
    title: 'test',
    params: {},
    preview_data: {},
    result_data: null,
    actor_type: 'user',
    actor_id: null,
    actor_label: null,
    risk_level: 'medium',
    created_at: '2026-07-13T00:00:00Z',
    resolved_at: null,
    updated_at: '2026-07-13T00:00:00Z',
    ...overrides,
  } as PendingOperation
}

beforeEach(() => {
  vi.clearAllMocks()
  eventBus.clear()
})

describe('commitPendingOperation: create_salary_run', () => {
  const CREATED = {
    run: { id: 'run-new' },
    employeeCount: 2,
    deviationWindow: { start: '2026-03-01', end: '2026-03-31' },
  }
  const BASE_PARAMS = {
    period_year: 2026,
    period_month: 3,
    payment_date: '2026-03-25',
    deviation_period_start: '2026-03-01',
    deviation_period_end: '2026-03-31',
  }

  it('creates the run in the series the approver saw at staging', async () => {
    mockCreateRun.mockResolvedValue(CREATED)
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: null, error: null }) // finalize

    const op = makePendingOp({
      operation_type: 'create_salary_run',
      params: { ...BASE_PARAMS, voucher_series: 'K' },
    })
    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).toBe('committed')
    expect(mockCreateRun).toHaveBeenCalledWith(
      supabase,
      'company-1',
      'user-1',
      expect.objectContaining({ periodYear: 2026, periodMonth: 3, voucherSeries: 'K' }),
    )
  })

  it("commits an operation staged before the series was staged: the service resolves the company's series", async () => {
    mockCreateRun.mockResolvedValue(CREATED)
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: null, error: null }) // finalize

    // The pre-fix params shape: no voucher_series key at all.
    const op = makePendingOp({ operation_type: 'create_salary_run', params: { ...BASE_PARAMS } })
    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).toBe('committed')
    expect(result.data).toMatchObject({ salary_run_id: 'run-new', employee_count: 2 })
    const passed = mockCreateRun.mock.calls[0][3] as Record<string, unknown>
    expect(passed.voucherSeries).toBeUndefined()
  })

  it('ignores a staged series that is not one letter A-Z', async () => {
    mockCreateRun.mockResolvedValue(CREATED)
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: null, error: null }) // finalize

    const op = makePendingOp({
      operation_type: 'create_salary_run',
      params: { ...BASE_PARAMS, voucher_series: 'kk' },
    })
    await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    const passed = mockCreateRun.mock.calls[0][3] as Record<string, unknown>
    expect(passed.voucherSeries).toBeUndefined()
  })
})

describe('commitPendingOperation: update_payslip_line', () => {
  const LINE_ROW = {
    id: 'line-1',
    salary_run_employee_id: 'sre-1',
    company_id: 'company-1',
    item_type: 'bonus',
    description: 'Kvartalsbonus',
    quantity: null,
    unit_price: null,
    amount: 5000,
    is_taxable: true,
    is_avgift_basis: true,
    is_vacation_basis: true,
    is_gross_deduction: false,
    is_net_deduction: false,
    account_number: '7210',
    sort_order: 0,
    created_at: '',
    updated_at: '',
    salary_run_employee: { salary_run_id: 'run-1' },
  }

  it('applies the patch through the shared service (happy path)', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: { id: 'run-1', status: 'draft' } }) // service draft gate
    enqueue({ data: LINE_ROW }) // service loadLineInRun
    enqueue({ data: { ...LINE_ROW, amount: 5500, salary_run_employee: undefined } }) // update
    enqueue({ data: null, error: null }) // finalize

    const op = makePendingOp({
      params: { salary_run_id: 'run-1', salary_line_item_id: 'line-1', patch: { amount: 5500 } },
    })
    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).toBe('committed')
    expect(result.data).toMatchObject({
      salary_line_item_id: 'line-1',
      salary_run_id: 'run-1',
      amount: 5500,
    })
  })

  it('fails cleanly when the run advanced between staging and approval', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: { id: 'run-1', status: 'approved' } }) // draft gate trips
    enqueue({ data: null, error: null }) // finalize (failed)

    const op = makePendingOp({
      params: { salary_run_id: 'run-1', salary_line_item_id: 'line-1', patch: { amount: 5500 } },
    })
    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).toBe('failed')
    expect(result.error).toMatch(/utkast/)
  })

  it('rejects an empty patch with 400', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: null, error: null }) // finalize (failed)

    const op = makePendingOp({
      params: { salary_run_id: 'run-1', salary_line_item_id: 'line-1', patch: {} },
    })
    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).toBe('failed')
    expect(result.http_status).toBe(400)
  })
})

describe('commitPendingOperation: set_run_salary', () => {
  const SRE_ROW = {
    id: 'sre-1',
    employee_id: 'emp-1',
    salary_type: 'monthly',
    employment_degree: 100,
    monthly_salary: 30000,
  }

  it('writes the per-run salary through the shared service (happy path)', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: { id: 'run-1', status: 'draft' } }) // service draft gate
    enqueue({ data: SRE_ROW }) // service sre lookup
    enqueue({ data: null }) // sre update
    enqueue({ data: null }) // display-line update
    enqueue({ data: null, error: null }) // finalize

    const op = makePendingOp({
      operation_type: 'set_run_salary',
      params: { salary_run_id: 'run-1', employee_id: 'emp-1', monthly_salary: 45000 },
    })
    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).toBe('committed')
    expect(result.data).toMatchObject({
      salary_run_id: 'run-1',
      employee_id: 'emp-1',
      previous_monthly_salary: 30000,
      monthly_salary: 45000,
    })
  })

  it('fails cleanly when the run advanced between staging and approval', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: { id: 'run-1', status: 'review' } }) // draft gate trips
    enqueue({ data: null, error: null }) // finalize (failed)

    const op = makePendingOp({
      operation_type: 'set_run_salary',
      params: { salary_run_id: 'run-1', employee_id: 'emp-1', monthly_salary: 45000 },
    })
    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).toBe('failed')
  })

  it('rejects missing params with 400', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: null, error: null }) // finalize (failed)

    const op = makePendingOp({
      operation_type: 'set_run_salary',
      params: { salary_run_id: 'run-1', employee_id: 'emp-1' },
    })
    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).toBe('failed')
    expect(result.http_status).toBe(400)
  })
})

describe('commitPendingOperation: set_run_salary (hours_worked)', () => {
  it('writes the per-run hours through the shared service', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: { id: 'run-1', status: 'draft', period_year: 2026, period_month: 3 } }) // draft gate
    enqueue({ data: { id: 'sre-2', employee_id: 'emp-2', salary_type: 'hourly', employment_degree: 100, monthly_salary: 0, hours_worked: null } })
    enqueue({ data: [] }) // no calendar days
    enqueue({ data: { hourly_rate: 200 } }) // employees.hourly_rate
    enqueue({ data: null }) // sre update
    enqueue({ data: null }) // Timlön line update
    enqueue({ data: null, error: null }) // finalize

    const op = makePendingOp({
      operation_type: 'set_run_salary',
      params: { salary_run_id: 'run-1', employee_id: 'emp-2', hours_worked: 160 },
    })
    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).toBe('committed')
    expect(result.data).toMatchObject({
      salary_run_id: 'run-1',
      employee_id: 'emp-2',
      previous_hours_worked: null,
      hours_worked: 160,
    })
  })

  it('rejects both fields at once with 400', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: null, error: null }) // finalize (failed)

    const op = makePendingOp({
      operation_type: 'set_run_salary',
      params: { salary_run_id: 'run-1', employee_id: 'emp-2', monthly_salary: 1000, hours_worked: 10 },
    })
    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).toBe('failed')
    expect(result.http_status).toBe(400)
  })
})

describe('commitPendingOperation: update_salary_run', () => {
  const RUN_ROW = {
    id: 'run-1',
    status: 'draft',
    period_year: 2026,
    period_month: 3,
    payment_date: '2026-03-25',
    voucher_series: 'L',
    notes: null,
  }

  it('applies the header patch through the shared service (happy path)', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: RUN_ROW }) // service draft gate + current values
    enqueue({ data: { ...RUN_ROW, payment_date: '2026-03-23' } }) // optimistic-locked update
    enqueue({ data: null, error: null }) // roster calculation_breakdown clear
    enqueue({ data: null, error: null }) // finalize

    const op = makePendingOp({
      operation_type: 'update_salary_run',
      params: { salary_run_id: 'run-1', patch: { payment_date: '2026-03-23' } },
    })
    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).toBe('committed')
    expect(result.data).toMatchObject({
      salary_run_id: 'run-1',
      payment_date: '2026-03-23',
      changes: { payment_date: '2026-03-23' },
    })
  })

  it('re-clears breakdowns when retried with the already-applied date (partial-failure retry)', async () => {
    // After a partial failure a retry sees the new date as current. The clear
    // must run anyway: it is gated on the date being SUPPLIED, never on it
    // differing from the stored value.
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: { ...RUN_ROW, payment_date: '2026-03-23' } }) // run already carries the new date
    enqueue({ data: { ...RUN_ROW, payment_date: '2026-03-23' } }) // header update no-ops successfully
    enqueue({ data: null, error: null }) // finalize

    const op = makePendingOp({
      operation_type: 'update_salary_run',
      params: { salary_run_id: 'run-1', patch: { payment_date: '2026-03-23' } },
    })
    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).toBe('committed')
    expect(invalidateRunCalculation).toHaveBeenCalledWith(supabase, 'company-1', { salaryRunId: 'run-1' })
  })

  it('commits a payment_date in the month after the period (lön i efterskott, #2191)', async () => {
    // The AGI redovisningsperiod follows payment_date, so a March run paid
    // in April is declared for April; no period guard refuses it.
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: RUN_ROW }) // draft gate passes; period is 2026-03
    enqueue({ data: { ...RUN_ROW, payment_date: '2026-04-05' } }) // optimistic-locked update
    enqueue({ data: null, error: null }) // finalize

    const op = makePendingOp({
      operation_type: 'update_salary_run',
      params: { salary_run_id: 'run-1', patch: { payment_date: '2026-04-05' } },
    })
    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).toBe('committed')
    expect(result.data).toMatchObject({ payment_date: '2026-04-05' })
  })

  it('fails when the calculation-invalidation clear errors (guard is not best-effort)', async () => {
    vi.mocked(invalidateRunCalculation).mockResolvedValueOnce({
      ok: false,
      code: 'INTERNAL_ERROR',
      details: { message: 'connection reset' },
    })
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: RUN_ROW }) // service draft gate + current values
    enqueue({ data: null, error: null }) // finalize (failed)

    const op = makePendingOp({
      operation_type: 'update_salary_run',
      params: { salary_run_id: 'run-1', patch: { payment_date: '2026-03-23' } },
    })
    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).toBe('failed')
  })

  it('fails cleanly when the run advanced between staging and approval', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: { ...RUN_ROW, status: 'review' } }) // draft gate trips
    enqueue({ data: null, error: null }) // finalize (failed)

    const op = makePendingOp({
      operation_type: 'update_salary_run',
      params: { salary_run_id: 'run-1', patch: { payment_date: '2026-03-23' } },
    })
    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).toBe('failed')
    expect(result.error).toMatch(/utkast/)
    expect(result.http_status).toBe(400)
  })

  it('fails cleanly when the optimistic lock loses the race (update matches no row)', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: RUN_ROW }) // draft gate passes
    enqueue({ data: null }) // status flipped mid-flight: locked update hits nothing
    enqueue({ data: null, error: null }) // finalize (failed)

    const op = makePendingOp({
      operation_type: 'update_salary_run',
      params: { salary_run_id: 'run-1', patch: { payment_date: '2026-03-23' } },
    })
    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).toBe('failed')
    expect(result.error).toMatch(/utkast/)
  })

  it('auto-rejects with 404 when the run does not exist for this company', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: null }) // company-scoped lookup misses
    enqueue({ data: null, error: null }) // finalize (rejected)

    const op = makePendingOp({
      operation_type: 'update_salary_run',
      params: { salary_run_id: 'run-foreign', patch: { payment_date: '2026-03-23' } },
    })
    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    // 404s are auto-rejected by the dispatcher (the run is gone; re-stage).
    expect(result.status).toBe('rejected')
    expect(result.http_status).toBe(404)
  })

  it('rejects a missing patch with 400', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: null, error: null }) // finalize (failed)

    const op = makePendingOp({
      operation_type: 'update_salary_run',
      params: { salary_run_id: 'run-1' },
    })
    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).toBe('failed')
    expect(result.http_status).toBe(400)
  })

  it('rejects an invalid voucher_series with 400 before any write', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: null, error: null }) // finalize (failed): validation trips pre-query

    const op = makePendingOp({
      operation_type: 'update_salary_run',
      params: { salary_run_id: 'run-1', patch: { voucher_series: 'AB' } },
    })
    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).toBe('failed')
    expect(result.http_status).toBe(400)
  })
})

/** March 2026 pay month, calculated, legacy NULL window: locks 2026-03-01..31. */
const REVIEW_RUN_MARCH = {
  id: 'run-mar',
  status: 'review',
  period_year: 2026,
  period_month: 3,
  deviation_period_start: null,
  deviation_period_end: null,
}

describe('commitPendingOperation: register_absence', () => {
  it('upserts the expanded range through the shared service (happy path)', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: { id: 'emp-1' } }) // service assertEmployee
    enqueue({ data: [] }) // register lock lookup: no locking runs
    enqueue({ data: [] }) // register lock: nothing registered on the days
    enqueue({
      data: [
        { id: 'a1', absence_date: '2026-03-02', absence_type: 'sick', hours: 8, notes: null, salary_run_employee_id: null, created_at: '', updated_at: '' },
        { id: 'a2', absence_date: '2026-03-03', absence_type: 'sick', hours: 8, notes: null, salary_run_employee_id: null, created_at: '', updated_at: '' },
      ],
    }) // bulk upsert
    enqueue({ data: null, error: null }) // finalize

    const op = makePendingOp({
      operation_type: 'register_absence',
      params: {
        employee_id: 'emp-1',
        from: '2026-03-02',
        to: '2026-03-03',
        absence_type: 'sick',
        hours_per_day: 8,
        notes: null,
        include_weekends: false,
      },
    })
    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).toBe('committed')
    expect(result.data).toMatchObject({
      employee_id: 'emp-1',
      absence_type: 'sick',
      day_count: 2,
    })
  })

  it('carries late days to the later run the staged operation names', async () => {
    const { supabase, enqueue, findCall } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: { id: 'emp-1' } }) // service assertEmployee
    enqueue({
      data: [
        { id: 'run-oct', status: 'booked', period_year: 2026, period_month: 10, deviation_period_start: '2026-10-01', deviation_period_end: '2026-10-31', agi_submitted_at: null, corrects_run_id: null },
        { id: 'run-nov', status: 'draft', period_year: 2026, period_month: 11, deviation_period_start: '2026-11-01', deviation_period_end: '2026-11-30', agi_submitted_at: null, corrects_run_id: null },
      ],
    }) // register lock lookup: October is booked
    enqueue({ data: [] }) // register lock: nothing registered on the days
    enqueue({ data: [{ salary_run_id: 'run-nov', salary_type: 'monthly' }, { salary_run_id: 'run-oct', salary_type: 'monthly' }] }) // on November; October paid the employee monthly
    enqueue({ data: { salary_calculation_policy: {} } }) // the calculation conventions
    enqueue({ data: [{ id: 'a1', absence_date: '2026-10-19', absence_type: 'parental', hours: 8 }] }) // bulk upsert
    enqueue({ data: null, error: null }) // finalize

    const op = makePendingOp({
      operation_type: 'register_absence',
      params: {
        employee_id: 'emp-1',
        from: '2026-10-19',
        to: '2026-10-19',
        absence_type: 'parental',
        hours_per_day: null,
        notes: null,
        include_weekends: false,
        carried_to_run_id: 'run-nov',
      },
    })
    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).toBe('committed')
    expect(findCall('salary_absence_days', 'upsert')?.[0]).toEqual([
      expect.objectContaining({ absence_date: '2026-10-19', carried_to_run_id: 'run-nov' }),
    ])
  })

  it('resolves a day without stated hours from the employee, not from the door', async () => {
    const { supabase, enqueue, findCall } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: { id: 'emp-1', hours_per_week: 20, workdays_per_week: 5 } }) // service assertEmployee
    enqueue({ data: [] }) // register lock lookup: no locking runs
    enqueue({ data: [] }) // register lock: nothing registered on the days
    enqueue({ data: [] }) // bulk upsert
    enqueue({ data: null, error: null }) // finalize

    const op = makePendingOp({
      operation_type: 'register_absence',
      params: {
        employee_id: 'emp-1',
        from: '2026-03-02',
        to: '2026-03-02',
        absence_type: 'sick',
        hours_per_day: null,
        notes: null,
        include_weekends: false,
      },
    })
    await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(findCall('salary_absence_days', 'upsert')?.[0]).toEqual([expect.objectContaining({ hours: 4 })])
  })

  it('maps the 24h-cap trigger to a clean 409 failure', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: { id: 'emp-1' } }) // assertEmployee
    enqueue({ data: [] }) // register lock lookup: no locking runs
    enqueue({ data: [] }) // register lock: nothing registered on the days
    enqueue({ data: null, error: { code: '23514', message: 'Total tid över 24h' } }) // upsert trips trigger
    enqueue({ data: null, error: null }) // finalize (failed)

    const op = makePendingOp({
      operation_type: 'register_absence',
      params: { employee_id: 'emp-1', from: '2026-03-02', to: '2026-03-02', absence_type: 'sick' },
    })
    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    // 409 is a client-state conflict: the dispatcher rejects the op (fix the
    // day's hours and re-stage) rather than marking it transiently failed.
    expect(result.status).toBe('rejected')
    expect(result.http_status).toBe(409)
  })

  it('logs the PG details and persists a sanitized error_code when the upsert fails', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
      enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
      enqueue({ data: { id: 'emp-1' } }) // assertEmployee
      enqueue({ data: [] }) // register lock lookup: no locking runs
      enqueue({ data: [] }) // register lock: nothing registered on the days
      enqueue({
        data: null,
        error: {
          code: '42501',
          message:
            'new row violates row-level security policy for table "salary_absence_franvaro_audit"',
        },
      }) // upsert denied (the franvaro audit-trigger bug)
      enqueue({ data: null, error: null }) // finalize (failed)

      const op = makePendingOp({
        operation_type: 'register_absence',
        params: { employee_id: 'emp-1', from: '2026-03-02', to: '2026-03-02', absence_type: 'parental' },
      })
      const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

      expect(result.status).toBe('failed')
      expect(result.http_status).toBe(500)
      expect(result.code).toBe('DB_PERMISSION_DENIED')
      // The op row keeps the structured code so the failure mode is
      // diagnosable later, but never the raw PG text.
      const updates = findCalls('pending_operations', 'update')
      const finalize = updates[updates.length - 1]![0] as { result_data?: Record<string, unknown> }
      expect(finalize.result_data).toMatchObject({
        error_code: 'DB_PERMISSION_DENIED',
        http_status: 500,
      })
      expect(JSON.stringify(finalize.result_data)).not.toContain('row-level security')
      // The raw PG message goes to the log: it is persisted nowhere else.
      const logged = consoleError.mock.calls.map((c) => c.join(' ')).join('\n')
      expect(logged).toContain('register_absence commit failed')
      expect(logged).toContain('row-level security')
    } finally {
      consoleError.mockRestore()
    }
  })

  it('rejects with 409 SALARY_REGISTER_DATES_LOCKED_BY_RUN, naming the run, when a calculated run already read the dates', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
      enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
      enqueue({ data: { id: 'emp-1' } }) // assertEmployee
      enqueue({ data: [REVIEW_RUN_MARCH] }) // register lock lookup: March is calculated
      enqueue({ data: [] }) // register lock: nothing registered on the days
      enqueue({ data: null, error: null }) // finalize (rejected)

      const op = makePendingOp({
        operation_type: 'register_absence',
        params: { employee_id: 'emp-1', from: '2026-03-02', to: '2026-03-03', absence_type: 'sick' },
      })
      const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

      // A client-state conflict like the 24h cap: the op is rejected, not
      // transiently failed. The message names the run and the dates so the
      // agent can revert it to draft.
      expect(result.status).toBe('rejected')
      expect(result.http_status).toBe(409)
      expect(result.code).toBe('SALARY_REGISTER_DATES_LOCKED_BY_RUN')
      expect(result.error).toContain('Återställ den till utkast')
      expect(result.error).toContain('run-mar')
      expect(result.error).toContain('2026-03')
      expect(result.error).toContain('2026-03-02 till 2026-03-03')
      // Nothing was written to the register.
      expect(findCalls('salary_absence_days', 'upsert')).toHaveLength(0)
    } finally {
      consoleError.mockRestore()
    }
  })
})

describe('commitPendingOperation: book_salary_run', () => {
  it('books through the shared advance-walk service (happy path)', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: null, error: null }) // finalize

    mockAdvanceAndBook.mockResolvedValue({
      ok: true,
      data: {
        run: { period_year: 2026, period_month: 6, status: 'booked' },
        entryIds: ['je-1', 'je-2'],
        nollkorning: false,
        warnings: ['Anna Svensson: E-post saknas, lönebesked kan inte skickas'],
      },
    })

    const op = makePendingOp({
      operation_type: 'book_salary_run',
      risk_level: 'high',
      params: { salary_run_id: 'run-1' },
    })
    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).toBe('committed')
    expect(result.data).toMatchObject({
      salary_run_id: 'run-1',
      status: 'booked',
      period: '2026-06',
      journal_entry_ids: ['je-1', 'je-2'],
    })
    expect(mockAdvanceAndBook).toHaveBeenCalledWith(
      supabase,
      expect.objectContaining({ companyId: 'company-1', userId: 'user-1', salaryRunId: 'run-1' }),
    )
  })

  it('hands the staged confirmation of an early payout to the service, and only that (crm#1216)', async () => {
    for (const [params, expected] of [
      [{ salary_run_id: 'run-1', confirm_payment_date_ahead: true }, true],
      [{ salary_run_id: 'run-1' }, false],
      [{ salary_run_id: 'run-1', confirm_payment_date_ahead: 'true' }, false],
    ] as const) {
      mockAdvanceAndBook.mockReset()
      const { supabase, enqueue } = createQueuedMockSupabase()
      enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
      enqueue({ data: null, error: null }) // finalize
      mockAdvanceAndBook.mockResolvedValue({
        ok: true,
        data: { run: { status: 'booked' }, entryIds: ['je-1'], nollkorning: false, warnings: [] },
      })

      const op = makePendingOp({ operation_type: 'book_salary_run', risk_level: 'high', params })
      await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

      expect(mockAdvanceAndBook).toHaveBeenCalledWith(
        supabase,
        expect.objectContaining({ salaryRunId: 'run-1', confirmPaymentDateAhead: expected }),
      )
    }
  })

  it('fails an unconfirmed early payout with the 422 refusal, posting nothing', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: null, error: null }) // finalize (failed)
    mockAdvanceAndBook.mockResolvedValue({
      ok: false,
      code: 'SALARY_RUN_PAYMENT_DATE_AHEAD_UNCONFIRMED',
      details: { payment_date: '2999-12-31', today: '2026-10-15' },
    })

    const op = makePendingOp({ operation_type: 'book_salary_run', risk_level: 'high', params: { salary_run_id: 'run-1' } })
    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).toBe('failed')
    expect(result.http_status).toBe(422)
    expect(result.error).toMatch(/utbetalningsdag har inte kommit än/)
  })

  it('rejects cleanly when the run was already booked between staging and approval', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: null, error: null }) // finalize (failed)

    mockAdvanceAndBook.mockResolvedValue({ ok: false, code: 'SALARY_RUN_ALREADY_BOOKED' })

    const op = makePendingOp({
      operation_type: 'book_salary_run',
      risk_level: 'high',
      params: { salary_run_id: 'run-1' },
    })
    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).toBe('rejected')
    expect(result.http_status).toBe(409)
    expect(result.error).toMatch(/redan bokförd/)
  })

  it('keeps the op pending on 409 SALARY_RUN_BOOKING_IN_PROGRESS: nothing was posted, so it can be approved again (#3251)', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: null, error: null }) // release back to pending

    mockAdvanceAndBook.mockResolvedValue({ ok: false, code: 'SALARY_RUN_BOOKING_IN_PROGRESS' })

    const op = makePendingOp({
      operation_type: 'book_salary_run',
      risk_level: 'high',
      params: { salary_run_id: 'run-1' },
    })
    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).toBe('failed')
    expect(result.operation_status).toBe('pending')
    expect(result.http_status).toBe(409)
    expect(result.code).toBe('SALARY_RUN_BOOKING_IN_PROGRESS')
    expect(result.error).toMatch(/håller redan på att bokföras/)
    const updates = findCalls('pending_operations', 'update')
    expect(updates).toContainEqual([{ status: 'pending' }])
    expect(updates.some((args) => (args[0] as { status?: string }).status === 'rejected')).toBe(false)
  })

  // Next year's first run, approved before that year exists: the walk refuses
  // before anything moves (bookingPeriodRefusal). The app's single approval
  // used to close the proposal; the person now creates the year and approves
  // the same proposal again (fixable-refusals.ts).
  it("keeps the proposal for the app's single approval on 400 NO_OPEN_PERIOD_FOR_DATE, so it is approved again once the fiscal year exists", async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: null, error: null }) // back to pending
    mockAdvanceAndBook.mockResolvedValue({ ok: false, code: 'NO_OPEN_PERIOD_FOR_DATE', details: { date: '2027-01-25' } })

    const op = makePendingOp({ operation_type: 'book_salary_run', risk_level: 'high', params: { salary_run_id: 'run-1' } })
    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op, {
      commitMethod: 'user_accept',
      keepFixableRefusals: true,
    })

    expect(result).toMatchObject({
      status: 'failed',
      operation_status: 'pending',
      http_status: 400,
      code: 'NO_OPEN_PERIOD_FOR_DATE',
    })
    expect(result.error).toMatch(/Skapa eller öppna räkenskapsåret först/)
    expect(findCalls('pending_operations', 'update').map(([row]) => (row as { status?: string }).status)).toEqual([
      'committing',
      'pending',
    ])
  })

  it('still closes it for an agent, which stages the booking again once the fiscal year exists', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: null, error: null }) // closed as failed
    mockAdvanceAndBook.mockResolvedValue({ ok: false, code: 'NO_OPEN_PERIOD_FOR_DATE', details: { date: '2027-01-25' } })

    const op = makePendingOp({ operation_type: 'book_salary_run', risk_level: 'high', params: { salary_run_id: 'run-1' } })
    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op, { commitMethod: 'api_key' })

    expect(result).toMatchObject({ status: 'failed', operation_status: 'rejected', http_status: 400, code: 'NO_OPEN_PERIOD_FOR_DATE' })
    expect(findCalls('pending_operations', 'update').map(([row]) => (row as { status?: string }).status)).toEqual([
      'committing',
      'rejected',
    ])
  })

  it('answers 409 with the vouchers to reverse when the run has posted vouchers that do not match', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: null, error: null }) // finalize (failed)

    const { SalaryRunPartiallyBookedError } = await import('@/lib/salary/salary-entries')
    mockAdvanceAndBook.mockRejectedValue(
      new SalaryRunPartiallyBookedError([{ id: 'je-7', voucher_series: 'L', voucher_number: 7 }]),
    )

    const op = makePendingOp({
      operation_type: 'book_salary_run',
      risk_level: 'high',
      params: { salary_run_id: 'run-1' },
    })
    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).toBe('rejected')
    expect(result.http_status).toBe(409)
    expect(result.error).toContain('(L7)')
  })
})

describe('commitPendingOperation: delete_absence', () => {
  it('deletes the range through the shared service (happy path)', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: { id: 'emp-1' } }) // service assertEmployee
    enqueue({ data: [] }) // register lock lookup: no locking runs
    enqueue({ data: null, count: 3 }) // delete with count
    enqueue({ data: null, error: null }) // finalize

    const op = makePendingOp({
      operation_type: 'delete_absence',
      params: { employee_id: 'emp-1', from: '2026-03-02', to: '2026-03-06', absence_type: 'sick' },
    })
    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).toBe('committed')
    expect(result.data).toMatchObject({
      employee_id: 'emp-1',
      absence_type: 'sick',
      deleted_count: 3,
    })
  })

  it('fails cleanly for an unknown employee', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: null }) // assertEmployee misses
    enqueue({ data: null, error: null }) // finalize (failed)

    const op = makePendingOp({
      operation_type: 'delete_absence',
      params: { employee_id: 'emp-x', from: '2026-03-02', to: '2026-03-06' },
    })
    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).not.toBe('committed')
    expect(result.error).toBeDefined()
  })

  it('logs the PG details and persists a sanitized error_code when the delete fails', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
      enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
      enqueue({ data: { id: 'emp-1' } }) // assertEmployee
      enqueue({ data: [] }) // register lock lookup: no locking runs
      enqueue({ data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } }) // delete fails
      enqueue({ data: null, error: null }) // finalize (failed)

      const op = makePendingOp({
        operation_type: 'delete_absence',
        params: { employee_id: 'emp-1', from: '2026-03-02', to: '2026-03-06' },
      })
      const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

      expect(result.status).toBe('failed')
      expect(result.code).toBe('INTERNAL_ERROR')
      const updates = findCalls('pending_operations', 'update')
      const finalize = updates[updates.length - 1]![0] as { result_data?: Record<string, unknown> }
      expect(finalize.result_data).toMatchObject({ error_code: 'INTERNAL_ERROR' })
      const logged = consoleError.mock.calls.map((c) => c.join(' ')).join('\n')
      expect(logged).toContain('delete_absence commit failed')
      expect(logged).toContain('statement timeout')
    } finally {
      consoleError.mockRestore()
    }
  })

  it('rejects with 409 SALARY_REGISTER_DATES_LOCKED_BY_RUN when the range overlaps a calculated run, deleting nothing', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
      enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
      enqueue({ data: { id: 'emp-1' } }) // assertEmployee
      enqueue({
        data: [
          { absence_date: '2026-03-30', carried_to_run_id: null },
          { absence_date: '2026-03-31', carried_to_run_id: null },
        ],
      }) // register lock: the rows the range reaches
      enqueue({ data: [REVIEW_RUN_MARCH] }) // register lock lookup: March is calculated
      enqueue({ data: null, error: null }) // finalize (rejected)

      const op = makePendingOp({
        operation_type: 'delete_absence',
        params: { employee_id: 'emp-1', from: '2026-03-30', to: '2026-04-02' },
      })
      const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

      expect(result.status).toBe('rejected')
      expect(result.http_status).toBe(409)
      expect(result.code).toBe('SALARY_REGISTER_DATES_LOCKED_BY_RUN')
      expect(result.error).toContain('run-mar')
      expect(result.error).toContain('2026-03-30 till 2026-03-31')
      expect(findCalls('salary_absence_days', 'delete')).toHaveLength(0)
    } finally {
      consoleError.mockRestore()
    }
  })
})

describe('commitPendingOperation: create_employee', () => {
  it('inserts via the shared service with the pre-encrypted personnummer', async () => {
    const { encryptPersonnummer } = await import('@/lib/salary/personnummer')
    const encrypted = encryptPersonnummer('190001010000')

    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: { entity_type: 'ab' } }) // getCompanyEntityType (company_settings)
    enqueue({
      data: {
        id: 'emp-new',
        first_name: 'Anna',
        last_name: 'Andersson',
        personnummer: encrypted,
        is_active: true,
      },
    }) // insert
    enqueue({ data: null, error: null }) // finalize

    const op = makePendingOp({
      operation_type: 'create_employee',
      params: {
        first_name: 'Anna',
        last_name: 'Andersson',
        personnummer_encrypted: encrypted,
        personnummer_last4: '0000',
        employment_type: 'employee',
        employment_start: '2026-01-15',
        salary_type: 'monthly',
        monthly_salary: 35000,
        tax_table_number: 33,
      },
    })
    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).toBe('committed')
    expect(result.data).toMatchObject({
      employee_id: 'emp-new',
      personnummer_masked: '19000101-XXXX',
    })
    // Result data never carries the plaintext or ciphertext.
    expect(JSON.stringify(result.data)).not.toContain('190001010000')
    expect(JSON.stringify(result.data)).not.toContain(encrypted)
  })

  it('rejects a jämkning percentage without an end date before inserting (#2058)', async () => {
    const { encryptPersonnummer } = await import('@/lib/salary/personnummer')
    const { supabase, enqueue, calls } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: { entity_type: 'ab' } }) // entity type
    enqueue({ data: null, error: null }) // finalize

    const op = makePendingOp({
      operation_type: 'create_employee',
      params: {
        first_name: 'Anna',
        last_name: 'Andersson',
        personnummer_encrypted: encryptPersonnummer('190001010000'),
        personnummer_last4: '0000',
        employment_start: '2026-01-15',
        salary_type: 'monthly',
        monthly_salary: 35000,
        tax_table_number: 33,
        jamkning_percentage: 15,
        jamkning_valid_from: '2026-01-01',
        jamkning_valid_to: null,
      },
    })
    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).not.toBe('committed')
    expect(result.error).toMatch(/slutdatum/)
    expect(calls.some((c) => c.table === 'employees' && c.method === 'insert')).toBe(false)
  })

  it('maps duplicate personnummer to a clean rejection', async () => {
    const { encryptPersonnummer } = await import('@/lib/salary/personnummer')
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: { entity_type: 'ab' } }) // entity type
    enqueue({
      data: null,
      error: { code: '23505', message: 'duplicate', constraint: 'employees_company_id_personnummer_key' },
    }) // insert conflict
    enqueue({ data: null, error: null }) // finalize

    const op = makePendingOp({
      operation_type: 'create_employee',
      params: {
        first_name: 'Anna',
        last_name: 'Andersson',
        personnummer_encrypted: encryptPersonnummer('190001010000'),
        personnummer_last4: '0000',
        employment_start: '2026-01-15',
        salary_type: 'monthly',
        monthly_salary: 35000,
      },
    })
    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).toBe('rejected')
    expect(result.http_status).toBe(409)
  })
})

describe('commitPendingOperation: update_employee', () => {
  it('applies the patch through merged-state validation (happy path)', async () => {
    const { encryptPersonnummer } = await import('@/lib/salary/personnummer')
    const encrypted = encryptPersonnummer('190001010000')

    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({
      data: {
        id: 'emp-1',
        first_name: 'Anna',
        last_name: 'Andersson',
        personnummer: encrypted,
        salary_type: 'monthly',
        monthly_salary: 35000,
        tax_table_number: 33,
        is_sidoinkomst: false,
        f_skatt_status: 'a_skatt',
        vaxa_stod_eligible: false,
        jamkning_percentage: null,
        is_active: true,
      },
    }) // fetch existing
    enqueue({
      data: {
        id: 'emp-1',
        first_name: 'Anna',
        last_name: 'Andersson',
        personnummer: encrypted,
        is_active: true,
      },
    }) // update
    enqueue({ data: null, error: null }) // finalize

    const op = makePendingOp({
      operation_type: 'update_employee',
      params: { employee_id: 'emp-1', patch: { monthly_salary: 38000 } },
    })
    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).toBe('committed')
    expect(result.data).toMatchObject({ employee_id: 'emp-1' })
  })

  it('writes an explicit null so a cleared slutdatum reaches the row (#3008)', async () => {
    const { encryptPersonnummer } = await import('@/lib/salary/personnummer')
    const encrypted = encryptPersonnummer('190001010000')

    const { supabase, enqueue, findCall } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({
      data: {
        id: 'emp-1',
        first_name: 'Anna',
        last_name: 'Andersson',
        personnummer: encrypted,
        employment_start: '2024-01-15',
        employment_end: '2026-06-30',
        salary_type: 'monthly',
        monthly_salary: 35000,
        tax_table_number: 33,
        is_sidoinkomst: false,
        f_skatt_status: 'a_skatt',
        vaxa_stod_eligible: false,
        jamkning_percentage: null,
        is_active: true,
      },
    }) // fetch existing
    enqueue({
      data: { id: 'emp-1', first_name: 'Anna', last_name: 'Andersson', personnummer: encrypted, is_active: true },
    }) // update
    enqueue({ data: null, error: null }) // finalize

    const op = makePendingOp({
      operation_type: 'update_employee',
      params: { employee_id: 'emp-1', patch: { employment_end: null } },
    })
    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).toBe('committed')
    expect(findCall('employees', 'update')).toEqual([{ employment_end: null }])
  })

  it('writes is_active so an approved reactivation reaches the row (crm#1133)', async () => {
    // The tool advertised is_active and staged it, and the executor's own
    // writable list dropped it: the approval reported success, or failed with
    // "At least one updatable field is required" when it was the only key.
    const { encryptPersonnummer } = await import('@/lib/salary/personnummer')
    const encrypted = encryptPersonnummer('190001010000')

    const { supabase, enqueue, findCall } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({
      data: {
        id: 'emp-1',
        first_name: 'Anna',
        last_name: 'Andersson',
        personnummer: encrypted,
        employment_start: '2024-01-15',
        salary_type: 'monthly',
        monthly_salary: 35000,
        tax_table_number: 33,
        is_sidoinkomst: false,
        f_skatt_status: 'a_skatt',
        vaxa_stod_eligible: false,
        jamkning_percentage: null,
        is_active: false,
      },
    }) // fetch existing
    enqueue({
      data: { id: 'emp-1', first_name: 'Anna', last_name: 'Andersson', personnummer: encrypted, is_active: true },
    }) // update
    enqueue({ data: null, error: null }) // finalize

    const op = makePendingOp({
      operation_type: 'update_employee',
      params: { employee_id: 'emp-1', patch: { is_active: true } },
    })
    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).toBe('committed')
    expect(result.data).toMatchObject({ employee_id: 'emp-1', is_active: true })
    expect(findCall('employees', 'update')).toEqual([{ is_active: true }])
  })

  it('refuses clearing only one bank field on the merged row, with the bank sentence', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({
      data: {
        id: 'emp-1',
        salary_type: 'monthly',
        monthly_salary: 35000,
        tax_table_number: 33,
        is_sidoinkomst: false,
        f_skatt_status: 'a_skatt',
        vaxa_stod_eligible: false,
        clearing_number: '6000',
        bank_account_number: '12345678',
      },
    }) // fetch existing
    enqueue({ data: null, error: null }) // finalize

    const op = makePendingOp({
      operation_type: 'update_employee',
      params: { employee_id: 'emp-1', patch: { bank_account_number: null } },
    })
    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).not.toBe('committed')
    expect(result.error).toBe('Kontonummer krävs när clearingnummer har angetts')
  })

  it('upserts opening balances atomically (set_employee_opening_balances)', async () => {
    const CURRENT_YEAR = new Date().getFullYear()
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: [{ id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', employment_start: '2024-01-15', is_active: true }] }) // employees
    enqueue({ data: [] }) // locks
    enqueue({ data: [] }) // existing created_by lookup
    enqueue({
      data: [
        {
          id: 'ob-1',
          employee_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
          cutover_date: `${CURRENT_YEAR}-07-01`,
          ytd_gross: 210000,
          ytd_tax: 48000,
          ytd_net: 162000,
          vacation_paid_days_remaining: 12.5,
          vacation_saved_days_by_year: {},
          opening_semester_liability: 42000,
          opening_semester_liability_avgifter: 13196.4,
          karens_periods_adjustment: 1,
          created_at: '',
          updated_at: '',
        },
      ],
    }) // upsert
    enqueue({ data: null, error: null }) // finalize

    const op = makePendingOp({
      operation_type: 'set_employee_opening_balances',
      params: {
        items: [
          {
            employee_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
            cutover_date: `${CURRENT_YEAR}-07-01`,
            ytd_gross: 210000,
            ytd_tax: 48000,
            ytd_net: 162000,
            vacation_paid_days_remaining: 12.5,
            opening_semester_liability: 42000,
            opening_semester_liability_avgifter: 13196.4,
            karens_periods_adjustment: 1,
          },
        ],
      },
    })
    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).toBe('committed')
    expect(result.data).toMatchObject({
      employee_count: 1,
      employee_opening_balances_ids: ['ob-1'],
    })
  })

  it('closes the vacation year through the shared service (vacation_year_close)', async () => {
    mockCloseYear.mockResolvedValue({
      ok: true,
      data: {
        closure_id: 'closure-1',
        adjustment_entry_id: 'je-1',
        report: { rows: [{ employee_id: 'emp-1' }], sek: { drift_2920: 8690.84 } },
      },
    })
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: null, error: null }) // finalize

    const op = makePendingOp({
      operation_type: 'vacation_year_close',
      params: { vacation_year_start: '2025-01-01', book_adjustment: true },
      risk_level: 'high',
    })
    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).toBe('committed')
    expect(result.data).toMatchObject({
      vacation_year_closure_id: 'closure-1',
      adjustment_entry_id: 'je-1',
      employee_count: 1,
    })
    expect(mockCloseYear).toHaveBeenCalledWith(
      expect.anything(),
      'company-1',
      'user-1',
      '2025-01-01',
      { bookAdjustment: true },
    )
  })

  it('rejects a vacation_year_close replay cleanly', async () => {
    mockCloseYear.mockResolvedValue({ ok: false, code: 'VACATION_YEAR_ALREADY_CLOSED' })
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: null, error: null }) // finalize

    const op = makePendingOp({
      operation_type: 'vacation_year_close',
      params: { vacation_year_start: '2025-01-01' },
      risk_level: 'high',
    })
    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).toBe('rejected')
    expect(result.http_status).toBe(409)
  })

  it('names the posted adjustment of a vacation_year_close that failed after it', async () => {
    mockCloseYear.mockRejectedValue(
      new BookkeepingDatabaseError('link_vacation_year_closure', 'canceling statement due to statement timeout', '57014', 'je-1', 'K7'),
    )
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: null, error: null }) // failed_partial

    const op = makePendingOp({
      operation_type: 'vacation_year_close',
      params: { vacation_year_start: '2025-01-01' },
      risk_level: 'high',
    })
    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result).toMatchObject({
      code: 'partial_commit',
      operation_status: 'failed_partial',
      data: { posted_ids: { journal_entry_id: 'je-1' } },
    })
    expect(result.error).toMatch(/Gör inte om samma sak.* Verifikationen är K7\.$/)
    expect(result.data?.message_en).toMatch(/Do not do the same thing again.* The voucher is K7\.$/)
    expect(result.error).not.toMatch(/manuellt|statement/)
    expect(findCalls('pending_operations', 'update').at(-1)).toMatchObject([
      { status: 'failed_partial', result_data: { error: result.error, posted_ids: { journal_entry_id: 'je-1' } } },
    ])
  })

  it('rejects a jämkning percentage without an end date on the merged row (#2058)', async () => {
    const { supabase, enqueue, calls } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({
      data: {
        id: 'emp-1',
        first_name: 'Anna',
        last_name: 'Andersson',
        salary_type: 'monthly',
        monthly_salary: 35000,
        tax_table_number: 33,
        is_sidoinkomst: false,
        f_skatt_status: 'a_skatt',
        vaxa_stod_eligible: false,
        jamkning_percentage: null,
        jamkning_valid_from: null,
        jamkning_valid_to: null,
      },
    }) // fetch existing
    enqueue({ data: null, error: null }) // finalize

    const op = makePendingOp({
      operation_type: 'update_employee',
      params: {
        employee_id: 'emp-1',
        patch: { jamkning_percentage: 15, jamkning_valid_from: '2026-01-01' },
      },
    })
    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).not.toBe('committed')
    expect(result.error).toMatch(/slutdatum/)
    expect(calls.some((c) => c.table === 'employees' && c.method === 'update')).toBe(false)
  })

  it('leaves a legacy row without valid_to editable in unrelated ways (touched gate)', async () => {
    const { encryptPersonnummer } = await import('@/lib/salary/personnummer')
    const encrypted = encryptPersonnummer('190001010000')
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({
      data: {
        id: 'emp-1',
        first_name: 'Anna',
        last_name: 'Andersson',
        personnummer: encrypted,
        salary_type: 'monthly',
        monthly_salary: 35000,
        tax_table_number: 33,
        is_sidoinkomst: false,
        f_skatt_status: 'a_skatt',
        vaxa_stod_eligible: false,
        jamkning_percentage: 15,
        jamkning_valid_from: '2026-01-01',
        jamkning_valid_to: null,
        is_active: true,
      },
    }) // fetch existing
    enqueue({
      data: { id: 'emp-1', first_name: 'Anna', last_name: 'Andersson', personnummer: encrypted, is_active: true },
    }) // update
    enqueue({ data: null, error: null }) // finalize

    const op = makePendingOp({
      operation_type: 'update_employee',
      params: { employee_id: 'emp-1', patch: { monthly_salary: 38000 } },
    })
    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).toBe('committed')
  })

  it('fails merged validation when clearing salary below zero-state', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({
      data: {
        id: 'emp-1',
        first_name: 'Anna',
        last_name: 'Andersson',
        salary_type: 'monthly',
        monthly_salary: 35000,
        tax_table_number: 33,
        is_sidoinkomst: false,
        f_skatt_status: 'a_skatt',
        vaxa_stod_eligible: false,
        jamkning_percentage: null,
      },
    }) // fetch existing
    enqueue({ data: null, error: null }) // finalize

    const op = makePendingOp({
      operation_type: 'update_employee',
      params: { employee_id: 'emp-1', patch: { monthly_salary: 0 } },
    })
    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).not.toBe('committed')
    expect(result.error).toMatch(/Månadslön/)
  })

  it('answers the CHECK constraint (concurrent-update race, #2256) as a validation failure, not INTERNAL_ERROR', async () => {
    const { encryptPersonnummer } = await import('@/lib/salary/personnummer')
    const encrypted = encryptPersonnummer('190001010000')

    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({
      data: {
        id: 'emp-1',
        first_name: 'Anna',
        last_name: 'Andersson',
        personnummer: encrypted,
        salary_type: 'monthly',
        monthly_salary: 35000,
        tax_table_number: 33,
        is_sidoinkomst: false,
        f_skatt_status: 'a_skatt',
        vaxa_stod_eligible: false,
        jamkning_percentage: null,
        jamkning_valid_from: null,
        jamkning_valid_to: null,
        is_active: true,
      },
    }) // fetch existing: the snapshot the merged check passes against
    enqueue({
      data: null,
      error: {
        code: '23514',
        message: 'new row for relation "employees" violates check constraint "employees_jamkning_dates_check"',
        details: 'Failing row contains (...).',
        hint: null,
      },
    }) // update: the constraint checked the row another request changed in between
    enqueue({ data: null, error: null }) // finalize

    const op = makePendingOp({
      operation_type: 'update_employee',
      params: {
        employee_id: 'emp-1',
        patch: { jamkning_percentage: 15, jamkning_valid_from: '2026-01-01', jamkning_valid_to: '2026-12-31' },
      },
    })
    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).not.toBe('committed')
    expect(result.error).toBe(JAMKNING_ROW_INCOMPLETE)
  })

  // Semesterlagen 16 § andra stycket 3-4 (#31): a staged degree change on a
  // sammalöneregeln employee commits only with the kollektivavtal
  // confirmation, which is recorded as the approver and the relaying actor.
  describe('employment degree on sammalöneregeln', () => {
    async function sammaloneRow() {
      const { encryptPersonnummer } = await import('@/lib/salary/personnummer')
      return {
        id: 'emp-1',
        first_name: 'Anna',
        last_name: 'Andersson',
        personnummer: encryptPersonnummer('190001010000'),
        salary_type: 'monthly',
        monthly_salary: 35000,
        employment_degree: 100,
        vacation_rule: 'sammaloneregeln',
        tax_table_number: 33,
        is_sidoinkomst: false,
        f_skatt_status: 'a_skatt',
        vaxa_stod_eligible: false,
        jamkning_percentage: null,
        is_active: true,
      }
    }

    it('refuses a staged change without the confirmation, with the Swedish sentence', async () => {
      const { SAMMALONEREGELN_DEGREE_CHANGED } = await import('@/lib/salary/employee-update-rules')
      const { supabase, enqueue, findCall } = createQueuedMockSupabase()
      enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
      enqueue({ data: await sammaloneRow() }) // fetch existing
      enqueue({ data: null, error: null }) // finalize

      const op = makePendingOp({
        operation_type: 'update_employee',
        params: { employee_id: 'emp-1', patch: { employment_degree: 80 } },
      })
      const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

      expect(result.status).not.toBe('committed')
      expect(result.error).toBe(SAMMALONEREGELN_DEGREE_CHANGED)
      expect(result.http_status).toBe(400)
      expect(findCall('employees', 'update')).toBeUndefined()
    })

    it('commits with the confirmation and records it as the approver and the relaying actor', async () => {
      const { createServiceClient } = await import('@/lib/supabase/server')
      const auditInsert = vi.fn().mockResolvedValue({ error: null })
      ;(createServiceClient as ReturnType<typeof vi.fn>).mockReturnValue({ from: () => ({ insert: auditInsert }) })
      const row = await sammaloneRow()
      const { supabase, enqueue, findCall } = createQueuedMockSupabase()
      enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
      enqueue({ data: row }) // fetch existing
      enqueue({ data: { id: 'emp-1', first_name: 'Anna', last_name: 'Andersson', personnummer: row.personnummer, is_active: true } }) // update
      enqueue({ data: null, error: null }) // finalize

      const op = makePendingOp({
        operation_type: 'update_employee',
        params: { employee_id: 'emp-1', patch: { employment_degree: 80, sammaloneregeln_kollektivavtal_confirmed: true } },
      })
      const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op, {
        actor: { type: 'mcp_oauth', label: 'Agent' },
      })

      expect(result.status).toBe('committed')
      expect(findCall('employees', 'update')).toEqual([{ employment_degree: 80 }])
      expect(auditInsert).toHaveBeenCalledTimes(1)
      expect(auditInsert.mock.calls[0][0]).toMatchObject({
        user_id: 'user-1',
        action: 'GUARD_BYPASSED',
        table_name: 'employees',
        record_id: 'emp-1',
        actor_type: 'mcp_oauth',
        actor_label: 'Agent',
      })
    })
  })
})

describe('commitPendingOperation: generate_agi', () => {
  // The executor used to return only "AGI-generering misslyckades: <code>",
  // dropping the missing-field list generateAgiDeclaration had already
  // computed (feedback seq 414922): the agent could not tell what to fill in.
  it('surfaces the missing fields and where to fill them in when AGI data is incomplete', async () => {
    mockGenerateAgi.mockResolvedValueOnce({
      ok: false,
      code: 'AGI_INCOMPLETE_DATA',
      details: {
        missing_fields: ['organisationsnummer', 'telefon', 'e-post'],
        message:
          'AGI kan inte genereras, följande uppgifter saknas: organisationsnummer, telefon, e-post. Fyll i dem under Inställningar → Företag och Inställningar → Lön.',
      },
    })

    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: null, error: null }) // finalize (failed)

    const op = makePendingOp({
      operation_type: 'generate_agi',
      risk_level: 'high',
      params: { salary_run_id: 'run-1' },
    })
    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).toBe('failed')
    expect(result.error).toContain('AGI_INCOMPLETE_DATA')
    expect(result.error).toContain('organisationsnummer, telefon, e-post')
    expect(result.error).toContain('gnubok_update_company_settings')
    expect(result.http_status).toBe(400)
  })

  it.each([
    ['says why, with the status of the code', 'SALARY_RUN_AMOUNTS_WITHOUT_EMPLOYEES', expect.stringMatching(/^Lönekörningen har belopp men inga anställda\..* Är den redan bokförd väljer du Korrigera lönekörning i stället\.$/), 409, 'rejected'],
    ['keeps a code nobody has a sentence for readable', 'NOT_IN_THE_REGISTRY', 'AGI-generering misslyckades: NOT_IN_THE_REGISTRY', 500, 'failed'],
  ])('%s when the failure carries no details', async (_, code, error, http_status, status) => {
    mockGenerateAgi.mockResolvedValueOnce({ ok: false, code })

    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: null, error: null }) // finalize (failed)

    const op = makePendingOp({
      operation_type: 'generate_agi',
      risk_level: 'high',
      params: { salary_run_id: 'run-1' },
    })
    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result).toMatchObject({ status, code, error, http_status })
  })
})
