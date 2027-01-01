/**
 * /api/v1/companies/{companyId}/salary-runs/{id}
 *
 * GET    : return the full salary run including denormalised totals + journal
 *          entry references.
 * PATCH  : update payment_date / voucher_series / notes. ONLY allowed when
 *          status === 'draft'. Idempotent. Dry-runnable.
 * DELETE : remove the run. ONLY allowed when status === 'draft' (no
 *          verifikation has been posted yet, BFL 5 kap is not violated by a
 *          hard delete of an empty draft). Hard delete; the DB has ON DELETE
 *          CASCADE on salary_run_employees / salary_line_items.
 */

import { z } from 'zod'
import { ok, noContent } from '@/lib/api/v1/response'
import { dryRunPreview } from '@/lib/api/v1/dry-run'
import { registerEndpoint, dataEnvelope, NoBodyResponse } from '@/lib/api/v1/registry'
import { withApiV1 } from '@/lib/api/v1/with-api-v1'
import { v1ErrorResponse, v1ErrorResponseFromCode, v1ValidationError } from '@/lib/api/v1/errors'
import { readV1JsonBody } from '@/lib/api/v1/body'
import { deleteDraftSalaryRun } from '@/lib/salary/delete-run'
import { updateDraftSalaryRun, type SalaryRunHeaderPatch } from '@/lib/salary/update-run'
import { projectSalaryRunDetail } from '@/lib/salary/run-detail'
import { isoDateSchema } from '@/lib/invariants/zod'

const SalaryRunStatus = z.enum(['draft', 'review', 'approved', 'paid', 'booked', 'corrected'])

const SalaryRunDetail = z.object({
  id: z.string().uuid(),
  period_year: z.number().int(),
  period_month: z.number().int(),
  payment_date: z.string(),
  deviation_period_start: z.string().nullable(),
  deviation_period_end: z.string().nullable(),
  status: SalaryRunStatus,
  voucher_series: z.string(),
  external_pay_lines: z.boolean(),
  total_gross: z.number(),
  total_tax: z.number(),
  total_net: z.number(),
  total_avgifter: z.number(),
  total_vacation_accrual: z.number(),
  total_employer_cost: z.number(),
  salary_entry_id: z.string().uuid().nullable(),
  avgifter_entry_id: z.string().uuid().nullable(),
  vacation_entry_id: z.string().uuid().nullable(),
  agi_generated_at: z.string().nullable(),
  agi_submitted_at: z.string().nullable(),
  calculation_params: z.unknown().nullable(),
  approved_by: z.string().uuid().nullable(),
  approved_at: z.string().nullable(),
  paid_at: z.string().nullable(),
  booked_at: z.string().nullable(),
  booked_by: z.string().uuid().nullable(),
  notes: z.string().nullable(),
  created_at: z.string(),
  updated_at: z.string(),
})

registerEndpoint({
  operation: 'salary-runs.get',
  method: 'GET',
  path: '/api/v1/companies/:companyId/salary-runs/:id',
  summary: 'Get a salary run.',
  description:
    'Returns the salary run\'s lifecycle state, denormalised totals (gross/tax/net/avgifter/vacation/employer_cost), and references to the journal entries it produced (once :book has run).',
  useWhen:
    'You have a salary_run_id and need its current status: typically to decide which lifecycle verb to call next, or to display the run header in a UI.',
  doNotUseFor:
    'Per-employee breakdown: use GET /salary-runs/{id}/employees (list) or /salary-runs/{id}/employees/{employeeId} (payslip detail). Salary journal report: use GET /reports/salary-journal.',
  pitfalls: [
    'salary_entry_id / avgifter_entry_id / vacation_entry_id are null until POST /book has run. They reference the journal_entries table.',
    'total_* fields are 0 until POST /calculate has run.',
    'total_avgifter and total_employer_cost are before FoU-avdrag and regionalt stöd (in calculation_params: salary_rd_deduction, salary_regional_support). What the company pays is after them: totals.totalAmount of GET /reports/avgifter-basis (the booked runs of a year), or totals.totalAvgifterAmount when POST /salary-runs/{id}/generate-agi writes the run\'s declaration.',
  ],
  example: {
    response: {
      data: {
        id: 'run_a8f1…',
        period_year: 2026,
        period_month: 5,
        payment_date: '2026-05-25',
        status: 'approved',
        total_gross: 105000,
        total_tax: -28500,
        total_net: 76500,
        total_avgifter: 32991,
        total_employer_cost: 137991,
      },
      meta: { request_id: 'req_…', api_version: '2026-05-12' },
    },
  },
  scope: 'payroll:read',
  risk: 'low',
  idempotent: true,
  reversible: false,
  dryRunSupported: false,
  response: { success: dataEnvelope(SalaryRunDetail) },
})

