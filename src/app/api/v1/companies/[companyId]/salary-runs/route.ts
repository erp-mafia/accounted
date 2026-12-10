/**
 * /api/v1/companies/{companyId}/salary-runs: list + create salary runs.
 *
 * GET   : list with filters (period_year, status). Cursor pagination on
 *         (created_at ASC, id ASC). The query is lib/salary/list-runs.ts,
 *         shared with the MCP tool gnubok_list_salary_runs.
 * POST  : create a new monthly salary run. New runs start in `draft` status,
 *         empty: employees are added with POST /salary-runs/{id}/employees and
 *         the calculations populated by POST /salary-runs/{id}/calculate.
 *         Created through lib/salary/create-run.ts, the dashboard and MCP
 *         service (series rule, avvikelseperiod guard, salary_run.created).
 *         Idempotent (mandatory Idempotency-Key). Dry-runnable.
 *
 * At most one live run per (company_id, period_year, period_month) is
 * enforced by a partial unique index; duplicate creation returns 409
 * SALARY_RUN_DUPLICATE_PERIOD.
 */

import { z } from 'zod'
import { created, paginated } from '@/lib/api/v1/response'
import { dryRunPreview } from '@/lib/api/v1/dry-run'
import { parsePaginationParams, PaginationQueryShape } from '@/lib/api/v1/pagination'
import { registerEndpoint, listEnvelope, dataEnvelope } from '@/lib/api/v1/registry'
import { withApiV1 } from '@/lib/api/v1/with-api-v1'
import { v1ErrorResponseFromCode, v1ValidationError } from '@/lib/api/v1/errors'
import { readV1JsonBody } from '@/lib/api/v1/body'
import { CreateSalaryRunSchema } from '@/lib/api/schemas'
import { v1OutcomeResponse } from '@/lib/operations/v1'
import {
  createSalaryRunWithEmployees,
  resolveSalaryRunSeries,
  SalaryRunExistsError,
} from '@/lib/salary/create-run'
import {
  assertNoDeviationOverlap,
  resolveDeviationWindowForNewRun,
  SalaryDeviationPeriodError,
} from '@/lib/salary/deviation-period'
import {
  listSalaryRuns,
  SalaryRunListFiltersSchema,
  SalaryRunStatusSchema as SalaryRunStatus,
} from '@/lib/salary/list-runs'
import { isExternalPayLinesRun } from '@/lib/salary/external-pay-lines'

const SalaryRunSummary = z.object({
  id: z.string().uuid(),
  period_year: z.number().int(),
  period_month: z.number().int(),
  payment_date: z.string(),
  deviation_period_start: z.string().nullable(),
  deviation_period_end: z.string().nullable(),
  status: SalaryRunStatus,
  voucher_series: z.string(),
  total_gross: z.number(),
  total_tax: z.number(),
  total_net: z.number(),
  total_avgifter: z.number(),
  total_employer_cost: z.number(),
  agi_generated_at: z.string().nullable(),
  agi_submitted_at: z.string().nullable(),
  approved_at: z.string().nullable(),
  paid_at: z.string().nullable(),
  booked_at: z.string().nullable(),
  created_at: z.string(),
})

const SalaryRunsListResponse = listEnvelope(SalaryRunSummary)

const ListQuery = SalaryRunListFiltersSchema.extend(PaginationQueryShape)

