import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { validateBody } from '@/lib/api/validate'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { sessionFailureResponse } from '@/lib/operations/session'
import { bolagetGateResponse, operationContext } from '@/lib/bolaget/session'
import { setKuWithdrawalNeverFiled } from '@/lib/bolaget/capital/ku-file-identifiers'
import { KuWithdrawalBody } from '@/lib/bolaget/capital/schemas'
import { isUuid } from '@/lib/invariants/uuid'

/**
 * PATCH /api/bolaget/capital/ku-withdrawals/{id}: an owner or administrator
 * says the downloaded KU31 or KU20 file that carried a kontrolluppgift the
 * next file withdraws was never filed (never_filed true), so no borttag goes
 * out for it; false takes that back. In the app only.
 */
export const PATCH = withRouteContext<{ params: Promise<{ id: string }> }>(
  'bolaget.ku_withdrawal',
  async (request, ctx, { params }) => {
    const gate = await bolagetGateResponse(ctx)
    if (gate) return gate
    const { id } = await params
    if (!isUuid(id)) return errorResponseFromCode('NOT_FOUND', ctx.log, { requestId: ctx.requestId })
    const validation = await validateBody(request, KuWithdrawalBody)
    if (!validation.success) return validation.response
    const outcome = await setKuWithdrawalNeverFiled(operationContext(ctx), id, validation.data.never_filed)
    if (!outcome.ok) return sessionFailureResponse(outcome, ctx.log, ctx.requestId)
    if (outcome.dryRun) return errorResponseFromCode('UNKNOWN_ERROR', ctx.log, { requestId: ctx.requestId })
    return NextResponse.json({ data: outcome.data })
  },
  { requireWrite: true },
)
