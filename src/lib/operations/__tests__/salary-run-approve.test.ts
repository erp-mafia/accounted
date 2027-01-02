/**
 * Approving a calculated salary run and stopping there, staged by an agent
 * (salary-runs.approve in ../salary-run-lifecycle.ts). The rules and the step
 * are the shared service's (lib/salary/approve-run.ts, tested there); here:
 * the staging contract, that a calculated draft is approved as the book tool
 * takes it, that every problem is answered at once as v1 answers it, and that
 * Godkänn's payday question (lib/salary/payout-date.ts) is asked as a
 * refusal that never moves the date.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(), createServiceClient: vi.fn() }))
vi.mock('@/lib/salary/ytd', () => ({
  refreshRunYtd: vi.fn().mockResolvedValue({ ok: true, updated: 0 }),
}))
vi.mock('@/lib/salary/payslips/vacation-balance-snapshot', () => ({
  snapshotRunVacationBalances: vi.fn().mockResolvedValue({ ok: true, updated: 0 }),
}))

import { createQueuedMockSupabase } from '@/tests/helpers'
import { eventBus } from '@/lib/events/bus'
import { TOOL_SCOPE_MAP } from '@/lib/auth/scope-catalog'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { createLogger } from '@/lib/logger'
import { commitPendingOperation } from '@/lib/pending-operations/commit'
import { OPERATION_RISK_TIERS, requiresWebApproval } from '@/lib/pending-operations/risk-tiers'
import { suggestedPayoutDate } from '@/lib/salary/payout-date'
import type { PendingOperation } from '@/types'
import { ALL_OPERATIONS } from '../registry'
import { salaryRunsApprove } from '../salary-run-lifecycle'

const RUN_ID = '11111111-1111-4111-8111-111111111111'
const AHEAD = '2099-11-25'
const PASSED = '2020-01-24'

const ctx = (supabase: unknown, extra: Record<string, unknown> = {}) => ({
  supabase: supabase as never,
  companyId: 'company-1',
  userId: 'user-1',
  log: createLogger('test'),
  ...extra,
})

function runRow(overrides: Record<string, unknown> = {}) {
  return {
    id: RUN_ID,
    status: 'review',
    period_year: 2099,
    period_month: 11,
    payment_date: AHEAD,
    total_net: 38000.25,
    calculation_params: { tax_year: 2099 },
    ...overrides,
  }
}

function employee(overrides: Record<string, unknown> = {}, card: Record<string, unknown> = {}) {
  return {
    employee_id: 'e1',
    calculation_breakdown: { steps: [] },
    net_salary: 23000,
    tax_withheld: 7000,
    tax_withheld_override: null,
    employee: {
      first_name: 'Anna',
      last_name: 'Andersson',
      clearing_number: '8327',
      bank_account_number: '123456789',
      email: 'anna@example.se',
      f_skatt_status: 'a_skatt',
      ...card,
    },
    ...overrides,
  }
}

/** Two employees; Anna's tax lowered by 1 000 kr in review, so she is paid 1 000 kr more than stored. */
const ROSTER = [
  employee({ tax_withheld_override: 6000 }),
  employee({ employee_id: 'e2', net_salary: 15000.25, tax_withheld: 4000 }, { first_name: 'Björn', last_name: 'Berg' }),
]

/** The reads before the approval step: the op's run and roster (the net the bank pays), then the service's run and roster. */
function dryRunReads(run = runRow(), roster: unknown[] = ROSTER) {
  const mock = createQueuedMockSupabase()
  mock.enqueueMany([{ data: run }, { data: roster }, { data: run }, { data: roster }])
  return mock
}

function stagedOp(params: Record<string, unknown>): PendingOperation {
  return {
    id: 'op-1',
    user_id: 'user-1',
    company_id: 'company-1',
    operation_type: 'approve_salary_run',
    status: 'pending',
    title: 'Godkänn lönekörning 2099-11: 2 anställda, netto 39000.25 kr',
    params,
    preview_data: {},
    result_data: null,
    actor_type: 'api_key',
    actor_id: null,
    actor_label: null,
    risk_level: 'medium',
    created_at: '2099-11-20T00:00:00Z',
    resolved_at: null,
    updated_at: '2099-11-20T00:00:00Z',
  } as PendingOperation
}

