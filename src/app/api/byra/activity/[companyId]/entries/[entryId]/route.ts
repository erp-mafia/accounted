import { NextResponse } from 'next/server'
import { byraRoute } from '@/lib/byra/route'
import { loadActivityEntry } from '@/lib/byra/activity-entry'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { isUuid } from '@/lib/invariants/uuid'
import { createServiceClient } from '@/lib/supabase/server'

/**
 * GET /api/byra/activity/:companyId/entries/:entryId: one booked line of the
 * byrå's Aktivitet, opened in its drawer. The verifikat's lines with account
 * names, its underlag with signed links, and how it came in (the proposal it
 * was staged as, who approved it, who booked it). Byrå team members only; a
 * client the caller does not reach, or a verifikat that is not the client's,
 * answers 404.
 */
export const GET = byraRoute<{ params: Promise<{ companyId: string; entryId: string }> }>(
  'byra.activity.entry',
  async (_request, ctx, { params }) => {
    const { companyId, entryId } = await params
    if (!isUuid(companyId) || !isUuid(entryId)) {
      return errorResponseFromCode('VALIDATION_ERROR', ctx.log, { requestId: ctx.requestId, reason: 'company or entry id is not a uuid' })
    }
    const detail = await loadActivityEntry(ctx.supabase, createServiceClient(), {
      teamId: ctx.teamId,
      companyId,
      entryId,
      userId: ctx.user.id,
    })
    if (!detail) return errorResponseFromCode('NOT_FOUND', ctx.log, { requestId: ctx.requestId })
    return NextResponse.json({ data: detail })
  },
)
