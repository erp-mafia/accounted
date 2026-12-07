import { NextResponse } from 'next/server'
import { requireAuth } from '@/lib/auth/require-auth'
import { createServiceClient } from '@/lib/supabase/server'
import { createLogger } from '@/lib/logger'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { PRIVATE_NO_STORE_HEADERS } from '@/lib/api/private-no-store'
import { resolveEmploymentForUser } from '@/lib/salary/employee-logins'
import { withdrawAbsenceRequest } from '@/lib/salary/absence-requests'

const log = createLogger('api/account/employments/absence-requests/withdraw')

type Params = { params: Promise<{ id: string; requestId: string }> }

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * DELETE /api/account/employments/[id]/absence-requests/[requestId]:
 * withdraw an absence report while it waits. The row stays, marked
 * withdrawn. Only the person who reported it, through their own live link,
 * reaches it; anything else is a 404.
 */
export async function DELETE(_request: Request, { params }: Params) {
  const auth = await requireAuth()
  if (auth.error) return auth.error
  const { id, requestId } = await params
  if (!UUID_RE.test(id)) return errorResponseFromCode('EMPLOYMENT_NOT_FOUND', log)
  if (!UUID_RE.test(requestId)) return errorResponseFromCode('EMPLOYEE_ABSENCE_REQUEST_NOT_FOUND', log)

  const service = createServiceClient()
  const employment = await resolveEmploymentForUser(service, auth.user.id, id)
  if (!employment.ok) return errorResponseFromCode(employment.code, log)
  if (!employment.data) return errorResponseFromCode('EMPLOYMENT_NOT_FOUND', log)

  const result = await withdrawAbsenceRequest(service, employment.data, auth.user.id, requestId)
  if (!result.ok) return errorResponseFromCode(result.code, log)
  return NextResponse.json({ data: { id: result.data.id, status: 'withdrawn' } }, { headers: PRIVATE_NO_STORE_HEADERS })
}
