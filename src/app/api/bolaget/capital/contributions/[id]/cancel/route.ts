import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { sessionFailureResponse } from '@/lib/operations/session'
import { bolagetGateResponse, operationContext } from '@/lib/bolaget/session'
import { removeLedgerContribution } from '@/lib/bolaget/capital/contributions'
import { isUuid } from '@/lib/invariants/uuid'

/**
 * POST /api/bolaget/capital/contributions/{id}/cancel: take a tillskott or
 * repayment entered as already booked out of the register. Nothing was posted
 * for it, so nothing in the ledger changes; one the register booked is
 * refused (CONTRIBUTION_FROZEN).
 */
export const POST = withRouteContext<{ params: Promise<{ id: string }> }>(
  'bolaget.contribution_cancel',
  async (_request, ctx, { params }) => {
    const gate = await bolagetGateResponse(ctx)
    if (gate) return gate
    const { id } = await params
    if (!isUuid(id)) return errorResponseFromCode('CONTRIBUTION_NOT_FOUND', ctx.log, { requestId: ctx.requestId })
    const outcome = await removeLedgerContribution(operationContext(ctx), id)
    if (!outcome.ok) return sessionFailureResponse(outcome, ctx.log, ctx.requestId)
    return NextResponse.json({ data: outcome.dryRun ? outcome.preview : outcome.data })
  },
  { requireWrite: true },
)
