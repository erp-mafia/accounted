/**
 * The review step's adjustment over MCP (../salary-run-adjustment.ts): a
 * door onto lib/salary/payslip-adjustment.ts, the service the app's PATCH
 * route calls. The service is mocked (its rules are tested in
 * lib/salary/__tests__/payslip-adjustment.test.ts); pinned here: the input
 * it accepts, that the staging is the service's dry run and the approval
 * its write held to the payslip the preview read, the approver's title, and
 * the qualified-id output.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'

const setPayslipAdjustment = vi.hoisted(() => vi.fn())
vi.mock('@/lib/salary/payslip-adjustment', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/salary/payslip-adjustment')>()),
  setPayslipAdjustment,
}))

import { SalaryEmployeeOverrideSchema } from '@/lib/api/schemas'
import type { Logger } from '@/lib/logger'
import type { OperationContext } from '../types'
import { salaryRunsEmployeesAdjust as op } from '../salary-run-adjustment'

const COMPANY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const RUN_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const EMP_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
const SRE_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'

const log = { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() } as unknown as Logger
const ctx: OperationContext = { supabase: {} as never, companyId: COMPANY_ID, userId: 'user-1', log }

const INPUT = {
  salary_run_id: RUN_ID,
  employee_id: EMP_ID,
  tax_withheld_override: 6200,
  avgifter_amount_override: null,
  avgifter_basis_override: null,
  reason: 'Jämkning enligt beslut',
}

const accepts = (input: unknown) => op.input.safeParse(input).success

// The payslip as the dry run read it (preview.as_read).
const AS_READ = {
  gross_salary: 30000,
  vacation_accrual: 3600,
  tax_withheld: 7000,
  net_salary: 23000,
  avgifter_amount: 9426,
  avgifter_basis: 30000,
  tax_withheld_override: null,
  avgifter_amount_override: 5000,
  avgifter_basis_override: null,
  override_reason: 'FoU-avdrag',
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('salary-runs.employees.adjust: contract', () => {
  it('is an MCP-only staged write under payroll:write, reviewed at medium', () => {
    expect(op.kind).toBe('write')
    expect(op.scope).toBe('payroll:write')
    expect(op.risk).toBe('medium')
    expect(op.http).toBeUndefined()
    expect(op.mcp!.name).toBe('gnubok_set_payslip_adjustment')
    expect(op.mcp!.stage!.pendingType).toBe('set_payslip_adjustment')
    expect(op.mcp!.visibility).toBeUndefined()
    expect(op.mcp!.description!).toMatch(/\bStage\b/)
    expect(op.mcp!.description!.length).toBeLessThanOrEqual(280)
    for (const keyword of op.mcp!.keywords!) expect(keyword).toBe(keyword.toLowerCase())
    expect(() => z.toJSONSchema(op.input as z.ZodTypeAny, { io: 'input', unrepresentable: 'any' })).not.toThrow()
  })

  it('takes only the fields that change, with the schema\'s field rules', () => {
    expect(accepts(INPUT)).toBe(true)
    expect(accepts({ ...INPUT, tax_withheld_override: null, reason: null })).toBe(true)
    // A field left out stays as it is on the payslip.
    expect(accepts({ salary_run_id: RUN_ID, employee_id: EMP_ID, tax_withheld_override: 6200, reason: 'Jämkning' })).toBe(true)
    expect(accepts({ ...INPUT, expected_payslip: AS_READ })).toBe(true)
    expect(accepts({ ...INPUT, expected_payslip: { ...AS_READ, tax_withheld: '7000' } })).toBe(false)
    expect(accepts({ ...INPUT, tax_withheld_override: 6200.5 })).toBe(false)
    expect(accepts({ ...INPUT, tax_withheld_override: -1 })).toBe(false)
    expect(accepts({ ...INPUT, employee_id: 'anna' })).toBe(false)
    // .describe() clones: the app's schema keeps no agent text.
    expect(SalaryEmployeeOverrideSchema.shape.tax_withheld_override.description).toBeUndefined()
  })

  it('writes no em or en dash into anything an agent or approver reads', () => {
    const text = JSON.stringify({ docs: op.docs, mcp: op.mcp, input: z.toJSONSchema(op.input as z.ZodTypeAny, { io: 'input', unrepresentable: 'any' }) })
    expect(text).not.toMatch(/[–—]/)
  })

  it('titles the proposal with the employee and the figures, never an id', () => {
    const title = op.mcp!.stage!.title
    expect(title(INPUT, { employee_name: 'Anna Svensson' })?.text).toBe(
      'Justera skatt och avgifter för Anna Svensson: skatteavdrag 6200 kr, beräknade arbetsgivaravgifter',
    )
    expect(
      title({ ...INPUT, tax_withheld_override: null, avgifter_amount_override: 0, avgifter_basis_override: 0 }, { employee_name: 'Anna Svensson' })?.text,
    ).toBe('Justera skatt och avgifter för Anna Svensson: beräknat skatteavdrag, inte underlag för arbetsgivaravgifter')
    expect(
      title({ ...INPUT, tax_withheld_override: null, reason: null }, {})?.text,
    ).toBe('Rensa justering av skatt och avgifter')
    expect(title(INPUT, {})?.text).not.toContain(EMP_ID.slice(0, 8))
    // Only the fields sent are named: the rest stay as they are.
    expect(title({ salary_run_id: RUN_ID, employee_id: EMP_ID, tax_withheld_override: 6200, reason: 'Jämkning' }, { employee_name: 'Anna Svensson' })?.text).toBe(
      'Justera skatt och avgifter för Anna Svensson: skatteavdrag 6200 kr',
    )
    expect(title({ salary_run_id: RUN_ID, employee_id: EMP_ID, tax_withheld_override: null }, {})?.text).toBe(
      'Justera skatt och avgifter: beräknat skatteavdrag',
    )
    expect(title({ salary_run_id: RUN_ID, employee_id: EMP_ID, reason: 'Jämkning, nytt beslut' }, {})?.text).toBe(
      'Ändra anledning till justeringen av skatt och avgifter',
    )
  })

  it('stages the payslip the preview read, as a valid input the approval holds to', () => {
    const pin = op.mcp!.stage!.pinParams!
    const staged = pin(INPUT, { employee_name: 'Anna Svensson', as_read: AS_READ })
    expect(staged).toEqual({ ...INPUT, expected_payslip: AS_READ })
    expect(accepts(staged)).toBe(true)
  })
})

describe('salary-runs.employees.adjust: run', () => {
  it('stages on the service\'s dry run, with its preview', async () => {
    setPayslipAdjustment.mockResolvedValue({
      ok: true,
      data: {
        dryRun: true,
        preview: {
          employee_name: 'Anna Svensson',
          before: { tax_withheld: 7000, net_salary: 23000 },
          after: { tax_withheld: 6200, net_salary: 23800 },
          warnings: [],
        },
      },
    })

    const outcome = await op.run(ctx, INPUT, { dryRun: true })

    expect(setPayslipAdjustment).toHaveBeenCalledWith(ctx.supabase, {
      companyId: COMPANY_ID,
      salaryRunId: RUN_ID,
      employeeId: EMP_ID,
      fields: {
        tax_withheld_override: 6200,
        avgifter_amount_override: null,
        avgifter_basis_override: null,
        reason: 'Jämkning enligt beslut',
      },
      dryRun: true,
      log,
    })
    expect(outcome).toMatchObject({
      ok: true,
      dryRun: true,
      preview: { salary_run_id: RUN_ID, employee_id: EMP_ID, employee_name: 'Anna Svensson', after: { net_salary: 23800 } },
    })
  })

  it('sends the service only the fields the agent set', async () => {
    setPayslipAdjustment.mockResolvedValue({ ok: true, data: { dryRun: true, preview: { warnings: [] } } })
    const partial = op.input.parse({ salary_run_id: RUN_ID, employee_id: EMP_ID, tax_withheld_override: 6200, reason: 'Jämkning' })

    await op.run(ctx, partial, { dryRun: true })

    expect(setPayslipAdjustment.mock.calls[0][1].fields).toEqual({ tax_withheld_override: 6200, reason: 'Jämkning' })
    expect(setPayslipAdjustment.mock.calls[0][1]).not.toHaveProperty('expected')
  })

  it('holds the approval\'s write to the staged payslip', async () => {
    setPayslipAdjustment.mockResolvedValue({ ok: false, code: 'SALARY_RUN_ADJUSTMENT_STALE', details: { changed: ['gross_salary'] } })

    const outcome = await op.run(ctx, op.input.parse({ ...INPUT, expected_payslip: AS_READ }), { dryRun: false })

    expect(setPayslipAdjustment).toHaveBeenCalledWith(
      ctx.supabase,
      expect.objectContaining({ dryRun: false, expected: AS_READ, fields: expect.not.objectContaining({ expected_payslip: expect.anything() }) }),
    )
    expect(outcome).toEqual({ ok: false, code: 'SALARY_RUN_ADJUSTMENT_STALE', details: { changed: ['gross_salary'] } })
    expect(op.errorCodes).toContain('SALARY_RUN_ADJUSTMENT_STALE')
  })

  it('commits through the service\'s write and answers the saved row with qualified ids', async () => {
    setPayslipAdjustment.mockResolvedValue({
      ok: true,
      data: {
        dryRun: false,
        row: {
          id: SRE_ID,
          tax_withheld: 7000,
          tax_withheld_override: 6200,
          avgifter_amount: 9426,
          avgifter_amount_override: null,
          avgifter_basis: 30000,
          avgifter_basis_override: null,
          override_reason: 'Jämkning enligt beslut',
        },
        run_totals: { total_tax: 6200, total_net: 23800, total_avgifter: 9426, total_employer_cost: 44157.12 },
      },
    })

    const outcome = await op.run(ctx, INPUT, { dryRun: false })

    expect(setPayslipAdjustment).toHaveBeenCalledWith(ctx.supabase, expect.objectContaining({ dryRun: false }))
    if (!outcome.ok || outcome.dryRun) throw new Error('expected data')
    expect(op.output.parse(outcome.data)).toEqual({
      salary_run_id: RUN_ID,
      employee_id: EMP_ID,
      salary_run_employee_id: SRE_ID,
      tax_withheld: 7000,
      tax_withheld_override: 6200,
      avgifter_amount: 9426,
      avgifter_amount_override: null,
      avgifter_basis: 30000,
      avgifter_basis_override: null,
      override_reason: 'Jämkning enligt beslut',
      run_totals: { total_tax: 6200, total_net: 23800, total_avgifter: 9426, total_employer_cost: 44157.12 },
    })
  })

  it('passes a refusal through with its code and details', async () => {
    setPayslipAdjustment.mockResolvedValue({
      ok: false,
      code: 'SALARY_RUN_ADJUSTMENT_NOT_REVIEW',
      details: { current_status: 'approved' },
    })
    expect(await op.run(ctx, INPUT, { dryRun: true })).toEqual({
      ok: false,
      code: 'SALARY_RUN_ADJUSTMENT_NOT_REVIEW',
      details: { current_status: 'approved' },
    })
  })
})
