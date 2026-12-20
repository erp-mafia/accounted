import { NextResponse } from 'next/server'
import { validateBody } from '@/lib/api/validate'
import { ConnectionLimitsSchema, saveConnectionLimits } from '@/lib/byra/connection-limits'
import { byraRoute } from '@/lib/byra/route'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { isUuid } from '@/lib/invariants/uuid'
import { createServiceClient } from '@/lib/supabase/server'

/**
 * PUT /api/byra/access/connections/:keyId/limits: what the byrå lets one of
 * its connections do at its clients, replaced as a whole: paused or not, a
 * level per permission (never, propose), and the clients with a limit of
 * their own. It only narrows what the key and its person may do, and holds
 * from the next call. For the byrå team's owners and admins; a connection
 * that acts for no one on the team answers 404.
 */
export const PUT = byraRoute<{ params: Promise<{ keyId: string }> }>(
  'byra.access.connection_limits',
  async (request, ctx, { params }) => {
    const { keyId } = await params
    if (!isUuid(keyId)) {
      return errorResponseFromCode('VALIDATION_ERROR', ctx.log, { requestId: ctx.requestId, reason: 'key id is not a uuid' })
    }
    const body = await validateBody(request, ConnectionLimitsSchema)
    if (!body.success) return body.response
    const result = await saveConnectionLimits(ctx.supabase, createServiceClient(), { teamId: ctx.teamId, keyId, userId: ctx.user.id, body: body.data })
    if (result.kind === 'not_found') return errorResponseFromCode('NOT_FOUND', ctx.log, { requestId: ctx.requestId })
    if (result.kind === 'foreign_clients') {
      return errorResponseFromCode('VALIDATION_ERROR', ctx.log, {
        requestId: ctx.requestId,
        details: { field: 'exceptions', reason: 'not_a_client', company_ids: result.companyIds },
      })
    }
    return NextResponse.json({ data: result.limits })
  },
  { managers: true },
)
