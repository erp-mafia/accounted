import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { createServiceClient } from '@/lib/supabase/server'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { inviteExpenseSubmitter, removeExpenseSubmitter } from '@/lib/expenses/expense-submitters'
import { answerWithInviteMail } from '@/lib/expenses/expense-submitter-invite'

type Params = { params: Promise<{ id: string }> }

/**
 * One person who may report expenses without being employed. POST: send
 * their invite again. DELETE: take them off the list, which ends their login
 * or waiting invite; what they reported stays.
 *
 * Both run on the service client after withRouteContext's write gate, and
 * read the person with company_id first, so another company's is a 404.
 */
export const POST = withRouteContext<Params>(
  'expense_claims.submitters.invite',
  async (_request, { companyId, user, log, requestId }, { params }) => {
    const { id } = await params
    const service = createServiceClient()
    const invited = await inviteExpenseSubmitter(service, { companyId, submitterId: id, invitedBy: user.id })
    if (!invited.ok) return errorResponseFromCode(invited.code, log, { requestId })
    return answerWithInviteMail(service, companyId, invited.data, log)
  },
  { requireWrite: true, uuidParams: { id: 'EXPENSE_SUBMITTER_NOT_FOUND' } },
)

export const DELETE = withRouteContext<Params>(
  'expense_claims.submitters.remove',
  async (_request, { companyId, user, log, requestId }, { params }) => {
    const { id } = await params
    const removed = await removeExpenseSubmitter(createServiceClient(), { companyId, submitterId: id, removedBy: user.id })
    if (!removed.ok) return errorResponseFromCode(removed.code, log, { requestId })
    return NextResponse.json({ data: removed.data })
  },
  { requireWrite: true, uuidParams: { id: 'EXPENSE_SUBMITTER_NOT_FOUND' } },
)
