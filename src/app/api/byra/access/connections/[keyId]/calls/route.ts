import { NextResponse } from 'next/server'
import { byraRoute } from '@/lib/byra/route'
import { loadConnectionCalls } from '@/lib/byra/access-calls'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { isUuid } from '@/lib/invariants/uuid'

/**
 * GET /api/byra/access/connections/:keyId/calls: how one connection's calls
 * went at the byrå's clients over the last 24 hours (calls, refused, waited
 * at the per-minute limit), for its drawer on Åtkomst. Counts only. For the
 * byrå team's owners and admins, as the page is.
 */
export const GET = byraRoute<{ params: Promise<{ keyId: string }> }>(
  'byra.access.connection_calls',
  async (_request, ctx, { params }) => {
    const { keyId } = await params
    if (!isUuid(keyId)) {
      return errorResponseFromCode('VALIDATION_ERROR', ctx.log, { requestId: ctx.requestId, reason: 'key id is not a uuid' })
    }
    const calls = await loadConnectionCalls(ctx.supabase, { teamId: ctx.teamId, keyId })
    return NextResponse.json({ data: calls })
  },
  { managers: true },
)
