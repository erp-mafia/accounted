import { NextResponse } from 'next/server'
import { z } from 'zod'
import { withRouteContext } from '@/lib/api/with-route-context'
import { validateBody } from '@/lib/api/validate'
import { decideTakeIn, isCompanyOwner } from '@/lib/clients/take-in'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { createServiceClient } from '@/lib/supabase/server'

const DecisionSchema = z.object({
  decision: z.enum(['accept', 'decline']),
})

/**
 * POST /api/company/team-transfer/[id]: the owner of the active company
 * answers a byrå's ask to take the company in (lib/clients/take-in.ts).
 * `accept` moves the company into the byrå's client list
 * (accept_company_team_transfer); `decline` closes the ask. Only the owner
 * answers, the rule companies.team_id holds for a user's own session
 * (enforce_company_owner_only_columns); the move runs on the service role
 * because the owner is never on the byrå's team.
 */
export const POST = withRouteContext<{ params: Promise<{ id: string }> }>(
  'company_team_transfer.decide',
  async (request, ctx, { params }) => {
    const { companyId, user, log, requestId } = ctx
    const { id } = await params
    const validation = await validateBody(request, DecisionSchema, { log, operation: 'company_team_transfer.decide' })
    if (!validation.success) return validation.response

    const service = createServiceClient()
    if (!(await isCompanyOwner(service, companyId, user.id))) {
      return errorResponseFromCode('FORBIDDEN', log, {
        requestId,
        messageSv: 'Endast bolagets ägare kan svara på byråns fråga.',
        messageEn: "Only the company's owner can answer the byrå's request.",
      })
    }

    const result = await decideTakeIn(service, { requestId: id, companyId, userId: user.id, decision: validation.data.decision })
    if (!result.ok) {
      if (result.reason === 'not_found') return errorResponseFromCode('NOT_FOUND', log, { requestId })
      return errorResponseFromCode('CONFLICT', log, {
        requestId,
        reason: result.message,
        messageSv: 'Frågan gäller inte längre. Ladda om sidan.',
        messageEn: 'The request no longer applies. Reload the page.',
      })
    }
    return NextResponse.json({ data: { decision: validation.data.decision } })
  },
  { requireWrite: true, uuidParams: { id: 'NOT_FOUND' } },
)