beforeEach(() => {
  vi.clearAllMocks()
  eventBus.clear()
})

describe('salary-runs.approve: the contract', () => {
  it('is a staged MCP write under payroll:write, beside the hand-written v1 :approve', () => {
    expect(ALL_OPERATIONS).toContain(salaryRunsApprove)
    expect(salaryRunsApprove.scope).toBe('payroll:write')
    expect(TOOL_SCOPE_MAP.gnubok_approve_salary_run).toBe('payroll:write')
    expect(salaryRunsApprove.mcp?.stage?.pendingType).toBe('approve_salary_run')
    expect(OPERATION_RISK_TIERS.approve_salary_run).toBe('medium')
    // v1 keeps its own route and its answers; this operation has no v1 door.
    expect(salaryRunsApprove.http).toBeUndefined()
    const shape = (salaryRunsApprove.input as unknown as { shape: Record<string, unknown> }).shape
    expect(Object.keys(shape).sort()).toEqual(['confirm_payment_date_passed', 'salary_run_id'])
  })

  it('may be approved by the agent that staged it: no web-only approval', () => {
    expect(requiresWebApproval('approve_salary_run', { salary_run_id: RUN_ID })).toBe(false)
  })
})

describe('salary-runs.approve: staging (the dry run)', () => {
  it('previews a run in review with the net the bank pays, and writes nothing', async () => {
    const { supabase, findCall } = dryRunReads()
    const outcome = await salaryRunsApprove.run(ctx(supabase), { salary_run_id: RUN_ID }, { dryRun: true })

    expect(outcome).toEqual({
      ok: true,
      dryRun: true,
      preview: expect.objectContaining({
        salary_run_id: RUN_ID,
        period: '2099-11',
        payment_date: AHEAD,
        employee_count: 2,
        // The review step's tax override counts: 24 000 + 15 000.25.
        total_net: 39000.25,
        would_advance_status_from: 'review',
        would_advance_status_to: 'approved',
      }),
    })
    expect(findCall('salary_runs', 'update')).toBeUndefined()

    const stage = salaryRunsApprove.mcp!.stage!
    const preview = (outcome as { preview: Record<string, unknown> }).preview
    expect(stage.title({ salary_run_id: RUN_ID }, preview).text).toBe('Godkänn lönekörning 2099-11: 2 anställda, netto 39000.25 kr')
    expect(stage.extras!({ salary_run_id: RUN_ID }, preview).next).toMatchObject({
      tool: 'gnubok_prepare_salary_payments',
      args: { salary_run_id: RUN_ID },
    })
  })

  it('approves a calculated draft too, as the book tool takes it: the MCP calculate leaves the run in draft', async () => {
    const draft = runRow({ status: 'draft' })
    const { supabase } = dryRunReads(draft)
    const outcome = await salaryRunsApprove.run(ctx(supabase), { salary_run_id: RUN_ID }, { dryRun: true })
    expect(outcome).toMatchObject({ ok: true, dryRun: true, preview: { would_advance_status_from: 'draft' } })
  })

  it('refuses a draft never calculated, with the review step\'s own rule', async () => {
    const draft = runRow({ status: 'draft', calculation_params: null, total_net: 0 })
    const { supabase } = dryRunReads(draft, [])
    const outcome = await salaryRunsApprove.run(ctx(supabase), { salary_run_id: RUN_ID }, { dryRun: true })
    expect(outcome).toMatchObject({
      ok: false,
      code: 'SALARY_RUN_APPROVE_VALIDATION_FAILED',
      details: { issues: ['Lönekörningen är inte beräknad: beräkna den först.'] },
    })
  })

  it('answers every problem across every employee at once, as v1 does, with bank details never overridden', async () => {
    const roster = [
      employee({}, { clearing_number: null, bank_account_number: null }),
      employee({ employee_id: 'e2', calculation_breakdown: null }, { first_name: 'Björn', last_name: 'Berg', email: null }),
    ]
    const { supabase, findCall } = dryRunReads(runRow(), roster)
    const outcome = await salaryRunsApprove.run(ctx(supabase), { salary_run_id: RUN_ID }, { dryRun: false })

    expect(outcome).toMatchObject({ ok: false, code: 'SALARY_RUN_APPROVE_VALIDATION_FAILED' })
    const failure = outcome as unknown as { details: { issues: string[]; warnings: string[] }; remediation: { description: string } }
    expect(failure.details.issues).toEqual([
      'Björn Berg: Beräkning saknas, kör beräkning först',
      expect.stringMatching(/^Anna Andersson:/),
    ])
    expect(failure.details.warnings).toEqual(['Björn Berg: E-post saknas, lönebesked kan inte skickas'])
    expect(failure.remediation.description).toMatch(/gnubok_update_employee/)
    expect(findCall('salary_runs', 'update')).toBeUndefined()
  })

  it('answers a run past review by its status, without asking about the date', async () => {
    const approved = runRow({ status: 'approved', payment_date: PASSED })
    const { supabase } = dryRunReads(approved)
    const outcome = await salaryRunsApprove.run(ctx(supabase), { salary_run_id: RUN_ID }, { dryRun: true })
    expect(outcome).toEqual({ ok: false, code: 'SALARY_RUN_APPROVE_NOT_REVIEW', details: { current_status: 'approved' } })
  })

  it('answers a run of another company as not found', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: null })
    const outcome = await salaryRunsApprove.run(ctx(supabase), { salary_run_id: RUN_ID }, { dryRun: true })
    expect(outcome).toEqual({ ok: false, code: 'SALARY_RUN_NOT_FOUND' })
  })
})

