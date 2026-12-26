/**
 * /api/v1/companies/{companyId}/employees/{id}/absence
 *
 * GET    : list absence days in a date range (max 92 days: the range IS the
 *          pagination, no cursor).
 * PUT    : range upsert. Expands [from, to] to per-day rows on the natural
 *          key (employee, date, type). Truly idempotent: retries converge.
 * DELETE : range delete (optional type filter). Returns deleted_count.
 *
 * Storage is per-day (sjuklönelagen karens/day-14 boundaries and AGI 2025+
 * per-event Frånvarouppgift derive from day rows); the range payload is API
 * ergonomics only. Pre-cutover backfill is legal at any date: imported
 * history feeds the sick-segment lookback in the calculation engine.
 */

import { z } from 'zod'
import { ok, type ResponseWarning } from '@/lib/api/v1/response'
import { dryRunPreview } from '@/lib/api/v1/dry-run'
import { registerEndpoint, dataEnvelope, listEnvelope } from '@/lib/api/v1/registry'
import { withApiV1 } from '@/lib/api/v1/with-api-v1'
import { v1ErrorResponseFromCode, v1ValidationError } from '@/lib/api/v1/errors'
import { readV1JsonBody } from '@/lib/api/v1/body'
import { AbsenceTypeSchema } from '@/lib/api/schemas'
import {
  ABSENCE_RANGE_MAX_DAYS,
  deleteAbsenceRange,
  listAbsenceDays,
  upsertAbsenceRange,
} from '@/lib/salary/absence'
import { CarriedToRunIdSchema } from '@/lib/salary/late-days'
import { AbsenceDayResourceSchema, toAbsenceDayResource } from '@/lib/salary/register-day-resources'
import { isoDateSchema } from '@/lib/invariants/zod'

const AbsenceDay = AbsenceDayResourceSchema

const RangeQuery = z
  .object({
    from: isoDateSchema.describe('YYYY-MM-DD. First day of the range (inclusive). Required.'),
    to: isoDateSchema.describe('YYYY-MM-DD. Last day of the range (inclusive), not before from. Required.'),
    type: AbsenceTypeSchema.optional().describe('Only days of this absence type. Default: every type.'),
  })
  .refine((v) => v.from <= v.to, { message: 'from must be <= to', path: ['from'] })

registerEndpoint({
  operation: 'employees.absence.list',
  method: 'GET',
  path: '/api/v1/companies/:companyId/employees/:id/absence',
  summary: 'List absence days for an employee in a date range.',
  description:
    'Returns per-day absence rows (sick, vacation, vab, ...) between ?from and ?to (inclusive, max 92 days). No cursor pagination: the bounded range is the page. Optional ?type filter.',
  useWhen:
    'You need an employee\'s registered absence: to reconcile with an external time-tracking system, to verify what the salary engine will derive, or to display a calendar.',
  doNotUseFor:
    'The derived pay impact (karensavdrag, sjuklön lines): that lives on the payslip detail after :calculate. Worked hours for hourly staff: GET /employees/{id}/worked-days. All employees, or only what changed: GET /salary/absence-days.',
  pitfalls: [
    'Ranges over 92 days return 400 ABSENCE_RANGE_TOO_LARGE: iterate quarters instead.',
    'A day can carry multiple rows with different absence_type values (e.g. half-day sick + half-day vab).',
    'Rows may reference the salary run that consumed them via salary_run_employee_id.',
    'carried_to_run_id names the later run a late day is carried to: that run deducts it and reports it in its AGI, not the run whose window holds the date.',
  ],
  example: {
    response: {
      data: [
        {
          salary_absence_day_id: 'abs_91d2…',
          absence_date: '2026-03-03',
          absence_type: 'sick',
          hours: 8,
          notes: null,
        },
      ],
      meta: { request_id: 'req_…', api_version: '2026-05-12' },
    },
  },
  scope: 'payroll:read',
  risk: 'low',
  idempotent: true,
  reversible: false,
  dryRunSupported: false,
  request: { query: RangeQuery },
  response: { success: listEnvelope(AbsenceDay) },
})

