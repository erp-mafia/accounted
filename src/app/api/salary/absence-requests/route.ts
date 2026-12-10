import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { validateQuery } from '@/lib/api/validate'
import { EmployeeAbsenceRequestsQuerySchema } from '@/lib/api/schemas'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { listPendingAbsenceRequests } from '@/lib/salary/absence-requests'

/**
 * GET /api/salary/absence-requests[?employee_id=]: the absence employees
 * reported through their own login that waits for the employer's decision,
 * oldest first, each marked own when the reader made it (they do not decide
 * those). Read on the member's session (RLS: members of the company).
 */
export const GET = withRouteContext(
  'salary.absence_requests.list',
  async (request, { supabase, companyId, user, log, requestId }) => {
    const query = validateQuery(request, EmployeeAbsenceRequestsQuerySchema)
    if (!query.success) return query.response

    const result = await listPendingAbsenceRequests(supabase, {
      companyId,
      employeeId: query.data.employee_id,
      userId: user.id,
    })
    if (!result.ok) return errorResponseFromCode(result.code, log, { requestId })
    return NextResponse.json({ data: result.data })
  },
)