describe("salary-runs.approve: Godkänn's payday question", () => {
  it.each([
    ['today', todayIsoStockholm()],
    ['passed', PASSED],
  ])('refuses a payment date %s with a typed refusal and the way to move it, before the approval step', async (_when, date) => {
    const { supabase, enqueueMany, findCalls } = createQueuedMockSupabase()
    enqueueMany([{ data: runRow({ payment_date: date }) }, { data: ROSTER }])
    const outcome = await salaryRunsApprove.run(ctx(supabase), { salary_run_id: RUN_ID }, { dryRun: true })

    const today = todayIsoStockholm()
    expect(outcome).toEqual({
      ok: false,
      code: 'SALARY_RUN_PAYMENT_DATE_PASSED_UNCONFIRMED',
      details: { payment_date: date, today, suggested_payment_date: suggestedPayoutDate(today) },
      // A run in review goes back to draft first: its date changes only there.
      remediation: expect.objectContaining({ tool: 'gnubok_revert_salary_run', args: { salary_run_id: RUN_ID } }),
    })
    // The run read once (the approval step never ran), nothing written.
    expect(findCalls('salary_runs', 'select')).toHaveLength(1)
    expect(findCalls('salary_runs', 'update')).toEqual([])
  })

  it('names the new date for a draft, whose date changes directly', async () => {
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    enqueueMany([{ data: runRow({ status: 'draft', payment_date: PASSED }) }, { data: ROSTER }])
    const outcome = await salaryRunsApprove.run(ctx(supabase), { salary_run_id: RUN_ID }, { dryRun: true })
    expect(outcome).toMatchObject({
      code: 'SALARY_RUN_PAYMENT_DATE_PASSED_UNCONFIRMED',
      remediation: {
        tool: 'gnubok_update_salary_run',
        args: { salary_run_id: RUN_ID, payment_date: suggestedPayoutDate(todayIsoStockholm()) },
      },
    })
  })

  it('approves with the date as it is once the caller confirms, and tells the approver so', async () => {
    const { supabase } = dryRunReads(runRow({ payment_date: PASSED }))
    const outcome = await salaryRunsApprove.run(
      ctx(supabase),
      { salary_run_id: RUN_ID, confirm_payment_date_passed: true },
      { dryRun: true },
    )
    expect(outcome).toMatchObject({ ok: true, dryRun: true, preview: { payment_date: PASSED } })
    expect((outcome as unknown as { preview: { warnings: string[] } }).preview.warnings).toEqual([
      `Utbetalningsdagen ${PASSED} har redan kommit: lönekörningen godkänns med den dagen, eftersom lönen redan har betalats ut.`,
    ])
  })

  it('asks nothing of a run with no payout', async () => {
    const { supabase } = dryRunReads(runRow({ payment_date: PASSED, total_net: 0 }), [employee({ net_salary: 0, tax_withheld: 0 })])
    const outcome = await salaryRunsApprove.run(ctx(supabase), { salary_run_id: RUN_ID }, { dryRun: true })
    expect(outcome).toMatchObject({ ok: true, dryRun: true })
  })

  it('judges the payout by the net the bank pays, not a stored total an override left behind', async () => {
    // A review-step tax override turned a zero net into a payout, and the
    // stored run total was not refreshed: the pay still leaves the bank.
    const roster = [employee({ net_salary: 0, tax_withheld: 2000, tax_withheld_override: 0 })]
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    enqueueMany([{ data: runRow({ payment_date: PASSED, total_net: 0 }) }, { data: roster }])
    const outcome = await salaryRunsApprove.run(ctx(supabase), { salary_run_id: RUN_ID }, { dryRun: true })
    expect(outcome).toMatchObject({ ok: false, code: 'SALARY_RUN_PAYMENT_DATE_PASSED_UNCONFIRMED' })
  })
})