export const GET = withApiV1<{ params: Promise<{ companyId: string; id: string }> }>(
  'salary-runs.get',
  async (_request, ctx, params) => {
    const { id } = await params.params
    const idParse = z.string().uuid().safeParse(id)
    if (!idParse.success) {
      return v1ErrorResponseFromCode('VALIDATION_ERROR', ctx.log, {
        requestId: ctx.requestId,
        details: { field: 'id', message: 'Salary-run id must be a UUID.' },
      })
    }

    const { data, error } = await ctx.supabase
      .from('salary_runs')
      .select('*')
      .eq('company_id', ctx.companyId!)
      .eq('id', idParse.data)
      .maybeSingle()

    if (error) {
      return v1ErrorResponse(error, ctx.log, { requestId: ctx.requestId })
    }
    if (!data) {
      return v1ErrorResponseFromCode('SALARY_RUN_NOT_FOUND', ctx.log, { requestId: ctx.requestId })
    }

    return ok(projectSalaryRunDetail(data), { requestId: ctx.requestId })
  },
)

// ──────────────────────────────────────────────────────────────────
// PATCH: update salary run (draft only)
// ──────────────────────────────────────────────────────────────────

const UpdateSalaryRunSchema = z.object({
  payment_date: isoDateSchema.optional(),
  voucher_series: z.string().regex(/^[A-Z]$/, 'Verifikationsserie måste vara en bokstav A-Z').optional(),
  notes: z.string().max(2000).nullable().optional(),
})

registerEndpoint({
  operation: 'salary-runs.update',
  method: 'PATCH',
  path: '/api/v1/companies/:companyId/salary-runs/:id',
  summary: 'Update a draft salary run.',
  description:
    'Updates payment_date, voucher_series, or notes on a draft salary run. ONLY allowed when status === "draft": once :calculate has advanced the run to review, these fields are frozen because they feed into the verifikation that :book will eventually post.',
  useWhen:
    'You created a draft, then noticed payment_date should be different (e.g. moved from the 25th to the 23rd) before running :calculate.',
  doNotUseFor:
    'Changing period_year / period_month (immutable: DELETE the draft and create a new one). Modifying employees in the run (not in v1 PR-1 scope).',
  pitfalls: [
    'Returns 400 SALARY_RUN_PATCH_NOT_DRAFT if status !== "draft".',
    'period_year + period_month are immutable post-create.',
    'payment_date may fall outside the run\'s period month (lön i efterskott): the AGI redovisningsperiod follows the payment month (kontantprincipen), so a run for August paid on 25 September is declared for September.',
    'A correction run whose pay is already declared to Skatteverket cannot move to another payout month: 409 SALARY_CORRECTION_PAYOUT_MONTH_FILED.',
    'Supplying payment_date clears every roster row\'s calculation_breakdown, so an already-calculated run must be recalculated before :approve/:book.',
  ],
  example: {
    request: { payment_date: '2026-05-23' },
    response: { data: { id: 'run_…', payment_date: '2026-05-23', status: 'draft' } },
  },
  scope: 'payroll:write',
  risk: 'low',
  idempotent: true,
  reversible: false,
  dryRunSupported: true,
  request: { body: UpdateSalaryRunSchema },
  response: { success: dataEnvelope(SalaryRunDetail) },
})

export const PATCH = withApiV1<{ params: Promise<{ companyId: string; id: string }> }>(
  'salary-runs.update',
  async (request, ctx, params) => {
    const { id } = await params.params
    const idParse = z.string().uuid().safeParse(id)
    if (!idParse.success) {
      return v1ErrorResponseFromCode('VALIDATION_ERROR', ctx.log, {
        requestId: ctx.requestId,
        details: { field: 'id', message: 'Salary-run id must be a UUID.' },
      })
    }

    const rawBodyResult = await readV1JsonBody(request, ctx)
    if (!rawBodyResult.ok) return rawBodyResult.response
    const rawBody = rawBodyResult.body

    // OWASP V4.5: require a plain JSON object. Zod would catch a non-object
    // body downstream, but the rawKeys filter below uses Object.keys on
    // rawBody directly: guarding here makes the contract explicit and the
    // Object.keys call unambiguously safe.
    if (typeof rawBody !== 'object' || rawBody === null || Array.isArray(rawBody)) {
      return v1ErrorResponseFromCode('VALIDATION_ERROR', ctx.log, {
        requestId: ctx.requestId,
        details: { field: 'body', message: 'Body must be a JSON object.' },
      })
    }

    const parsed = UpdateSalaryRunSchema.safeParse(rawBody)
    if (!parsed.success) return v1ValidationError(ctx, parsed.error)
    const body = parsed.data

    // Filter the explicitly-supplied keys so unmentioned columns aren't
    // overwritten to their `default()` values. Same OWASP V4.5 defense-in-
    // depth as employees PATCH: strip prototype-polluting own-properties
    // before extracting the key list. The intersection with the Zod-parsed
    // `body` already prevents these keys from reaching the DB, but the
    // filter makes the intent unambiguous.
    const POLLUTING_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
    const rawKeys = Object.keys(rawBody as object).filter((k) => !POLLUTING_KEYS.has(k))
    const patch: SalaryRunHeaderPatch = {}
    if (rawKeys.includes('payment_date') && body.payment_date !== undefined) patch.payment_date = body.payment_date
    if (rawKeys.includes('voucher_series') && body.voucher_series !== undefined) patch.voucher_series = body.voucher_series
    if (rawKeys.includes('notes')) patch.notes = body.notes ?? null

    // The draft-only guard, the optimistic lock and the calculation clear on
    // a supplied payment_date are lib/salary/update-run.ts, shared with the
    // dashboard PATCH and the MCP update tool.
    const result = await updateDraftSalaryRun(ctx.supabase, {
      companyId: ctx.companyId!,
      salaryRunId: idParse.data,
      patch,
      dryRun: ctx.dryRun,
      columns: '*',
    })
    if (!result.ok) {
      if (result.code === 'INTERNAL_ERROR') {
        return v1ErrorResponse(new Error(String(result.details?.message)), ctx.log, { requestId: ctx.requestId })
      }
      return v1ErrorResponseFromCode(result.code, ctx.log, {
        requestId: ctx.requestId,
        details: result.details,
      })
    }

    const row = projectSalaryRunDetail(result.data.row)
    if (ctx.dryRun) {
      return dryRunPreview(row, { requestId: ctx.requestId, log: ctx.log })
    }
    return ok(row, { requestId: ctx.requestId })
  },
)

