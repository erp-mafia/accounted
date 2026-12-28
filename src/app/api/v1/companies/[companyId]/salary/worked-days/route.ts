/**
 * GET /api/v1/companies/{companyId}/salary/worked-days
 *
 * Every employee's worked days (tidrapport), one row per day, cursor-paginated:
 * the company-wide twin of /employees/{id}/worked-days, which a connected
 * system reads to stay in sync with what the office registers. ?updated_since
 * answers only what was added or changed; a period read (?from, ?to) answers
 * the whole register of those days, which is how a removed day is found.
 */

import { z } from 'zod'
import { paginated } from '@/lib/api/v1/response'
import {
  PaginationQueryShape,
  parsePaginationParams,
  parseUpdatedSince,
  takeListPage,
  UpdatedSinceQueryShape,
} from '@/lib/api/v1/pagination'
import { registerEndpoint, listEnvelope } from '@/lib/api/v1/registry'
import { withApiV1 } from '@/lib/api/v1/with-api-v1'
import { v1ErrorResponse, v1ValidationError } from '@/lib/api/v1/errors'
import { saneIsoDateSchema } from '@/lib/invariants/zod'
import { WorkedDayResourceSchema } from '@/lib/salary/register-day-resources'
import { listCompanyWorkedDays, toWorkedDayResource } from '@/lib/salary/worked-days'

const CompanyWorkedDay = WorkedDayResourceSchema.extend({ employee_id: z.string().uuid() })

const ListFilters = z.object({
  employee_id: z.string().uuid().optional().describe("Only this employee's days. Default: every employee's."),
  from: saneIsoDateSchema.optional().describe('YYYY-MM-DD. Only days on or after this date.'),
  to: saneIsoDateSchema.optional().describe('YYYY-MM-DD. Only days on or before this date.'),
})

const ListQuery = ListFilters.extend({
  ...PaginationQueryShape,
  // The shared description says to match a returned row by its id; a worked day keeps its date, not its id.
  updated_since: UpdatedSinceQueryShape.updated_since.describe(
    'ISO 8601 timestamp. Return only days added or changed at or after it, ordered by updated_at then id (oldest change first) instead of the default order. Store the updated_at of the last row you received and pass it back minus a safety margin of a few minutes, and replace the copy you hold of each returned day by its employee_id and work_date.',
  ),
})

/** What a request must satisfy: the documented filters, and a period that is not backwards. */
const ListRequest = ListFilters.refine((v) => !v.from || !v.to || v.from <= v.to, {
  message: 'from must be <= to',
  path: ['from'],
})

registerEndpoint({
  operation: 'salary.worked-days.list',
  method: 'GET',
  path: '/api/v1/companies/:companyId/salary/worked-days',
  summary: "List every employee's worked days.",
  description:
    'Returns the per-day worked-hours rows (tidrapport) for all employees, each with its employee_id: hours, the shifts worked when the times are known, and notes, in created-first order, cursor-paginated. Narrow with ?employee_id, ?from and ?to. With ?updated_since it returns only the days added or changed at or after the timestamp, oldest change first.',
  useWhen:
    'A connected system (booking, scheduling, time reporting) must follow the hours the office registers in Accounted: one call for the whole company instead of one per employee.',
  doNotUseFor:
    'Registering or deleting hours: PUT and DELETE /employees/{id}/worked-days. Absence: GET /salary/absence-days. The derived pay (hourly gross, OB lines): that lives on the run after POST /salary-runs/{id}/calculate.',
  pitfalls: [
    'A removed day does not appear in ?updated_since: its row is gone. Read a period (?from and ?to, without updated_since) to the last page now and then, and drop every day you hold in it that was not returned.',
    'A day is identified by employee_id and work_date (one row per employee and date), not by salary_worked_day_id: editing a day in the app can store it under a new id.',
    'Days of inactive employees are included.',
  ],
  example: {
    response: {
      data: [
        {
          salary_worked_day_id: 'wd_91d2…',
          employee_id: 'a8f1…',
          work_date: '2026-03-02',
          hours: 8,
          start_time: '22:00:00',
          end_time: '06:00:00',
          shifts: [{ start_time: '22:00:00', end_time: '06:00:00' }],
          notes: null,
          carried_to_run_id: null,
          created_at: '2026-03-02T07:12:00Z',
          updated_at: '2026-03-02T07:12:00Z',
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
  response: { success: listEnvelope(CompanyWorkedDay) },
})

export const GET = withApiV1<{ params: Promise<{ companyId: string }> }>(
  'salary.worked-days.list',
  async (request, ctx) => {
    const url = new URL(request.url)
    const { limit, cursor } = parsePaginationParams(url)
    const since = parseUpdatedSince(url)
    if (!since.ok) return v1ValidationError(ctx, since.error)

    const parsed = ListRequest.safeParse({
      employee_id: url.searchParams.get('employee_id') ?? undefined,
      from: url.searchParams.get('from') ?? undefined,
      to: url.searchParams.get('to') ?? undefined,
    })
    if (!parsed.success) return v1ValidationError(ctx, parsed.error)
    const filters = parsed.data

    const result = await listCompanyWorkedDays(ctx.supabase, {
      companyId: ctx.companyId!,
      employeeId: filters.employee_id,
      from: filters.from,
      to: filters.to,
      page: { limit, cursor, updatedSince: since.value },
    })
    if (!result.ok) return v1ErrorResponse(result.cause, ctx.log, { requestId: ctx.requestId })

    const { page, nextCursor } = takeListPage(result.data, limit, since.value)
    return paginated(
      page.map((row) => ({ ...toWorkedDayResource(row), employee_id: row.employee_id })),
      { requestId: ctx.requestId, nextCursor },
    )
  },
)
