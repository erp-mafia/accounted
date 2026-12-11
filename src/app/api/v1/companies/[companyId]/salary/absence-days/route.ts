/**
 * GET /api/v1/companies/{companyId}/salary/absence-days
 *
 * Every employee's absence days, one row per day, cursor-paginated: the
 * company-wide twin of /employees/{id}/absence, which a connected system reads
 * to stay in sync with what the office registers. ?updated_since answers only
 * what was added or changed; a period read (?from, ?to) answers the whole
 * register of those days, which is how a removed day is found.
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
import { v1ErrorResponseFromCode, v1ValidationError } from '@/lib/api/v1/errors'
import { AbsenceTypeSchema } from '@/lib/api/schemas'
import { saneIsoDateSchema } from '@/lib/invariants/zod'
import { listCompanyAbsenceDays } from '@/lib/salary/absence'
import { AbsenceDayResourceSchema, toAbsenceDayResource } from '@/lib/salary/register-day-resources'

const CompanyAbsenceDay = AbsenceDayResourceSchema.extend({ employee_id: z.string().uuid() })

const ListFilters = z.object({
  employee_id: z.string().uuid().optional().describe("Only this employee's days. Default: every employee's."),
  type: AbsenceTypeSchema.optional().describe('Only days of this absence type. Default: every type.'),
  from: saneIsoDateSchema.optional().describe('YYYY-MM-DD. Only days on or after this date.'),
  to: saneIsoDateSchema.optional().describe('YYYY-MM-DD. Only days on or before this date.'),
})

const ListQuery = ListFilters.extend({
  ...PaginationQueryShape,
  // The shared description says to match a returned row by its id; a day removed and registered again has a new one.
  updated_since: UpdatedSinceQueryShape.updated_since.describe(
    'ISO 8601 timestamp. Return only days added or changed at or after it, ordered by updated_at then id (oldest change first) instead of the default order. Store the updated_at of the last row you received and pass it back minus a safety margin of a few minutes, and replace the copy you hold of each returned day by its employee_id, absence_date and absence_type.',
  ),
})

/** What a request must satisfy: the documented filters, and a period that is not backwards. */
const ListRequest = ListFilters.refine((v) => !v.from || !v.to || v.from <= v.to, {
  message: 'from must be <= to',
  path: ['from'],
})

registerEndpoint({
  operation: 'salary.absence-days.list',
  method: 'GET',
  path: '/api/v1/companies/:companyId/salary/absence-days',
  summary: "List every employee's absence days.",
  description:
    'Returns per-day absence rows (sick, vab, parental, ...) for all employees, each with its employee_id, in created-first order, cursor-paginated. Narrow with ?employee_id, ?type, ?from and ?to. With ?updated_since it returns only the days added or changed at or after the timestamp, oldest change first.',
  useWhen:
    'A connected system (booking, scheduling, time reporting) must follow the absence the office registers in Accounted: one call for the whole company instead of one per employee.',
  doNotUseFor:
    'Registering or deleting absence: PUT and DELETE /employees/{id}/absence. The derived pay impact (karensavdrag, sjuklön lines): that lives on the payslip detail after :calculate.',
  pitfalls: [
    'A removed day does not appear in ?updated_since: its row is gone. Read a period (?from and ?to, without updated_since) to the last page now and then, and drop every day you hold in it that was not returned. A day whose absence type was changed is one day removed and one added.',
    'A day is identified by employee_id, absence_date and absence_type: one date can carry several rows with different types (e.g. half-day sick + half-day vab).',
    'Vacation is not an absence type: vacation days are lines on the payslip and never appear here, so a day that is not in the list does not mean the employee works.',
    'Days of inactive employees are included.',
  ],
  example: {
    response: {
      data: [
        {
          salary_absence_day_id: 'abs_91d2…',
          employee_id: 'a8f1…',
          absence_date: '2026-03-03',
          absence_type: 'sick',
          hours: 8,
          notes: null,
          salary_run_employee_id: null,
          carried_to_run_id: null,
          created_at: '2026-03-03T07:12:00Z',
          updated_at: '2026-03-03T07:12:00Z',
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
  response: { success: listEnvelope(CompanyAbsenceDay) },
})

export const GET = withApiV1<{ params: Promise<{ companyId: string }> }>(
  'salary.absence-days.list',
  async (request, ctx) => {
    const url = new URL(request.url)
    const { limit, cursor } = parsePaginationParams(url)
    const since = parseUpdatedSince(url)
    if (!since.ok) return v1ValidationError(ctx, since.error)

    const parsed = ListRequest.safeParse({
      employee_id: url.searchParams.get('employee_id') ?? undefined,
      type: url.searchParams.get('type') ?? undefined,
      from: url.searchParams.get('from') ?? undefined,
      to: url.searchParams.get('to') ?? undefined,
    })
    if (!parsed.success) return v1ValidationError(ctx, parsed.error)
    const filters = parsed.data

    const result = await listCompanyAbsenceDays(ctx.supabase, {
      companyId: ctx.companyId!,
      employeeId: filters.employee_id,
      absenceType: filters.type,
      from: filters.from,
      to: filters.to,
      page: { limit, cursor, updatedSince: since.value },
    })
    if (!result.ok) return v1ErrorResponseFromCode(result.code, ctx.log, { requestId: ctx.requestId, details: result.details })

    const { page, nextCursor } = takeListPage(result.data, limit, since.value)
    return paginated(
      page.map((row) => ({ ...toAbsenceDayResource(row), employee_id: row.employee_id })),
      { requestId: ctx.requestId, nextCursor },
    )
  },
)