describe('salary-runs.approve: the commit', () => {
  it('approves the run, records the approver, and stops at approved', async () => {
    const { supabase, enqueueMany, findCall } = createQueuedMockSupabase()
    enqueueMany([
      { data: runRow() },
      { data: ROSTER },
      { data: runRow() },
      { data: ROSTER },
      { data: { id: RUN_ID, status: 'approved', approved_at: '2099-11-20T09:00:00Z' } },
    ])
    const emitted: string[] = []
    eventBus.on('salary_run.approved', async (payload) => {
      emitted.push(payload.salaryRunId)
    })

    const outcome = await salaryRunsApprove.run(ctx(supabase), { salary_run_id: RUN_ID }, { dryRun: false })

    expect(outcome).toEqual({
      ok: true,
      data: { salary_run_id: RUN_ID, status: 'approved', approved_at: '2099-11-20T09:00:00Z', warnings: [] },
    })
    // The move holds to the status and the roster as checked (approve_salary_run).
    expect(supabase.rpc).toHaveBeenCalledWith(
      'approve_salary_run',
      expect.objectContaining({ p_salary_run_id: RUN_ID, p_from_status: 'review', p_approved_by: 'user-1' }),
    )
    expect(findCall('salary_runs', 'update')).toBeUndefined()
    expect(emitted).toEqual([RUN_ID])
  })

  // Approved a moment later it goes through: the proposal is not rejected over a read.
  it.each([
    ['the run', [{ error: { message: 'timeout' } }]],
    ['the roster', [{ data: runRow() }, { error: { message: 'timeout' } }]],
    ['the run as the approval reads it', [{ data: runRow() }, { data: ROSTER }, { error: { message: 'timeout' } }]],
    ['the roster as the approval reads it', [{ data: runRow() }, { data: ROSTER }, { data: runRow() }, { error: { message: 'timeout' } }]],
    [
      'the utlägg on a payslip',
      [{ data: runRow() }, { data: ROSTER }, { data: runRow() }, { data: [employee({ line_items: [{ source_expense_claim_id: 'claim-1', amount: 450 }] })] }, { error: { message: 'timeout' } }],
    ],
  ])('keeps the proposal when %s cannot be read: nothing was written', async (_what, reads) => {
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    enqueueMany(reads)
    const outcome = await salaryRunsApprove.run(ctx(supabase), { salary_run_id: RUN_ID }, { dryRun: false })
    expect(outcome).toMatchObject({ ok: false, code: 'UNKNOWN_ERROR', returnToPending: true })
    expect(supabase.rpc).not.toHaveBeenCalledWith('approve_salary_run', expect.anything())
  })

  it('goes through an approval by API key: the agent may approve its own proposal', async () => {
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    enqueueMany([
      { data: { id: 'op-1' } }, // CAS claim
      { data: runRow({ status: 'draft' }) },
      { data: ROSTER },
      { data: runRow({ status: 'draft' }) },
      { data: ROSTER },
      { data: { id: RUN_ID, status: 'approved', approved_at: '2099-11-20T09:00:00Z' } },
    ])
    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', stagedOp({ salary_run_id: RUN_ID }), {
      commitMethod: 'api_key',
    })
    expect(result.status).toBe('committed')
    expect(supabase.rpc).toHaveBeenCalledWith('approve_salary_run', expect.objectContaining({ p_from_status: 'draft' }))
  })
})
