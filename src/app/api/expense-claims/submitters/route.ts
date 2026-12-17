import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { createServiceClient } from '@/lib/supabase/server'
import { validateBody } from '@/lib/api/validate'
import { AddExpenseSubmitterSchema } from '@/lib/api/schemas'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { addExpenseSubmitter, listExpenseSubmitters } from '@/lib/expenses/expense-submitters'
import { answerWithInviteMail } from '@/lib/expenses/expense-submitter-invite'

/**
 * The people who may report expenses without being employed: an
 * association's members (lib/expenses/expense-submitters.ts).
 *
 * GET: who is on the list and where each one's login stands, on the member's
 * session (RLS). POST { name, email }: put a person on it and mail them an
 * invite. The link is also returned, so it can be shared when no mail goes
 * out.
 *
 * The write runs on the service client (nobody's session writes the table)
 * after withRouteContext's write gate: owner, admin or member of the active
 * company.
 */
export const GET = withRouteContext(
  'expense_claims.submitters.list',
  async (_request, { supabase, companyId, log, requestId }) => {
    const result = await listExpenseSubmitters(supabase, companyId)
    if (!result.ok) return errorResponseFromCode(result.code, log, { requestId })
    return NextResponse.json({ data: result.data })
  },
)

export const POST = withRouteContext(
  'expense_claims.submitters.add',
  async (request, { companyId, user, log, requestId }) => {
    const validation = await validateBody(request, AddExpenseSubmitterSchema, {
      log,
      operation: 'expense_claims.submitters.add',
    })
    if (!validation.success) return validation.response

    const service = createServiceClient()
    const added = await addExpenseSubmitter(service, { companyId, ...validation.data, invitedBy: user.id })
    if (!added.ok) return errorResponseFromCode(added.code, log, { requestId })
    return answerWithInviteMail(service, companyId, added.data, log)
  },
  { requireWrite: true },
)
