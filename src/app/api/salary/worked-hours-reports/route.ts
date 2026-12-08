import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { validateQuery } from '@/lib/api/validate'
import { EmployeeWorkedHoursReportsQuerySchema } from '@/lib/api/schemas'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { listPendingWorkedHoursReports } from '@/lib/salary/worked-hours-reports'

/**
 * GET /api/salary/worked-hours-reports[?employee_id=]: the hours employees
 * reported through their own login that wait for the employer's decision,
 * oldest day first. Read on the member's session (RLS: members of the company).
 */
export const GET = withRouteContext(
  'salary.worked_hours_reports.list',
  async (request, { supabase, companyId, log, requestId }) => {
    const query = validateQuery(request, EmployeeWorkedHoursReportsQuerySchema)
    if (!query.success) return query.response

    const result = await listPendingWorkedHoursReports(supabase, {
      companyId,
      employeeId: query.data.employee_id,
    })
    if (!result.ok) return errorResponseFromCode(result.code, log, { requestId })
    return NextResponse.json({ data: result.data })
  },
)
