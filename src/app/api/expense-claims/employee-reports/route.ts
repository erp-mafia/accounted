import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { listPendingEmployeeExpenseReports } from '@/lib/expenses/employee-expense-reports'

/**
 * GET /api/expense-claims/employee-reports: the expenses employees reported
 * through their own login that wait for the employer's decision, oldest
 * expense first, each with its receipt's document id and marked own when the
 * reader made it (they do not decide those). Read on the member's session
 * (RLS: members of the company); the receipt opens through
 * GET /api/documents/[id]/inline like any document of the company.
 */
export const GET = withRouteContext(
  'expense_claims.employee_reports.list',
  async (_request, { supabase, companyId, user, log, requestId }) => {
    const result = await listPendingEmployeeExpenseReports(supabase, { companyId, userId: user.id })
    if (!result.ok) return errorResponseFromCode(result.code, log, { requestId })
    return NextResponse.json({ data: result.data })
  },
)