registerEndpoint({
  operation: 'salary-runs.list',
  method: 'GET',
  path: '/api/v1/companies/:companyId/salary-runs',
  summary: 'List salary runs.',
  description:
    'Returns salary runs in created-first order with their lifecycle status (draft|review|approved|paid|booked|corrected) and denormalised totals. Filters: ?period_year=YYYY, ?status=draft.',
  useWhen:
    'You need an overview of payroll activity: for building a list view, finding the current open run, or resolving a salary_run_id before invoking a lifecycle verb.',
  doNotUseFor:
    'Per-employee details (those live on the detail endpoint). Salary journal report (use GET /reports/salary-journal in Phase 5 PR-3).',
  pitfalls: [
    'A company has at most one salary run per (period_year, period_month). The unique constraint is at the DB layer.',
    'Totals are denormalised: they are 0 until POST /calculate runs.',
    '`corrected` status is reached via the internal /correct route (not yet exposed on v1): Phase 5 PR-1 ships create/calculate/approve/mark-paid/book/generate-agi only.',
  ],
  example: {
    response: {
      data: [
        {
          id: 'run_a8f1…',
          period_year: 2026,
          period_month: 5,
          payment_date: '2026-05-25',
          status: 'draft',
          voucher_series: 'A',
          total_gross: 0,
          total_tax: 0,
          total_net: 0,
          total_avgifter: 0,
          total_employer_cost: 0,
        },
      ],
      meta: { request_id: 'req_…', api_version: '2026-05-12', next_cursor: null },
    },
  },
  scope: 'payroll:read',
  risk: 'low',
  idempotent: true,
  reversible: false,
  dryRunSupported: false,
  request: { query: ListQuery },
  response: { success: SalaryRunsListResponse },
})

export const GET = withApiV1<{ params: Promise<{ companyId: string }> }>(
  'salary-runs.list',
  async (request, ctx) => {
    const url = new URL(request.url)
    const { limit, cursor } = parsePaginationParams(url)

    const filtersResult = SalaryRunListFiltersSchema.safeParse({
      period_year: url.searchParams.get('period_year') ?? undefined,
      status: url.searchParams.get('status') ?? undefined,
    })
    if (!filtersResult.success) return v1ValidationError(ctx, filtersResult.error)
    const filters = filtersResult.data

    const outcome = await listSalaryRuns(
      { supabase: ctx.supabase, companyId: ctx.companyId! },
      { periodYear: filters.period_year, status: filters.status, cursor, limit },
    )
    if (!outcome.ok) return v1OutcomeResponse(outcome, ctx)

    return paginated(outcome.data.runs, {
      requestId: ctx.requestId,
      nextCursor: outcome.data.next_cursor ?? undefined,
    })
  },
)

// ──────────────────────────────────────────────────────────────────
// POST: create salary run
// ──────────────────────────────────────────────────────────────────

const SalaryRunCreated = SalaryRunSummary.extend({
  external_pay_lines: z.boolean(),
  notes: z.string().nullable(),
  calculation_params: z.unknown().nullable(),
  updated_at: z.string(),
})

/** The columns the create response returns: the created row projected to them. */
const SALARY_RUN_DETAIL_KEYS = [
  'id', 'period_year', 'period_month', 'payment_date', 'deviation_period_start', 'deviation_period_end',
  'status', 'voucher_series', 'total_gross', 'total_tax', 'total_net', 'total_avgifter',
  'total_vacation_accrual', 'total_employer_cost', 'salary_entry_id', 'avgifter_entry_id',
  'vacation_entry_id', 'agi_generated_at', 'agi_submitted_at', 'calculation_params', 'approved_by',
  'approved_at', 'paid_at', 'booked_at', 'booked_by', 'notes', 'created_at', 'updated_at',
] as const

function projectRunDetail(row: Record<string, unknown>): Record<string, unknown> {
  return {
    ...Object.fromEntries(SALARY_RUN_DETAIL_KEYS.map((key) => [key, row[key] ?? null])),
    external_pay_lines: isExternalPayLinesRun(row),
  }
}

