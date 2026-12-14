import { NextResponse } from 'next/server'
import { createLogger } from '@/lib/logger'
import { validateBody } from '@/lib/api/validate'
import { CreateEmployeePayInputReportSchema } from '@/lib/api/schemas'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { PRIVATE_NO_STORE_HEADERS } from '@/lib/api/private-no-store'
import { employmentOfSignedInUser } from '@/lib/salary/employment-route'
import { createPayInputReport, listOwnPayInputReports } from '@/lib/salary/pay-input-reports'

const log = createLogger('api/account/employments/pay-input-reports')

type Params = { params: Promise<{ id: string }> }

/**
 * The signed-in person's reported tillägg to one employer: a quantity of a
 * pay type the employer opened to employees, on one date.
 *
 * GET: what they reported, with the employer's decision, and the pay types
 * they may report now. POST: report one; it waits for the employer's
 * approval in the payroll calendar and reaches no salary run before that.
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

  const result = await listOwnPayInputReports(service, employment, userId)
  if (!result.ok) return errorResponseFromCode(result.code, log)
  return NextResponse.json(
    { data: result.data.reports, pay_types: result.data.pay_types },
    { headers: PRIVATE_NO_STORE_HEADERS },
  )
}

export async function POST(request: Request, { params }: Params) {
  const { id } = await params
  const resolved = await employmentOfSignedInUser(id, log)
  if (resolved.response) return resolved.response
  const { service, employment, userId } = resolved.context

  const validation = await validateBody(request, CreateEmployeePayInputReportSchema, {
    log,
    operation: 'account.employments.pay_input_reports.create',
  })
  if (!validation.success) return validation.response

  const result = await createPayInputReport(service, employment, userId, validation.data)
  if (!result.ok) return errorResponseFromCode(result.code, log)
  return NextResponse.json({ data: result.data }, { status: 201, headers: PRIVATE_NO_STORE_HEADERS })
}
