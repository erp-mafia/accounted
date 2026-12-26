import { NextResponse } from 'next/server'
import { createLogger } from '@/lib/logger'
import { validateBody } from '@/lib/api/validate'
import { CreateEmployeeWorkedHoursReportSchema } from '@/lib/api/schemas'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { PRIVATE_NO_STORE_HEADERS } from '@/lib/api/private-no-store'
import { employmentOfSignedInUser } from '@/lib/salary/employment-route'
import { createWorkedHoursReport, listOwnWorkedHoursReports, ownPremiumRules } from '@/lib/salary/worked-hours-reports'

const log = createLogger('api/account/employments/worked-hours')

type Params = { params: Promise<{ id: string }> }

/**
 * The signed-in person's worked-hours reports to one employer, one day each.
 *
 * GET: what they reported, with the employer's decision, and premium_rules:
 * the OB and overtime rules that pay them, which say on what days the page
 * asks when a break was. POST: report the hours of one day; they wait for the
 * employer's approval in the payroll calendar and reach no salary run before
 * that.
 *
 * The employment id in the path is checked against the signed-in user id
 * before anything else (employmentOfSignedInUser): another person's id, a
 * revoked login or an archived company is a 404. Everything after runs on
 * the service client pinned to that link.
 */
export async function GET(_request: Request, { params }: Params) {
  const { id } = await params
  const resolved = await employmentOfSignedInUser(id, log)
  if (resolved.response) return resolved.response
  const { service, employment, userId } = resolved.context

  const [result, premiumRules] = await Promise.all([
    listOwnWorkedHoursReports(service, employment, userId),
    ownPremiumRules(service, employment),
  ])
  if (!result.ok) return errorResponseFromCode(result.code, log)
  return NextResponse.json({ data: result.data, premium_rules: premiumRules }, { headers: PRIVATE_NO_STORE_HEADERS })
}

export async function POST(request: Request, { params }: Params) {
  const { id } = await params
  const resolved = await employmentOfSignedInUser(id, log)
  if (resolved.response) return resolved.response
  const { service, employment, userId } = resolved.context

  const validation = await validateBody(request, CreateEmployeeWorkedHoursReportSchema, {
    log,
    operation: 'account.employments.worked_hours.create',
  })
  if (!validation.success) return validation.response

  const result = await createWorkedHoursReport(service, employment, userId, validation.data)
  if (!result.ok) return errorResponseFromCode(result.code, log)
  return NextResponse.json({ data: result.data }, { status: 201, headers: PRIVATE_NO_STORE_HEADERS })
}
