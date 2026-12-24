/**
 * gnubok_set_rd_deduction_month (lib/operations/salary-run-rd-deduction.ts):
 * the staged title names whose month was answered with what, the approval is
 * held to the month the preview named, and refusals pass through.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const setRdMonthAnswers = vi.hoisted(() => vi.fn())
vi.mock('@/lib/salary/rd-month', async (original) => ({
  ...(await original<typeof import('@/lib/salary/rd-month')>()),
  setRdMonthAnswers,
}))

import { salaryRunsRdDeductionSet as op } from '../salary-run-rd-deduction'

const RUN_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const EMPLOYEE_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const INPUT = { salary_run_id: RUN_ID, answers: [{ employee_id: EMPLOYEE_ID, answer: 'hours_met' as const }] }
const ctx = { supabase: {}, companyId: 'company-1', userId: 'user-1' } as never

const row = (employee_name: string, answer: string | null) => ({ employee_id: EMPLOYEE_ID, employee_name, previous: null, answer })
const title = (answers: unknown[]) => op.mcp!.stage!.title(INPUT, { month: '2026-12', answers })?.text

beforeEach(() => vi.clearAllMocks())

describe('the staged title', () => {
  it('says whose month was answered with what', () => {
    expect(title([row('Anna Ek', 'hours_met'), row('Bo Ek', 'not_met')])).toBe('FoU-avdrag 2026-12: ja för Anna Ek, nej för Bo Ek')
    expect(title([row('Anna Ek', 'four_months_before')])).toContain('fyra månaderna innan')
    expect(title([row('Anna Ek', null)])).toBe('FoU-avdrag 2026-12: inget svar för Anna Ek')
  })

  it('counts them when they are many', () => {
    expect(title(['A', 'B', 'C', 'D'].map((name) => row(name, 'hours_met')))).toBe('FoU-avdrag 2026-12: ja för 4 anställda')
  })
})

describe('the run', () => {
  it('pins the month the preview named', () => {
    expect(op.mcp!.stage!.pinParams!(INPUT, { month: '2026-12' })).toEqual({ ...INPUT, month: '2026-12' })
  })

  it('previews without writing, then saves as the person who approves', async () => {
    const data = { salary_run_id: RUN_ID, month: '2026-12', answers: [], needs_calculation: true }
    setRdMonthAnswers.mockResolvedValue({ ok: true, data })
    expect(await op.run(ctx, INPUT, { dryRun: true })).toEqual({ ok: true, dryRun: true, preview: data })
    expect(await op.run(ctx, { ...INPUT, month: '2026-12' }, { dryRun: false })).toEqual({ ok: true, data })
    expect(setRdMonthAnswers.mock.calls.map(([, args]) => args)).toEqual([
      { companyId: 'company-1', userId: 'user-1', salaryRunId: RUN_ID, answers: INPUT.answers, month: undefined, dryRun: true },
      { companyId: 'company-1', userId: 'user-1', salaryRunId: RUN_ID, answers: INPUT.answers, month: '2026-12', dryRun: false },
    ])
  })

  it("passes the service's refusal on", async () => {
    setRdMonthAnswers.mockResolvedValue({ ok: false, code: 'SALARY_RUN_RD_MONTH_MOVED', details: { current_month: '2027-01' } })
    expect(await op.run(ctx, INPUT, { dryRun: false })).toMatchObject({ ok: false, code: 'SALARY_RUN_RD_MONTH_MOVED' })
  })
})