registerEndpoint({
  operation: 'salary-runs.create',
  method: 'POST',
  path: '/api/v1/companies/:companyId/salary-runs',
  summary: 'Create a salary run.',
  description:
    'Creates a draft salary run for the given period (period_year, period_month). The run starts empty: add employees with POST /salary-runs/{id}/employees, then POST /salary-runs/{id}/calculate. Requires Idempotency-Key. Dry-runnable.',
  useWhen:
    'You are starting a new month\'s payroll. Use dry-run first to validate the period + voucher_series choice without committing.',
  doNotUseFor:
    'Adding employees to an existing run (POST /salary-runs/{id}/employees).',
  pitfalls: [
    'Idempotency-Key is mandatory.',
    'Duplicate (period_year, period_month) for the same company returns 409 SALARY_RUN_DUPLICATE_PERIOD.',
    'Avvikelseperiod: absence and worked days are read from deviation_period_start..deviation_period_end, NOT necessarily from the pay month. Omit both to use the company setting (salary_deviation_period: same_month by default, previous_month for "innevarande månads lön, föregående månads avvikelser"), or pass both explicitly. A window that overlaps another live run returns 409 SALARY_RUN_DEVIATION_PERIOD_OVERLAP (the same day would be deducted twice); one date without the other, or a span over 62 days, returns 400 SALARY_RUN_DEVIATION_PERIOD_INVALID.',
    'period_month is 1-12. The DB CHECK enforces this: a 0 or 13 returns 400 VALIDATION_ERROR before reaching the DB.',
    'voucher_series omitted: the company\'s salary series (its voucher series setting for salary_payment, K on the standard set, A when the company has none), the series the dashboard and MCP use. A dry run previews it. Send a letter only to override it for this run.',
    'A newly-created run has no employees: :calculate without employees returns 400 SALARY_RUN_NO_EMPLOYEES.',
    'Send external_pay_lines set to true when another system already computed the payslip (time reporting, collective-agreement supplements, absence deductions). Such a run seeds no Grundlön or Timlön row and :calculate derives no pay row: send the employee\'s own monthly_salary or hourly_salary row (several are summed into the base), the absence rows (sick_karens, sick_day2_14, sick_day15_plus, vab, parental_leave, unpaid_leave: negative for a deduction, sick_day2_14 positive for the sjuklön), the övertid and OB rows, the förmåner and standing lines (benefit_*, deductions: the employee\'s registered ones are not applied on such a run) and any semesterersattning or vacation row as lines (a monthly employee\'s semesterlöneavdrag as a negative monthly_salary row, obetald semester as a vacation row of category unpaid with the days only, for monthly pay plus a negative unpaid_leave row, the semesterlön as the vacation row\'s amount); under sammalöneregeln the semesterlön of the rörliga lönedelar is still accrued and paid after the semesterår by Accounted, so do not send it; Accounted then computes tax, avgifter, vacation accrual, booking and AGI on them. Absence is still registered for AGI frånvarouppgifter, but deducts nothing on such a run. For hourly pay the Timlön rows carry the hours worked only: never pay absent hours as Timlön and deduct them (on procentregeln :calculate refuses for hourly pay any negative sick_day2_14, sick_day15_plus, vab or parental_leave line and negative sick_karens lines that together exceed the day 1-14 sjuklön; a positive one, a repaid karensavdrag, is not counted), send the sjuklön (sick_karens, sick_day2_14) for sick hours, the sjuklön on lost OB and overtime on sick_day2_14 lines too, never as an ob_* or overtime line; Accounted adds the registered semesterlönegrundande absence hours at the timlön to the procentregeln underlag itself. Under sammalöneregeln send every fixed monthly pay component (a personligt tillägg or branschvanetillägg included) as a monthly_salary row: other, overtime, OB, bonus and commission rows are rörlig lön, whose semesterlön Accounted accrues and pays after the semesterår. It cannot be changed after creation; a correction run keeps it.',
  ],
  example: {
    request: {
      period_year: 2026,
      period_month: 5,
      payment_date: '2026-05-25',
      voucher_series: 'L',
      deviation_period_start: '2026-04-01',
      deviation_period_end: '2026-04-30',
    },
    response: {
      data: {
        id: 'run_a8f1…',
        period_year: 2026,
        period_month: 5,
        payment_date: '2026-05-25',
        deviation_period_start: '2026-04-01',
        deviation_period_end: '2026-04-30',
        status: 'draft',
        voucher_series: 'L',
      },
      meta: { request_id: 'req_…', api_version: '2026-05-12' },
    },
  },
  scope: 'payroll:write',
  risk: 'low',
  idempotent: true,
  reversible: true,
  dryRunSupported: true,
  request: { body: CreateSalaryRunSchema },
  response: { success: dataEnvelope(SalaryRunCreated) },
})

