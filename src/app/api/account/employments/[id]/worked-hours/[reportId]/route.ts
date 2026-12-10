import { NextResponse } from 'next/server'
import { createLogger } from '@/lib/logger'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { PRIVATE_NO_STORE_HEADERS } from '@/lib/api/private-no-store'
import { employmentOfSignedInUser, isUuid } from '@/lib/salary/employment-route'
import { withdrawWorkedHoursReport } from '@/lib/salary/worked-hours-reports'

const log = createLogger('api/account/employments/worked-hours/withdraw')

type Params = { params: Promise<{ id: string; reportId: string }> }

/**
 * DELETE /api/account/employments/[id]/worked-hours/[reportId]: withdraw a
 * worked-hours report while it waits. The row stays, marked withdrawn. Only
 * the person who reported it, through their own live link, reaches it;
 * anything else is a 404.
 */
export async function DELETE(_request: Request, { params }: Params) {
  const { id, reportId } = await params
  const resolved = await employmentOfSignedInUser(id, log)
  if (resolved.response) return resolved.response
  const { service, employment, userId } = resolved.context
  if (!isUuid(reportId)) return errorResponseFromCode('EMPLOYEE_WORKED_HOURS_REPORT_NOT_FOUND', log)

  const result = await withdrawWorkedHoursReport(service, employment, userId, reportId)
  if (!result.ok) return errorResponseFromCode(result.code, log)
  return NextResponse.json({ data: { id: result.data.id, status: 'withdrawn' } }, { headers: PRIVATE_NO_STORE_HEADERS })
}
