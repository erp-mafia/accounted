import { NextResponse } from 'next/server'
import { requireAuth } from '@/lib/auth/require-auth'
import { createServiceClient } from '@/lib/supabase/server'
import { createLogger } from '@/lib/logger'
import { validateBody } from '@/lib/api/validate'
import { CreateEmployeeAbsenceRequestSchema } from '@/lib/api/schemas'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { PRIVATE_NO_STORE_HEADERS } from '@/lib/api/private-no-store'
import { resolveEmploymentForUser } from '@/lib/salary/employee-logins'
import { createAbsenceRequest, listOwnAbsenceRequests } from '@/lib/salary/absence-requests'

const log = createLogger('api/account/employments/absence-requests')

type Params = { params: Promise<{ id: string }> }

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * The signed-in person's absence reports to one employer.
 *
 * GET: what they reported, with the employer's decision. POST: report
 * absence; it waits for the employer's approval in the payroll calendar and
 * reaches no salary run before that.
 *
 * The employment id in the path is checked against the signed-in user id
 * (resolveEmploymentForUser) before anything else: another person's id, a
 * revoked login or an archived company is a 404. Everything after runs on
 * the service client pinned to that link.
 */
export async function GET(_request: Request, { params }: Params) {
  const auth = await requireAuth()
  if (auth.error) return auth.error
  const { id } = await params
  if (!UUID_RE.test(id)) return errorResponseFromCode('EMPLOYMENT_NOT_FOUND', log)

  const service = createServiceClient()
  const employment = await resolveEmploymentForUser(service, auth.user.id, id)
  if (!employment.ok) return errorResponseFromCode(employment.code, log)
  if (!employment.data) return errorResponseFromCode('EMPLOYMENT_NOT_FOUND', log)

  const result = await listOwnAbsenceRequests(service, employment.data, auth.user.id)
  if (!result.ok) return errorResponseFromCode(result.code, log)
  return NextResponse.json({ data: result.data }, { headers: PRIVATE_NO_STORE_HEADERS })
}

export async function POST(request: Request, { params }: Params) {
  const auth = await requireAuth()
  if (auth.error) return auth.error
  const { id } = await params
  if (!UUID_RE.test(id)) return errorResponseFromCode('EMPLOYMENT_NOT_FOUND', log)

  const validation = await validateBody(request, CreateEmployeeAbsenceRequestSchema, {
    log,
    operation: 'account.employments.absence_requests.create',
  })
  if (!validation.success) return validation.response

  const service = createServiceClient()
  const employment = await resolveEmploymentForUser(service, auth.user.id, id)
  if (!employment.ok) return errorResponseFromCode(employment.code, log)
  if (!employment.data) return errorResponseFromCode('EMPLOYMENT_NOT_FOUND', log)

  const result = await createAbsenceRequest(service, employment.data, auth.user.id, validation.data)
  if (!result.ok) return errorResponseFromCode(result.code, log)
  return NextResponse.json({ data: result.data }, { status: 201, headers: PRIVATE_NO_STORE_HEADERS })
}
