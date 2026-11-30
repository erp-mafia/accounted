import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { sessionFailureResponse } from '@/lib/operations/session'
import { bolagetGateResponse, operationContext } from '@/lib/bolaget/session'
import { cancelDividend } from '@/lib/bolaget/capital/dividends'
import { isUuid } from '@/lib/invariants/uuid'

/**
 * POST /api/bolaget/capital/dividends/{id}/cancel: cancel a dividend
 * (?dry_run=true previews). A decided one is withdrawn; a booked or paid one
 * is undone by storno of its decision and payout verifikat. The same rules
 * as operation dividends.cancel.
 */
export const POST = withRouteContext<{ params: Promise<{ id: string }> }>(
  'bolaget.dividend_cancel',
  async (request, ctx, { params }) => {
    const gate = await bolagetGateResponse(ctx)
    if (gate) return gate
    const { id } = await params
    if (!isUuid(id)) return errorResponseFromCode('DIVIDEND_NOT_FOUND', ctx.log, { requestId: ctx.requestId })
    const dryRun = new URL(request.url).searchParams.get('dry_run') === 'true'
    const outcome = await cancelDividend(operationContext(ctx), { dividend_id: id }, { dryRun })
    if (!outcome.ok) return sessionFailureResponse(outcome, ctx.log, ctx.requestId)
    if (outcome.dryRun) return NextResponse.json({ data: outcome.preview })
    return NextResponse.json({ data: outcome.data, warnings: outcome.warnings ?? [] })
  },
  { requireWrite: true },
)
