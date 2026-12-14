import { NextResponse } from 'next/server'
import { requireAuth } from '@/lib/auth/require-auth'
import { createServiceClient } from '@/lib/supabase/server'
import { createLogger } from '@/lib/logger'
import { validateBody } from '@/lib/api/validate'
import { AcceptEmployeeLoginSchema } from '@/lib/api/schemas'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { PRIVATE_NO_STORE_HEADERS } from '@/lib/api/private-no-store'
import { acceptEmployeeLogin } from '@/lib/salary/employee-logins'

const log = createLogger('api/account/employments/accept')

/**
 * POST /api/account/employments/accept { token }: accept the employer's
 * invite to report absence, as the signed-in account. The account must be
 * the invited employee's, by the invited email or by a BankID identity with
 * the employee's personnummer; the token is used once (acceptEmployeeLogin).
 * Accepting makes no company membership: it links the account to one
 * employees row and nothing else. Each link given is logged with its id and
 * the proof it was given on (email or bankid), and nothing of the person.
 */
export async function POST(request: Request) {
  const auth = await requireAuth()
  if (auth.error) return auth.error

  const validation = await validateBody(request, AcceptEmployeeLoginSchema, {
    log,
    operation: 'account.employments.accept',
  })
  if (!validation.success) return validation.response

  const result = await acceptEmployeeLogin(createServiceClient(), {
    token: validation.data.token,
    userId: auth.user.id,
    userEmail: auth.user.email,
  })
  if (!result.ok) return errorResponseFromCode(result.code, log)
  log.info('employee login accepted', { loginId: result.data.loginId, proof: result.data.proof })
  return NextResponse.json({ data: { id: result.data.loginId } }, { headers: PRIVATE_NO_STORE_HEADERS })
}