export const GET = withApiV1<{ params: Promise<{ companyId: string; id: string }> }>(
  'employees.absence.list',
  async (request, ctx, params) => {
    const { id } = await params.params
    const idParse = z.string().uuid().safeParse(id)
    if (!idParse.success) {
      return v1ErrorResponseFromCode('VALIDATION_ERROR', ctx.log, {
        requestId: ctx.requestId,
        details: { field: 'id', message: 'Employee id must be a UUID.' },
      })
    }

    const url = new URL(request.url)
    const parsed = RangeQuery.safeParse({
      from: url.searchParams.get('from') ?? undefined,
      to: url.searchParams.get('to') ?? undefined,
      type: url.searchParams.get('type') ?? undefined,
    })
    if (!parsed.success) return v1ValidationError(ctx, parsed.error)
    const { from, to, type } = parsed.data

    // Same cap as writes: the bounded range is the pagination contract.
    const spanMs = Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)
    if (spanMs < 0 || spanMs / 86_400_000 + 1 > ABSENCE_RANGE_MAX_DAYS) {
      return v1ErrorResponseFromCode('ABSENCE_RANGE_TOO_LARGE', ctx.log, {
        requestId: ctx.requestId,
        details: { from, to, max_days: ABSENCE_RANGE_MAX_DAYS },
      })
    }

    const result = await listAbsenceDays(ctx.supabase, {
      companyId: ctx.companyId!,
      employeeId: idParse.data,
      from,
      to,
      absenceType: type,
    })

    if (!result.ok) {
      return v1ErrorResponseFromCode(result.code, ctx.log, {
        requestId: ctx.requestId,
        details: result.details,
      })
    }

    return ok(result.data.map(toAbsenceDayResource), { requestId: ctx.requestId })
  },
)

// ──────────────────────────────────────────────────────────────────
// PUT: range upsert
// ──────────────────────────────────────────────────────────────────

const UpsertRangeBody = z
  .object({
    from: isoDateSchema,
    to: isoDateSchema,
    absence_type: AbsenceTypeSchema,
    hours_per_day: z
      .number()
      .positive()
      .max(24)
      .optional()
      .describe('Hours each day. Omitted: one scheduled day of the employee (hours_per_week / workdays_per_week).'),
    notes: z.string().max(2000).optional(),
    include_weekends: z.boolean().default(false),
    carried_to_run_id: CarriedToRunIdSchema.optional(),
  })
  .refine((v) => v.from <= v.to, { message: 'from must be <= to', path: ['from'] })

const UpsertRangeResponse = z.object({
  count: z.number().int(),
  days: z.array(
    AbsenceDay.partial({
      salary_absence_day_id: true,
      notes: true,
      salary_run_employee_id: true,
      carried_to_run_id: true,
      created_at: true,
      updated_at: true,
    }),
  ),
})

/**
 * A person who works weekends is sick on a Saturday too, and the default
 * leaves that day out: the answer says which dates, or a 200 with nothing
 * saved reads as done.
 */
function weekendsSkippedWarning(dates: string[], count: number): ResponseWarning {
  const listed = dates.join(', ')
  return {
    code: 'ABSENCE_WEEKENDS_SKIPPED',
    message_sv:
      count === 0
        ? `Ingen frånvaro registrerades: alla dagar är lördag eller söndag (${listed}), och helger hoppas över.`
        : `Ingen frånvaro registrerades på ${listed}: lördagar och söndagar hoppas över.`,
    message_en:
      count === 0
        ? `No absence was registered: every date is a Saturday or Sunday (${listed}), and weekends are skipped.`
        : `No absence was registered on ${listed}: Saturdays and Sundays are skipped.`,
    remediation: {
      description: 'If the employee would have worked those days, send them again with include_weekends: true.',
      args: { include_weekends: true },
    },
    details: { skipped_dates: dates },
  }
}

