import { NextResponse } from 'next/server'
import { requireAuth } from '@/lib/auth/require-auth'
import { createServiceClient } from '@/lib/supabase/server'
import { createLogger } from '@/lib/logger'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { PRIVATE_NO_STORE_HEADERS } from '@/lib/api/private-no-store'
import { listEmploymentsForUser } from '@/lib/salary/employee-logins'

const log = createLogger('api/account/employments')

/**
 * GET /api/account/employments: the employers the signed-in person reports
 * absence to through their own login (lib/salary/employee-logins.ts).
 *
 * Person-scoped, not company-scoped: an employee is never a company member,
 * so there is no company context (the middleware lets /api/account/ through
 * without one). requireAuth() still steps up a session whose user has a
 * verified factor. The service client reads only the links whose user_id is
 * the signed-in user.
 */
export async function GET() {
  const auth = await requireAuth()
  if (auth.error) return auth.error

  const result = await listEmploymentsForUser(createServiceClient(), auth.user.id)
  if (!result.ok) return errorResponseFromCode(result.code, log)
  return NextResponse.json({ data: result.data }, { headers: PRIVATE_NO_STORE_HEADERS })
}
