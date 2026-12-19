import { NextResponse } from 'next/server'
import { createLogger } from '@/lib/logger'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { PRIVATE_NO_STORE_HEADERS } from '@/lib/api/private-no-store'
import { employmentOfSignedInUser } from '@/lib/salary/employment-route'
import { listOwnPayslips } from '@/lib/salary/payslips/own-payslips'

const log = createLogger('api/account/employments/payslips')

/**
 * The signed-in person's payslips from one employer: those the employer has
 * sent them (listOwnPayslips). Read only. The employment id in the path is
 * checked against the signed-in user id first, as on every employee door.
 */
export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  const resolved = await employmentOfSignedInUser(id, log)
  if (resolved.response) return resolved.response
  const { service, employment } = resolved.context

  const result = await listOwnPayslips(service, employment)
  if (!result.ok) return errorResponseFromCode(result.code, log)
  return NextResponse.json({ data: result.data }, { headers: PRIVATE_NO_STORE_HEADERS })
}