registerEndpoint({
  operation: 'employees.absence.upsert',
  method: 'PUT',
  path: '/api/v1/companies/:companyId/employees/:id/absence',
  summary: 'Register absence for an employee over a date range.',
  description:
    'Expands [from, to] (max 92 days) to per-day rows and upserts them on the natural key (employee, date, type). Weekends are skipped unless include_weekends=true. Single day = from == to. Idempotent by construction: replaying the same PUT converges on the same rows.',
  useWhen:
    '"Anna was sick 2-6 March": one call registers the whole event. Also for pre-cutover history backfill when migrating from another payroll system (any past date is legal; imported sick days feed the karensavdrag lookback).',
  doNotUseFor:
    'Asking an employer to approve leave: these rows are registered at once. Vacation from the saved, unpaid or advance pool, or without dates: that is a vacation line on the payslip. Editing hours on one existing day inside a range: PUT the single day (from == to) with the new hours.',
  pitfalls: [
    'Weekends are skipped by default: pass include_weekends=true for someone who works them. The dates left out are named in meta.warnings (ABSENCE_WEEKENDS_SKIPPED, details.skipped_dates), also when that leaves nothing to register: a sick Saturday answers 200 with count 0. With include_weekends=false sent, only that last case is named.',
    'Upsert REPLACES the (date, type) rows in the range: hours/notes are overwritten, not merged.',
    'A day whose combined absence + worked hours exceed 24h returns 409 ABSENCE_HOURS_CONFLICT and the whole range is rejected (atomic).',
    'Days a salary run that is already calculated (review), approved, paid or booked has read are locked: 409 SALARY_REGISTER_DATES_LOCKED_BY_RUN naming the run (details.salary_run_id, details.status, details.locked_dates, details.reason), nothing written, dry runs included. A run is read through its avvikelseperiod (deviation_period_start..deviation_period_end, NULL = the pay month). Draft runs never lock. Run in review or approved, neither paid nor declared: revert it to draft (POST /salary-runs/{id}/revert, after :unapprove for an approved run) and register the days.',
    'A day not registered yet on a date a paid, booked or declared run read is a late day (details.reason late_day_needs_later_run): register it on its real date with carried_to_run_id = the next ordinary run that is neither paid nor declared (details.later_salary_run), a draft with the employee on it, paying the employee the same way (monthly or hourly) as the day\'s own period. That run deducts it, shows the dates on the payslip and reports the frånvarouppgift in its own AGI, the period whose pay the absence reduces (Skatteverket, Teknisk beskrivning 1.1.18.2, 5.6 and 9.3). Do not correct the paid run for it. A correction draft takes late absence only when named, while its period\'s AGI is not at Skatteverket and the paid run carried a deduction typed by hand for the employee, which the days replace. A wrong carried_to_run_id returns 409 SALARY_REGISTER_LATE_DAY_REFUSED with details.reason.',
    'A day already registered that a paid or declared run read (details.reason read_by_settled_run) is part of what was paid and is not rewritten: settle a difference with a payslip line on the next run.',
    'absence_type vacation: the calculation puts the days on the payslip as a vacation line (calculation_source vacation_pay) from this year\'s paid days (unpaid under vacation_rule semesterersattning, whose vacation pay is already in every salary), priced by the employee\'s vacation rule. Weekends and public holidays are no vacation days (Semesterlagen 3 a §), and a whole week off counts as the employee\'s own work week; for staff who work fewer than five days a week, register only days they would have worked. Vacation is whole days: hours_per_day below one scheduled day is 400 ABSENCE_VACATION_WHOLE_DAYS, so omit it. More days than the paid days left are still paid, with a warning on :calculate. Do not also add a vacation line for the same days. On a run with external_pay_lines nothing is derived: send the vacation line.',
    'Registering absence does not recompute a draft salary run: call POST /salary-runs/{id}/calculate afterwards.',
  ],
  example: {
    request: { from: '2026-03-02', to: '2026-03-03', absence_type: 'sick' },
    response: {
      data: {
        count: 2,
        days: [
          { absence_date: '2026-03-02', absence_type: 'sick', hours: 8 },
          { absence_date: '2026-03-03', absence_type: 'sick', hours: 8 },
        ],
      },
      meta: { request_id: 'req_…', api_version: '2026-05-12' },
    },
  },
  scope: 'payroll:write',
  risk: 'low',
  idempotent: true,
  reversible: true,
  dryRunSupported: true,
  request: { body: UpsertRangeBody },
  response: { success: dataEnvelope(UpsertRangeResponse) },
})

export const PUT = withApiV1<{ params: Promise<{ companyId: string; id: string }> }>(
  'employees.absence.upsert',
  async (request, ctx, params) => {
    const { id } = await params.params
    const idParse = z.string().uuid().safeParse(id)
    if (!idParse.success) {
      return v1ErrorResponseFromCode('VALIDATION_ERROR', ctx.log, {
        requestId: ctx.requestId,
        details: { field: 'id', message: 'Employee id must be a UUID.' },
      })
    }

    const rawBodyResult = await readV1JsonBody(request, ctx)
    if (!rawBodyResult.ok) return rawBodyResult.response
    const rawBody = rawBodyResult.body

    const parsed = UpsertRangeBody.safeParse(rawBody)
    if (!parsed.success) return v1ValidationError(ctx, parsed.error)
    const body = parsed.data

    const result = await upsertAbsenceRange(ctx.supabase, {
      companyId: ctx.companyId!,
      employeeId: idParse.data,
      from: body.from,
      to: body.to,
      absenceType: body.absence_type,
      hoursPerDay: body.hours_per_day,
      notes: body.notes ?? null,
      includeWeekends: body.include_weekends,
      carriedToRunId: body.carried_to_run_id ?? null,
      dryRun: ctx.dryRun,
    })

    if (!result.ok) {
      return v1ErrorResponseFromCode(result.code, ctx.log, {
        requestId: ctx.requestId,
        details: result.details,
      })
    }

    const payload = {
      count: result.data.count,
      days: result.data.days.map((d) => {
        const { id: rowId, ...rest } = d as { id?: string } & Record<string, unknown>
        return rowId ? { salary_absence_day_id: rowId, ...rest } : rest
      }),
    }

    // Weekends left out on request are no news, unless nothing is left to register.
    const skipped = result.data.skipped_weekend_dates
    const askedFor = (rawBody as { include_weekends?: unknown }).include_weekends === false && payload.count > 0
    const warnings = skipped.length > 0 && !askedFor ? [weekendsSkippedWarning(skipped, payload.count)] : []

    if (ctx.dryRun) {
      return dryRunPreview(payload, { requestId: ctx.requestId, log: ctx.log, warnings })
    }
    return ok(payload, { requestId: ctx.requestId, warnings })
  },
  { requireIdempotencyKey: false },
)

