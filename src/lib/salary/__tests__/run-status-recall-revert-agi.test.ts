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

import { revertSalaryRunToDraft, unapproveSalaryRun } from '../run-status-recall'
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
    updated_at: '2026-10-19T13:32:41.123456+00:00',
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

  it('a failed run read refuses with the database error, not as a run that does not exist', async () => {
    const db = createPayrollFakeDb(
      { salary_runs: [run(OCTOBER_RUN)], agi_declarations: [declaration('agi-november', OCTOBER_RUN)] },
      { failOn: ({ table, op }) => table === 'salary_runs' && op === 'select' },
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

  it.each([
    ['submitted', { status: 'submitted', submitted_at: '2026-12-12T08:00:00Z', kvittensnummer: 'kv-1' }],
    ['accepted', { status: 'accepted', submitted_at: '2026-12-12T08:00:00Z', kvittensnummer: 'kv-1' }],
    // The old manual download: its file may have been uploaded by hand.
    ['exported', { status: 'exported' }],
  ])('leaves a declaration that is %s exactly as it is, stamp included', async (_label, patch) => {
    const db = createPayrollFakeDb({
      salary_runs: [run(OCTOBER_RUN)],
      agi_declarations: [declaration('agi-november', OCTOBER_RUN, patch)],
    })

    expect(await revertSalaryRunToDraft(context(db), OCTOBER_RUN)).toMatchObject({
      ok: true,
      data: { deletedAgiDeclarationId: null },
    })
    expect(db.rows('agi_declarations')).toEqual([expect.objectContaining({ id: 'agi-november', ...patch })])
    expect(db.rows('salary_runs')[0]).toMatchObject({ status: 'draft', agi_generated_at: '2026-10-19T13:32:41Z' })
  })

  it('leaves the declaration of a run stamped with its kvittens, though the row still reads generated', async () => {
    const db = createPayrollFakeDb({
      salary_runs: [run(OCTOBER_RUN, { agi_submitted_at: '2026-12-12T08:00:00Z' })],
      agi_declarations: [declaration('agi-november', OCTOBER_RUN)],
    })

    expect(await revertSalaryRunToDraft(context(db), OCTOBER_RUN)).toMatchObject({
      ok: true,
      data: { deletedAgiDeclarationId: null },
    })
    expect(db.rows('agi_declarations')).toHaveLength(1)
    expect(db.rows('salary_runs')[0]).toMatchObject({ status: 'draft', agi_generated_at: '2026-10-19T13:32:41Z' })
  })

  it("keeps a generated declaration while its period's underlag is with Skatteverket", async () => {
    // The submit chain posts the underlag and locks the period for signing
    // while the row is still generated: the record is the only sign it is out.
    const db = createPayrollFakeDb({
      salary_runs: [run(OCTOBER_RUN)],
      agi_declarations: [declaration('agi-november', OCTOBER_RUN)],
      extension_data: [
        { company_id: C, extension_id: 'skatteverket', key: 'agi_submission_202611', value: '{"status":"underlag_submitted"}' },
      ],
    })

    const preview = await revertSalaryRunToDraft(context(db), OCTOBER_RUN, { dryRun: true })
    expect(preview).toMatchObject({ ok: true, dryRun: true, preview: { would_delete_agi_declaration_id: null } })

    expect(await revertSalaryRunToDraft(context(db), OCTOBER_RUN)).toMatchObject({
      ok: true,
      data: { deletedAgiDeclarationId: null },
    })
    expect(db.rows('agi_declarations')).toHaveLength(1)
    expect(db.rows('salary_runs')[0]).toMatchObject({ status: 'draft' })
  })

  it("is not held by another month's or another company's submission record", async () => {
    const db = createPayrollFakeDb({
      salary_runs: [run(OCTOBER_RUN)],
      agi_declarations: [declaration('agi-november', OCTOBER_RUN)],
      extension_data: [
        { company_id: C, extension_id: 'skatteverket', key: 'agi_submission_202610', value: '{}' },
        { company_id: 'company-2', extension_id: 'skatteverket', key: 'agi_submission_202611', value: '{}' },
      ],
    })

    expect(await revertSalaryRunToDraft(context(db), OCTOBER_RUN)).toMatchObject({
      ok: true,
      data: { deletedAgiDeclarationId: 'agi-november' },
    })
    expect(db.rows('agi_declarations')).toEqual([])
  })

  it('refuses and writes nothing when the submission record cannot be read', async () => {
    const db = createPayrollFakeDb(
      { salary_runs: [run(OCTOBER_RUN)], agi_declarations: [declaration('agi-november', OCTOBER_RUN)] },
      { failOn: ({ table }) => table === 'extension_data' },
    )

    expect(await revertSalaryRunToDraft(context(db), OCTOBER_RUN)).toMatchObject({ ok: false, code: 'UNKNOWN_ERROR' })
    expect(db.rows('salary_runs')[0]).toMatchObject({ status: 'review', agi_generated_at: '2026-10-19T13:32:41Z' })
    expect(db.rows('agi_declarations')).toHaveLength(1)
  })

  it.each([
    ['a payment file', { tax_payment_file_generated_at: '2026-12-10T08:00:00Z' }],
    ['a payment marked', { tax_paid_at: '2026-12-12T08:00:00Z' }],
    ['a payment voucher', { tax_payment_journal_entry_id: 'voucher-1' }],
  ])('keeps a declaration the tax was paid from (%s) and clears the generation stamp', async (_label, patch) => {
    const db = createPayrollFakeDb({
      salary_runs: [run(OCTOBER_RUN)],
      agi_declarations: [declaration('agi-november', OCTOBER_RUN, patch)],
    })

    expect(await revertSalaryRunToDraft(context(db), OCTOBER_RUN)).toMatchObject({
      ok: true,
      data: { deletedAgiDeclarationId: null },
    })
    expect(db.rows('agi_declarations')).toEqual([expect.objectContaining({ id: 'agi-november', ...patch })])
    expect(db.rows('salary_runs')[0]).toMatchObject({ status: 'draft', agi_generated_at: null })
  })

  describe('a month summed over several runs before the switch was turned off', () => {
    // SALARY_EXTRA_RUNS_COMPANY_IDS does not list the company here: the rows
    // still list their runs, and the step back reads them as a month's.
    it("keeps a month's declaration that lists another run's pay and leaves it covering no run", async () => {
      const db = createPayrollFakeDb({
        salary_runs: [run(OCTOBER_RUN)],
        agi_declarations: [declaration('agi-november', OCTOBER_RUN, { salary_run_ids: [OCTOBER_RUN, 'run-other'] })],
      })

      expect(await revertSalaryRunToDraft(context(db), OCTOBER_RUN)).toMatchObject({
        ok: true,
        data: { deletedAgiDeclarationId: null },
      })
      expect(db.rows('agi_declarations')).toEqual([expect.objectContaining({ id: 'agi-november', salary_run_ids: [] })])
    })

    it('keeps a declaration already left covering no run', async () => {
      const db = createPayrollFakeDb({
        salary_runs: [run(OCTOBER_RUN)],
        agi_declarations: [declaration('agi-november', OCTOBER_RUN, { salary_run_ids: [] })],
      })

      expect(await revertSalaryRunToDraft(context(db), OCTOBER_RUN)).toMatchObject({
        ok: true,
        data: { deletedAgiDeclarationId: null },
      })
      expect(db.rows('agi_declarations')).toHaveLength(1)
    })

    it("sees the run in another run's month declaration that is in signing or exported", async () => {
      for (const status of ['pending_signature', 'exported']) {
        const held = declaration('agi-november', 'run-other', { status, salary_run_ids: ['run-other', OCTOBER_RUN] })
        const reverting = createPayrollFakeDb({ salary_runs: [run(OCTOBER_RUN)], agi_declarations: [held] })
        expect(await revertSalaryRunToDraft(context(reverting), OCTOBER_RUN)).toMatchObject({ ok: true })
        // Seen as filed: the stamp stays and nothing is touched.
        expect(reverting.rows('salary_runs')[0]).toMatchObject({ status: 'draft', agi_generated_at: '2026-10-19T13:32:41Z' })
        expect(reverting.rows('agi_declarations')).toEqual([expect.objectContaining({ status, salary_run_ids: ['run-other', OCTOBER_RUN] })])

        const recalling = createPayrollFakeDb({
          salary_runs: [run(OCTOBER_RUN, { status: 'approved', payment_file_format: null, payment_file_generated_at: null })],
          agi_declarations: [held],
        })
        expect(await unapproveSalaryRun(context(recalling), OCTOBER_RUN)).toMatchObject({
          ok: false,
          code: 'SALARY_RUN_UNAPPROVE_AGI_FILED',
        })
      }
    })
  })

  it.each([
    ['moves to signing', { status: 'pending_signature' }],
    ['is paid from', { tax_paid_at: '2026-12-12T08:00:00Z' }],
    // A generation of another run of the month adds it: the row is rewritten,
    // and the trigger moves updated_at.
    ['gains another run', { salary_run_ids: [OCTOBER_RUN, 'run-other'], updated_at: '2026-10-19T13:35:00.000001+00:00' }],
  ])('keeps a declaration that %s between the read and the delete', async (_label, patch) => {
    const seed = { salary_runs: [run(OCTOBER_RUN)], agi_declarations: [declaration('agi-november', OCTOBER_RUN)] }
    const db = createPayrollFakeDb(seed, {
      beforeStatement: ({ table, op }) => {
        if (table === 'agi_declarations' && op === 'delete') db.edit('agi_declarations', 'agi-november', patch)
      },
    })

    expect(await revertSalaryRunToDraft(context(db), OCTOBER_RUN)).toMatchObject({
      ok: true,
      data: { deletedAgiDeclarationId: null },
    })
    expect(db.rows('agi_declarations')).toEqual([expect.objectContaining({ id: 'agi-november', ...patch })])
  })
})

describe('unapproveSalaryRun and a declaration that is not only generated', () => {
  const approved = (patch: Row = {}) =>
    run(OCTOBER_RUN, {
      status: 'approved',
      approved_by: 'user-1',
      approved_at: '2026-10-20T08:00:00Z',
      payment_file_format: null,
      payment_file_generated_at: null,
      ...patch,
    })

  it('keeps a declaration the tax was paid from', async () => {
    const db = createPayrollFakeDb({
      salary_runs: [approved()],
      agi_declarations: [declaration('agi-november', OCTOBER_RUN, { tax_paid_at: '2026-12-12T08:00:00Z' })],
    })

    expect(await unapproveSalaryRun(context(db), OCTOBER_RUN)).toMatchObject({
      ok: true,
      data: { deletedAgiDeclarationId: null },
    })
    expect(db.rows('agi_declarations')).toHaveLength(1)
    expect(db.rows('salary_runs')[0]).toMatchObject({ status: 'review', agi_generated_at: null })
  })

  it("keeps a declaration while its period's underlag is with Skatteverket", async () => {
    const db = createPayrollFakeDb({
      salary_runs: [approved()],
      agi_declarations: [declaration('agi-november', OCTOBER_RUN)],
      extension_data: [{ company_id: C, extension_id: 'skatteverket', key: 'agi_submission_202611', value: '{}' }],
    })

    const preview = await unapproveSalaryRun(context(db), OCTOBER_RUN, { dryRun: true })
    expect(preview).toMatchObject({ ok: true, dryRun: true, preview: { would_delete_agi_declaration_id: null } })
    expect(await unapproveSalaryRun(context(db), OCTOBER_RUN)).toMatchObject({
      ok: true,
      data: { deletedAgiDeclarationId: null },
    })
    expect(db.rows('agi_declarations')).toHaveLength(1)
  })

  it('refuses and writes nothing when the submission record cannot be read', async () => {
    const db = createPayrollFakeDb(
      { salary_runs: [approved()], agi_declarations: [declaration('agi-november', OCTOBER_RUN)] },
      { failOn: ({ table }) => table === 'extension_data' },
    )

    expect(await unapproveSalaryRun(context(db), OCTOBER_RUN)).toMatchObject({
      ok: false,
      code: 'SALARY_RUN_UNAPPROVE_FAILED',
    })
    expect(db.rows('salary_runs')[0]).toMatchObject({ status: 'approved' })
    expect(db.rows('agi_declarations')).toHaveLength(1)
  })

  it('a dry run refuses when the payslips already sent cannot be counted, instead of warning of none', async () => {
    const db = createPayrollFakeDb(
      { salary_runs: [approved()], agi_declarations: [declaration('agi-november', OCTOBER_RUN)] },
      { failOn: ({ table }) => table === 'salary_payslip_deliveries' },
    )

    expect(await unapproveSalaryRun(context(db), OCTOBER_RUN, { dryRun: true })).toMatchObject({
      ok: false,
      code: 'SALARY_RUN_UNAPPROVE_FAILED',
    })
    expect(db.rows('salary_runs')[0]).toMatchObject({ status: 'approved' })
  })

  it('refuses an exported declaration like a filed one and writes nothing', async () => {
    const db = createPayrollFakeDb({
      salary_runs: [approved()],
      agi_declarations: [declaration('agi-november', OCTOBER_RUN, { status: 'exported' })],
    })

    expect(await unapproveSalaryRun(context(db), OCTOBER_RUN)).toMatchObject({
      ok: false,
      code: 'SALARY_RUN_UNAPPROVE_AGI_FILED',
      details: { agi_status: 'exported' },
    })
    expect(db.rows('salary_runs')[0]).toMatchObject({ status: 'approved' })
    expect(db.rows('agi_declarations')).toHaveLength(1)
  })

  it('still deletes a declaration that is only generated', async () => {
    const db = createPayrollFakeDb({
      salary_runs: [approved()],
      agi_declarations: [declaration('agi-november', OCTOBER_RUN)],
    })

    expect(await unapproveSalaryRun(context(db), OCTOBER_RUN)).toMatchObject({
      ok: true,
      data: { deletedAgiDeclarationId: 'agi-november' },
    })
    expect(db.rows('agi_declarations')).toEqual([])
  })
})