// ──────────────────────────────────────────────────────────────────
// DELETE: hard-delete (draft only)
// ──────────────────────────────────────────────────────────────────

registerEndpoint({
  operation: 'salary-runs.delete',
  method: 'DELETE',
  path: '/api/v1/companies/:companyId/salary-runs/:id',
  summary: 'Delete a draft salary run.',
  description:
    'Hard-deletes a salary run. ONLY allowed when status === "draft": once the run has calculated numbers or posted a verifikation, BFL 5 kap immutability applies and storno is the only correction path. CASCADE deletes salary_run_employees and salary_line_items.',
  useWhen:
    'You created a run by mistake or want to recreate it with different period_month. Only draft runs can be deleted.',
  doNotUseFor:
    'Reverting a booked run (POST /salary-runs/{id}/correct). Hiding a run from listings (no soft-delete on this table: drafts are truly removed).',
  pitfalls: [
    'Returns 400 SALARY_RUN_DELETE_NOT_DRAFT for any status other than draft.',
    'A draft can still be held: 409 SALARY_RUN_DELETE_BLOCKED_BY_PAYMENT_FILE, _BY_BANK_PAYMENT (one that was put up for signing or sent to the bank) or _BY_AGI (made from the run and kept: edit the run instead; an AGI does not change with it, so generate it again, and file it again if it was filed), or _BY_LATE_DAYS (remove those days first).',
    'Hard delete: the salary_run_employees + salary_line_items rows cascade away, and so do bank payments for the run that were cancelled before they were put up for signing.',
    'Idempotent in the absent-row sense: DELETE on a non-existent id returns 404 SALARY_RUN_NOT_FOUND rather than re-emitting a deletion event.',
  ],
  example: { response: { data: null } },
  scope: 'payroll:write',
  risk: 'low',
  idempotent: true,
  reversible: false,
  dryRunSupported: true,
  response: { success: NoBodyResponse },
})

export const DELETE = withApiV1<{ params: Promise<{ companyId: string; id: string }> }>(
  'salary-runs.delete',
  async (_request, ctx, params) => {
    const { id } = await params.params
    const idParse = z.string().uuid().safeParse(id)
    if (!idParse.success) {
      return v1ErrorResponseFromCode('VALIDATION_ERROR', ctx.log, {
        requestId: ctx.requestId,
        details: { field: 'id', message: 'Salary-run id must be a UUID.' },
      })
    }

    const result = await deleteDraftSalaryRun(ctx.supabase, {
      companyId: ctx.companyId!,
      salaryRunId: idParse.data,
      dryRun: ctx.dryRun,
    })
    if (!result.ok) {
      switch (result.code) {
        case 'DB_ERROR':
          return v1ErrorResponse(result.error, ctx.log, { requestId: ctx.requestId })
        case 'SALARY_RUN_NOT_FOUND':
          return v1ErrorResponseFromCode('SALARY_RUN_NOT_FOUND', ctx.log, { requestId: ctx.requestId })
        default:
          // SALARY_RUN_DELETE_NOT_DRAFT, or SALARY_RUN_DELETE_HAS_JOURNAL_ENTRY
          // when the locked write matched no row (lib/salary/delete-run.ts).
          return v1ErrorResponseFromCode(result.code, ctx.log, {
            requestId: ctx.requestId,
            details: result.details,
          })
      }
    }

    if (ctx.dryRun) {
      return dryRunPreview(result.data, { requestId: ctx.requestId, log: ctx.log })
    }

    return noContent({ requestId: ctx.requestId })
  },
)