export const POST = withApiV1<{ params: Promise<{ companyId: string }> }>(
  'salary-runs.create',
  async (request, ctx) => {
    const rawBodyResult = await readV1JsonBody(request, ctx)
    if (!rawBodyResult.ok) return rawBodyResult.response
    const rawBody = rawBodyResult.body

    const parsed = CreateSalaryRunSchema.safeParse(rawBody)
    if (!parsed.success) return v1ValidationError(ctx, parsed.error)
    const body = parsed.data

    const deviationError = (err: SalaryDeviationPeriodError) =>
      v1ErrorResponseFromCode(err.code, ctx.log, { requestId: ctx.requestId, details: err.details })

    if (ctx.dryRun) {
      // Same resolution the create service runs: explicit dates win, else the
      // company setting; an overlap with another live run is a 409 here too.
      let deviationWindow: { start: string; end: string }
      try {
        const resolved = await resolveDeviationWindowForNewRun(ctx.supabase, ctx.companyId!, {
          periodYear: body.period_year,
          periodMonth: body.period_month,
          explicitStart: body.deviation_period_start,
          explicitEnd: body.deviation_period_end,
        })
        deviationWindow = resolved.window
        await assertNoDeviationOverlap(ctx.supabase, ctx.companyId!, deviationWindow)
      } catch (err) {
        if (err instanceof SalaryDeviationPeriodError) return deviationError(err)
        throw err
      }
      const voucherSeries = await resolveSalaryRunSeries(ctx.supabase, ctx.companyId!, body.voucher_series)

      return dryRunPreview(
        {
          id: null,
          period_year: body.period_year,
          period_month: body.period_month,
          payment_date: body.payment_date,
          deviation_period_start: deviationWindow.start,
          deviation_period_end: deviationWindow.end,
          status: 'draft' as const,
          voucher_series: voucherSeries,
          external_pay_lines: isExternalPayLinesRun(body),
          total_gross: 0,
          total_tax: 0,
          total_net: 0,
          total_avgifter: 0,
          total_vacation_accrual: 0,
          total_employer_cost: 0,
          notes: body.notes ?? null,
          calculation_params: null,
          approved_by: null,
          approved_at: null,
          paid_at: null,
          booked_at: null,
          booked_by: null,
          agi_generated_at: null,
          agi_submitted_at: null,
          created_at: null,
          updated_at: null,
        },
        { requestId: ctx.requestId, log: ctx.log },
      )
    }

    let run: Record<string, unknown>
    try {
      const createdRun = await createSalaryRunWithEmployees(ctx.supabase, ctx.companyId!, ctx.userId, {
        periodYear: body.period_year,
        periodMonth: body.period_month,
        paymentDate: body.payment_date,
        voucherSeries: body.voucher_series,
        notes: body.notes,
        deviationPeriodStart: body.deviation_period_start,
        deviationPeriodEnd: body.deviation_period_end,
        // v1 documents an empty run, filled with POST /salary-runs/{id}/employees.
        seedEmployees: false,
        externalPayLines: isExternalPayLinesRun(body),
      })
      run = createdRun.run
    } catch (err) {
      if (err instanceof SalaryDeviationPeriodError) return deviationError(err)
      if (err instanceof SalaryRunExistsError) {
        return v1ErrorResponseFromCode('SALARY_RUN_DUPLICATE_PERIOD', ctx.log, {
          requestId: ctx.requestId,
          details: {
            field: 'period',
            period_year: body.period_year,
            period_month: body.period_month,
            ...(err.existingId ? { existing_id: err.existingId, existing_status: err.existingStatus } : {}),
          },
        })
      }
      throw err
    }

    return created(projectRunDetail(run), { requestId: ctx.requestId })
  },
  { requireIdempotencyKey: true },
)