// ──────────────────────────────────────────────────────────────────
// DELETE: range delete
// ──────────────────────────────────────────────────────────────────

const DeleteRangeResponse = z.object({ deleted_count: z.number().int() })

registerEndpoint({
  operation: 'employees.absence.delete',
  method: 'DELETE',
  path: '/api/v1/companies/:companyId/employees/:id/absence',
  summary: 'Delete absence days for an employee in a date range.',
  description:
    'Deletes per-day absence rows between ?from and ?to (inclusive), optionally filtered by ?type. Returns deleted_count (200, not 204) so callers can verify how many rows went.',
  useWhen:
    'An absence event was registered by mistake or ended early: "Anna came back Thursday, delete Thu-Fri sick days".',
  doNotUseFor:
    'Correcting hours on a day: PUT the day again instead. Rows a calculated, approved, paid or booked run has already read: the delete is refused (409 SALARY_REGISTER_DATES_LOCKED_BY_RUN).',
  pitfalls: [
    'Without ?type, ALL absence types in the range are deleted.',
    'deleted_count: 0 with a 200 means nothing matched: not an error.',
    'A row a salary run that is already calculated (review), approved, paid or booked reads is not deleted: 409 SALARY_REGISTER_DATES_LOCKED_BY_RUN naming the run (details.salary_run_id, details.status, details.locked_dates), nothing deleted, dry runs included. The run reads a row through its avvikelseperiod, or, for a late day, because the row is carried to it (carried_to_run_id). Judged by the rows: a range with nothing registered on a locked date is not refused. Draft runs never lock: a late day carried to a draft run can be deleted.',
  ],
  example: {
    response: {
      data: { deleted_count: 2 },
      meta: { request_id: 'req_…', api_version: '2026-05-12' },
    },
  },
  scope: 'payroll:write',
  risk: 'low',
  idempotent: true,
  reversible: false,
  dryRunSupported: true,
  request: { query: RangeQuery },
  response: { success: dataEnvelope(DeleteRangeResponse) },
})

export const DELETE = withApiV1<{ params: Promise<{ companyId: string; id: string }> }>(
  'employees.absence.delete',
  async (request, ctx, params) => {
    const { id } = await params.params
    const idParse = z.string().uuid().safeParse(id)
    if (!idParse.success) {
      return v1ErrorResponseFromCode('VALIDATION_ERROR', ctx.log, {
        requestId: ctx.requestId,
        details: { field: 'id', message: 'Employee id must be a UUID.' },
      })
    }

    const url = new URL(request.url)
    const parsed = RangeQuery.safeParse({
      from: url.searchParams.get('from') ?? undefined,
      to: url.searchParams.get('to') ?? undefined,
      type: url.searchParams.get('type') ?? undefined,
    })
    if (!parsed.success) return v1ValidationError(ctx, parsed.error)
    const { from, to, type } = parsed.data

    const result = await deleteAbsenceRange(ctx.supabase, {
      companyId: ctx.companyId!,
      employeeId: idParse.data,
      from,
      to,
      absenceType: type,
      dryRun: ctx.dryRun,
    })

    if (!result.ok) {
      return v1ErrorResponseFromCode(result.code, ctx.log, {
        requestId: ctx.requestId,
        details: result.details,
      })
    }

    if (ctx.dryRun) {
      return dryRunPreview(result.data, { requestId: ctx.requestId, log: ctx.log })
    }
    return ok(result.data, { requestId: ctx.requestId })
  },
)
