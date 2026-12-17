import { NextResponse } from 'next/server'
import { requireAuth } from '@/lib/auth/require-auth'
import { createServiceClient } from '@/lib/supabase/server'
import { createLogger } from '@/lib/logger'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { PRIVATE_NO_STORE_HEADERS } from '@/lib/api/private-no-store'
import { listEmploymentsForUser } from '@/lib/salary/employee-logins'
import { employeeExpensesOffered } from '@/lib/expenses/employee-expense-reports'

const log = createLogger('api/account/employments')

/**
 * GET /api/account/employments: the companies the signed-in person reports
 * to through their own login (lib/salary/employee-logins.ts): as an employee,
 * or (`kind` member) as someone who is not employed there and only reports
 * expenses.
 *
 * Person-scoped, not company-scoped: an employee is never a company member,
 * so there is no company context (the middleware lets /api/account/ through
 * without one). requireAuth() still steps up a session whose user has a
 * verified factor. The service client reads only the links whose user_id is
 * the signed-in user.
 *
 * Each employment says whether the page offers expenses (utlägg) for it
 * (`expenses`): the employer takes them, or the person has sent some in
 * there already. Composed here, since the links know nothing of packages.
 */
export async function GET() {
  const auth = await requireAuth()
  if (auth.error) return auth.error

  const service = createServiceClient()
  const result = await listEmploymentsForUser(service, auth.user.id)
  if (!result.ok) return errorResponseFromCode(result.code, log)
  const employments = await Promise.all(
    result.data.map(async (employment) => ({
      ...employment,
      expenses: await employeeExpensesOffered(
        service,
        {
          companyId: employment.company_id,
          ...(employment.kind === 'member' ? { submitterId: employment.person_id } : { employeeId: employment.person_id }),
        },
        auth.user.id,
      ),
    })),
  )
  return NextResponse.json({ data: employments }, { headers: PRIVATE_NO_STORE_HEADERS })
}
