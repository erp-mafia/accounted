import { NextResponse } from 'next/server'
import { z } from 'zod'
import { withRouteContext } from '@/lib/api/with-route-context'
import { validateQuery } from '@/lib/api/validate'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { saneIsoDateSchema } from '@/lib/invariants/zod'
import {
  deletePayInputs,
  listCompanyPayInputs,
  PayInputSourceSchema,
  toPayInputResource,
} from '@/lib/salary/pay-inputs'
import { registerRefusalMessageSv } from '@/lib/salary/register-locks'

/**
 * The pay-input register for the dashboard (lib/salary/pay-inputs.ts): the
 * salary run's Löneunderlag fold and the Löneunderlag page.
 *
 * GET    ?from&to (YYYY-MM-DD, at most 92 days) and optional ?source and
 *        ?employee_id: the rows dated in the window, oldest first, with their
 *        pay type code. A window is a month or a run's avvikelseperiod, so it
 *        is the page.
 * DELETE ?source&from&to and optional ?employee_id: one sender's rows in the
 *        window, refused when a run past draft reads any of them. The v1
 *        DELETE and gnubok_delete_pay_inputs run the same service.
 */
const MAX_WINDOW_DAYS = 92
// PostgREST answers at most 1000 rows: one past the page tells a cut list.
const MAX_ROWS = 999

const windowFields = {
  from: saneIsoDateSchema,
  to: saneIsoDateSchema,
  employee_id: z.string().uuid().optional(),
}
const inWindow = (v: { from: string; to: string }) =>
  v.from <= v.to && (Date.parse(v.to) - Date.parse(v.from)) / 86_400_000 < MAX_WINDOW_DAYS

const ListQuery = z
  .object({ ...windowFields, source: PayInputSourceSchema.optional() })
  .refine(inWindow, { message: `from must be <= to, at most ${MAX_WINDOW_DAYS} days`, path: ['from'] })
const DeleteQuery = z
  .object({ ...windowFields, source: PayInputSourceSchema })
  .refine(inWindow, { message: `from must be <= to, at most ${MAX_WINDOW_DAYS} days`, path: ['from'] })

export const GET = withRouteContext(
  'salary.pay-inputs.list',
  async (request, { supabase, companyId, log, requestId }) => {
    const query = validateQuery(request, ListQuery)
    if (!query.success) return query.response
    const { from, to, source, employee_id } = query.data
    const result = await listCompanyPayInputs(supabase, {
      companyId,
      from,
      to,
      source,
      employeeId: employee_id,
      page: { limit: MAX_ROWS, cursor: null, updatedSince: null },
    })
    if (!result.ok) return errorResponseFromCode('INTERNAL_ERROR', log, { requestId })
    const rows = result.data.slice(0, MAX_ROWS)
    return NextResponse.json({
      data: rows.map((row) => toPayInputResource(row, result.payTypeCodes)),
      truncated: result.data.length > MAX_ROWS,
    })
  },
)

export const DELETE = withRouteContext(
  'salary.pay-inputs.delete',
  async (request, { supabase, companyId, log, requestId }) => {
    const query = validateQuery(request, DeleteQuery)
    if (!query.success) return query.response
    const { from, to, source, employee_id } = query.data
    const result = await deletePayInputs(supabase, { companyId, source, from, to, employeeId: employee_id })
    if (!result.ok) {
      const details = result.code === 'INTERNAL_ERROR' ? undefined : result.details
      const messageSv = registerRefusalMessageSv(result.code, result.details, 'dashboard') ?? undefined
      return errorResponseFromCode(result.code, log, { requestId, details, messageSv })
    }
    return NextResponse.json({ data: result.data })
  },
  { requireWrite: true },
)
