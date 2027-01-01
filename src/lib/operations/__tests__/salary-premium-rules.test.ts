/**
 * OB and övertid rules and a draft run's deletion over MCP
 * (src/lib/operations/salary-premium-rules.ts). The services are mocked
 * (their checks are tested with the v1 routes and in lib/salary); pinned here
 * is the operation contract: the inputs, the dry run as the staging preview
 * (it checks and writes nothing), results mapped to the v1 shape, refusals
 * passing through, and the approval titles.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const svc = vi.hoisted(() => ({
  listShiftPremiumRules: vi.fn(),
  getShiftPremiumRule: vi.fn(),
  verifyNamedEmployees: vi.fn(),
  mergeShiftPremiumRuleUpdate: vi.fn(),
  createShiftPremiumRule: vi.fn(),
  updateShiftPremiumRule: vi.fn(),
  deleteShiftPremiumRule: vi.fn(),
  deleteDraftSalaryRun: vi.fn(),
}))

vi.mock('@/lib/salary/shift-premium-rules', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/salary/shift-premium-rules')>()),
  listShiftPremiumRules: svc.listShiftPremiumRules,
  getShiftPremiumRule: svc.getShiftPremiumRule,
  verifyNamedEmployees: svc.verifyNamedEmployees,
  mergeShiftPremiumRuleUpdate: svc.mergeShiftPremiumRuleUpdate,
  createShiftPremiumRule: svc.createShiftPremiumRule,
  updateShiftPremiumRule: svc.updateShiftPremiumRule,
  deleteShiftPremiumRule: svc.deleteShiftPremiumRule,
}))
vi.mock('@/lib/salary/delete-run', () => ({ deleteDraftSalaryRun: svc.deleteDraftSalaryRun }))

import { classifyError } from '@/lib/errors/get-structured-error'
import type { AnyOperation, OperationContext, OperationOutcome } from '../types'
import {
  salaryPremiumRulesCreate,
  salaryPremiumRulesDelete,
  salaryPremiumRulesList,
  salaryPremiumRulesUpdate,
  salaryRunsDelete,
} from '../salary-premium-rules'
import { salaryVacationLiabilityReconcile } from '../salary-vacation-liability'

const COMPANY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const USER_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const RULE_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const RUN_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
const EMPLOYEE_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

const supabase = { tag: 'supabase' } as never
const ctx: OperationContext = { supabase, companyId: COMPANY_ID, userId: USER_ID, log: {} as never }

async function run(op: AnyOperation, raw: Record<string, unknown>, dryRun = false): Promise<OperationOutcome<unknown>> {
  return op.run(ctx, op.input.parse(raw), { dryRun })
}

function expectData(outcome: OperationOutcome<unknown>): Record<string, unknown> {
  if (!outcome.ok || outcome.dryRun) throw new Error(`expected committed data, got ${JSON.stringify(outcome)}`)
  return outcome.data as Record<string, unknown>
}

function expectPreview(outcome: OperationOutcome<unknown>): Record<string, unknown> {
  if (!outcome.ok || !outcome.dryRun) throw new Error(`expected a dry-run preview, got ${JSON.stringify(outcome)}`)
  return outcome.preview
}

function expectFailure(outcome: OperationOutcome<unknown>) {
  if (outcome.ok) throw new Error(`expected a failure, got ${JSON.stringify(outcome)}`)
  return outcome
}

/** A stored rule as the service returns it. */
const RULE = {
  id: RULE_ID,
  company_id: COMPANY_ID,
  name: 'OB kväll',
  applies_to_all_employees: true,
  applies_to_employee_ids: [],
  day_of_week: [1, 2, 3, 4, 5],
  start_time: '18:00',
  end_time: '22:00',
  amount_form: 'sek_per_hour',
  premium_percent: null,
  monthly_divisor: null,
  sek_per_hour: 25,
  hourly_divisor: null,
  valid_from: '2026-01-01',
  valid_to: null,
  item_type: 'ob_weekday_evening',
  priority: 0,
  is_active: true,
  created_at: '2026-10-27T08:00:00Z',
  updated_at: '2026-10-27T08:00:00Z',
  created_by: USER_ID,
}

