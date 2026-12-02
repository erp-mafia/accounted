/**
 * A run sent back from review to draft drops the AGI declaration it
 * generated in review and never filed.
 *
 * The case it comes from: an AGI was generated while the run was in review,
 * paid out in November. The run went back to draft, its payment date moved
 * to October (Godkänn's "move the date" walks exactly revert, new date,
 * calculate) and the October declaration was generated. The November
 * declaration stayed behind with the run's pay in it: it was answered as
 * November's declaration, and the run actually paid in November was refused
 * its AGI with AGI_PERIOD_CONFLICT, the October run "holding" the month.
 */
import { describe, expect, it, vi } from 'vitest'
import { createLogger } from '@/lib/logger'
import type { OperationContext } from '@/lib/operations/types'
import { createPayrollFakeDb, type Row } from './payroll-fake-db'

vi.mock('@/lib/events', () => ({ eventBus: { emit: vi.fn().mockResolvedValue(undefined) } }))

import { revertSalaryRunToDraft } from '../run-status-recall'
import { updateDraftSalaryRun } from '../update-run'
import { decideAgiWrite } from '../agi/generate-declaration'

const C = 'company-1'
const OCTOBER_RUN = 'run-october-pay'
const NOVEMBER_RUN = 'run-november-pay'

function run(id: string, patch: Row = {}): Row {
  return {
    id,
    company_id: C,
    status: 'review',
    period_year: 2026,
    period_month: 10,
    payment_date: '2026-11-25',
    voucher_series: 'L',
    notes: null,
    is_correction: false,
    corrects_run_id: null,
    agi_generated_at: '2026-10-19T13:32:41Z',
    agi_submitted_at: null,
    calculation_params: null,
    ...patch,
  }
}

function declaration(id: string, salaryRunId: string, patch: Row = {}): Row {
  return {
    id,
    company_id: C,
    salary_run_id: salaryRunId,
    salary_run_ids: null,
    period_year: 2026,
    period_month: 11,
    status: 'generated',
    submitted_at: null,
    total_gross: 868,
    total_tax: 260,
    total_avgifter: 180,
    ...patch,
  }
}

function context(db: ReturnType<typeof createPayrollFakeDb>): OperationContext {
  return { supabase: db.supabase, companyId: C, userId: 'user-1', log: createLogger('test') }
}

/** The November declaration's write decision for the run that is paid out in November. */
function novemberDecision(db: ReturnType<typeof createPayrollFakeDb>) {
  const row = db.rows('agi_declarations').find((d) => d.period_year === 2026 && d.period_month === 11) ?? null
  const holder = row ? (db.rows('salary_runs').find((r) => r.id === row.salary_run_id) ?? null) : null
  return decideAgiWrite(
    row as Parameters<typeof decideAgiWrite>[0],
    { id: NOVEMBER_RUN, corrects_run_id: null },
    holder as { status: string } | null,
  )
}

describe('revertSalaryRunToDraft and the AGI generated in review', () => {
  it('leaves no declaration in the month the run was paid out in before its payment date moved', async () => {
    const db = createPayrollFakeDb({
      salary_runs: [run(OCTOBER_RUN), run(NOVEMBER_RUN, { status: 'draft', period_month: 11, payment_date: '2026-11-23', agi_generated_at: null })],
      salary_run_employees: [],
      agi_declarations: [declaration('agi-november', OCTOBER_RUN)],
    })
    const ctx = context(db)

    const reverted = await revertSalaryRunToDraft(ctx, OCTOBER_RUN)
    expect(reverted).toMatchObject({ ok: true })
    expect(
      await updateDraftSalaryRun(db.supabase, { companyId: C, salaryRunId: OCTOBER_RUN, patch: { payment_date: '2026-10-23' } }),
    ).toMatchObject({ ok: true })

    // Nothing holds November for a run paid out in October, so November's own
    // run generates its declaration instead of being refused.
    expect(novemberDecision(db)).toBe('insert')
    expect(db.rows('agi_declarations')).toEqual([])
    expect(reverted).toMatchObject({ data: { deletedAgiDeclarationId: 'agi-november' } })
    expect(db.rows('salary_runs').find((r) => r.id === OCTOBER_RUN)).toMatchObject({
      status: 'draft',
      payment_date: '2026-10-23',
      agi_generated_at: null,
    })
  })

  it('leaves a declaration Skatteverket is signing exactly as it is', async () => {
    const db = createPayrollFakeDb({
      salary_runs: [run(OCTOBER_RUN)],
      agi_declarations: [declaration('agi-november', OCTOBER_RUN, { status: 'pending_signature' })],
    })

    expect(await revertSalaryRunToDraft(context(db), OCTOBER_RUN)).toMatchObject({
      ok: true,
      data: { deletedAgiDeclarationId: null },
    })
    expect(db.rows('agi_declarations')).toHaveLength(1)
    expect(db.rows('salary_runs')[0]).toMatchObject({ status: 'draft', agi_generated_at: '2026-10-19T13:32:41Z' })
  })

  it("keeps a correction run's declaration, the period's row, and clears the generation stamp", async () => {
    const db = createPayrollFakeDb({
      salary_runs: [run(OCTOBER_RUN, { is_correction: true, corrects_run_id: 'run-corrected' })],
      agi_declarations: [declaration('agi-november', OCTOBER_RUN)],
    })

    expect(await revertSalaryRunToDraft(context(db), OCTOBER_RUN)).toMatchObject({
      ok: true,
      data: { deletedAgiDeclarationId: null },
    })
    expect(db.rows('agi_declarations')).toHaveLength(1)
    expect(db.rows('salary_runs')[0]).toMatchObject({ status: 'draft', agi_generated_at: null })
  })

  it('writes nothing when the declarations cannot be read', async () => {
    const db = createPayrollFakeDb(
      { salary_runs: [run(OCTOBER_RUN)], agi_declarations: [declaration('agi-november', OCTOBER_RUN)] },
      { failOn: ({ table, op }) => table === 'agi_declarations' && op === 'select' },
    )

    expect(await revertSalaryRunToDraft(context(db), OCTOBER_RUN)).toMatchObject({ ok: false, code: 'UNKNOWN_ERROR' })
    expect(db.rows('salary_runs')[0]).toMatchObject({ status: 'review' })
    expect(db.rows('agi_declarations')).toHaveLength(1)
  })

  it('a dry run names the declaration it would delete and writes nothing', async () => {
    const db = createPayrollFakeDb({
      salary_runs: [run(OCTOBER_RUN)],
      agi_declarations: [declaration('agi-november', OCTOBER_RUN)],
    })

    const outcome = await revertSalaryRunToDraft(context(db), OCTOBER_RUN, { dryRun: true })

    expect(outcome).toMatchObject({
      ok: true,
      dryRun: true,
      preview: { would_change_status_to: 'draft', would_delete_agi_declaration_id: 'agi-november' },
    })
    expect(db.rows('salary_runs')[0]).toMatchObject({ status: 'review' })
    expect(db.rows('agi_declarations')).toHaveLength(1)
  })
})
