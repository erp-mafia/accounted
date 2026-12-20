import { NextResponse } from 'next/server'
import { byraRoute } from '@/lib/byra/route'
import { loadActivityProposal } from '@/lib/byra/activity-proposal'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { isUuid } from '@/lib/invariants/uuid'
import { createServiceClient } from '@/lib/supabase/server'

/**
 * GET /api/byra/activity/:companyId/proposals/:operationId: one waiting line
 * of the byrå's Aktivitet, opened in its drawer. The proposal as staged, the
 * underlag it rests on with signed links, and the client's account names.
 * Byrå team members only; a client the caller does not reach, or a proposal
 * that is not the client's or no longer waits, answers 404.
 */
export const GET = byraRoute<{ params: Promise<{ companyId: string; operationId: string }> }>(
  'byra.activity.proposal',
  async (_request, ctx, { params }) => {
    const { companyId, operationId } = await params
    if (!isUuid(companyId) || !isUuid(operationId)) {
      return errorResponseFromCode('VALIDATION_ERROR', ctx.log, { requestId: ctx.requestId, reason: 'company or proposal id is not a uuid' })
    }
    const detail = await loadActivityProposal(ctx.supabase, createServiceClient(), { teamId: ctx.teamId, companyId, operationId, userId: ctx.user.id })
    if (!detail) return errorResponseFromCode('NOT_FOUND', ctx.log, { requestId: ctx.requestId })
    return NextResponse.json({ data: detail })
  },
)