const NEW_RULE = {
  name: 'OB kväll',
  day_of_week: [1, 2, 3, 4, 5],
  start_time: '18:00',
  end_time: '22:00',
  amount_form: 'monthly_divisor',
  monthly_divisor: 600,
  valid_from: '2026-01-01',
  item_type: 'ob_weekday_evening',
  applies_to_all_employees: false,
  applies_to_employee_ids: [EMPLOYEE_ID],
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('salary.premium-rules', () => {
  it('lists the rules in the v1 shape, active only unless asked', async () => {
    svc.listShiftPremiumRules.mockResolvedValue({ ok: true, data: [RULE] })
    const data = expectData(await run(salaryPremiumRulesList, {}))
    expect(svc.listShiftPremiumRules).toHaveBeenCalledWith(supabase, { companyId: COMPANY_ID, includeInactive: false })
    expect(data.premium_rules).toEqual([expect.objectContaining({ premium_rule_id: RULE_ID, sek_per_hour: 25 })])
    expect((data.premium_rules as Array<Record<string, unknown>>)[0]).not.toHaveProperty('company_id')
    expect(salaryPremiumRulesList.output.safeParse(data).success).toBe(true)
  })

  it('previews a new rule after checking the named employees, and creates nothing', async () => {
    svc.verifyNamedEmployees.mockResolvedValue({ ok: true, data: null })
    const preview = expectPreview(await run(salaryPremiumRulesCreate, NEW_RULE, true))
    expect(svc.verifyNamedEmployees).toHaveBeenCalledWith(supabase, { companyId: COMPANY_ID, amountForm: 'monthly_divisor', employeeIds: [EMPLOYEE_ID] })
    expect(preview).toMatchObject({ name: 'OB kväll', monthly_divisor: 600 })
    expect(svc.createShiftPremiumRule).not.toHaveBeenCalled()
  })

  it('refuses in the preview a monthly-divisor rule naming an hourly-paid employee', async () => {
    svc.verifyNamedEmployees.mockResolvedValue({ ok: false, code: 'SHIFT_PREMIUM_RULE_HOURLY_EMPLOYEE', details: { employee_ids: [EMPLOYEE_ID] } })
    const failure = expectFailure(await run(salaryPremiumRulesCreate, NEW_RULE, true))
    expect(failure.code).toBe('SHIFT_PREMIUM_RULE_HOURLY_EMPLOYEE')
    expect(failure.details).toEqual({ employee_ids: [EMPLOYEE_ID] })
  })

  it('creates through the service with the caller as the creator', async () => {
    svc.createShiftPremiumRule.mockResolvedValue({ ok: true, data: RULE })
    const data = expectData(await run(salaryPremiumRulesCreate, NEW_RULE))
    expect(svc.createShiftPremiumRule.mock.calls[0][1]).toMatchObject({ companyId: COMPANY_ID, userId: USER_ID })
    expect(data.premium_rule_id).toBe(RULE_ID)
    expect(String(salaryPremiumRulesCreate.mcp!.stage!.title(NEW_RULE))).toBe('Ny tilläggsregel: OB kväll')
  })

  it('previews an update as before and after, from the merged rule', async () => {
    svc.getShiftPremiumRule.mockResolvedValue({ ok: true, data: RULE })
    svc.mergeShiftPremiumRuleUpdate.mockResolvedValue({ ok: true, data: { rule: { ...RULE, sek_per_hour: 30 }, patch: { sek_per_hour: 30 } } })
    const preview = expectPreview(await run(salaryPremiumRulesUpdate, { premium_rule_id: RULE_ID, changes: { sek_per_hour: 30 } }, true))
    expect(preview).toMatchObject({ before: { sek_per_hour: 25 }, after: { sek_per_hour: 30 } })
    expect(svc.updateShiftPremiumRule).not.toHaveBeenCalled()
  })

  it('refuses an empty change and an unknown rule', async () => {
    expect(salaryPremiumRulesUpdate.input.safeParse({ premium_rule_id: RULE_ID, changes: {} }).success).toBe(false)
    svc.getShiftPremiumRule.mockResolvedValue({ ok: false, code: 'SHIFT_PREMIUM_RULE_NOT_FOUND' })
    expect(expectFailure(await run(salaryPremiumRulesUpdate, { premium_rule_id: RULE_ID, changes: { sek_per_hour: 30 } }, true)).code).toBe('SHIFT_PREMIUM_RULE_NOT_FOUND')
  })

  it('answers whether a deleted rule went or was switched off', async () => {
    svc.deleteShiftPremiumRule.mockResolvedValue({ ok: true, data: { id: RULE_ID, deleted: false, deactivated: true } })
    expect(expectData(await run(salaryPremiumRulesDelete, { premium_rule_id: RULE_ID }))).toEqual({ premium_rule_id: RULE_ID, deleted: false, deactivated: true })
  })
})

describe('salary-runs.delete', () => {
  it('previews through the service dry run and deletes on approval', async () => {
    svc.deleteDraftSalaryRun.mockResolvedValue({ ok: true, data: { id: RUN_ID, deleted: true } })
    expect(expectPreview(await run(salaryRunsDelete, { salary_run_id: RUN_ID }, true))).toEqual({ salary_run_id: RUN_ID, deleted: true })
    expect(svc.deleteDraftSalaryRun).toHaveBeenLastCalledWith(supabase, { companyId: COMPANY_ID, salaryRunId: RUN_ID, dryRun: true })
    expect(expectData(await run(salaryRunsDelete, { salary_run_id: RUN_ID }))).toEqual({ salary_run_id: RUN_ID, deleted: true })
  })

  it('refuses a run past draft with its status', async () => {
    svc.deleteDraftSalaryRun.mockResolvedValue({ ok: false, code: 'SALARY_RUN_DELETE_NOT_DRAFT', details: { current_status: 'approved' } })
    const failure = expectFailure(await run(salaryRunsDelete, { salary_run_id: RUN_ID }, true))
    expect(failure).toMatchObject({ code: 'SALARY_RUN_DELETE_NOT_DRAFT', details: { current_status: 'approved' } })
  })

  it('hands on a delete the database refused so that its reason can still be read', async () => {
    svc.deleteDraftSalaryRun.mockResolvedValue({
      ok: false,
      code: 'DB_ERROR',
      error: {
        code: '23503',
        message:
          'update or delete on table "salary_runs" violates foreign key constraint "fk_payment_orders_salary_run" on table "payment_orders"',
        details: null,
        hint: null,
      },
    })
    const failure = expectFailure(await run(salaryRunsDelete, { salary_run_id: RUN_ID }))
    const { code, message_sv } = classifyError(failure.error)
    expect(code).toBe('SALARY_RUN_DELETE_BLOCKED_BY_BANK_PAYMENT')
    expect(message_sv).toContain('en bankbetalning för den har lagts upp för signering eller skickats till banken')
    expect(salaryRunsDelete.errorCodes).toContain(code)
  })
})

describe('salary.vacation-liability.reconcile over MCP', () => {
  it('is a staged tool titled by its date', () => {
    expect(salaryVacationLiabilityReconcile.mcp?.name).toBe('gnubok_reconcile_vacation_liability')
    expect(salaryVacationLiabilityReconcile.mcp?.stage?.pendingType).toBe('reconcile_vacation_liability')
    expect(String(salaryVacationLiabilityReconcile.mcp!.stage!.title({ as_of: '2026-03-31' }))).toBe('Stäm av semesterlöneskuld per 2026-03-31')
  })
})
