import { NextResponse } from 'next/server'
import { z } from 'zod'
import { withRouteContext } from '@/lib/api/with-route-context'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { sessionFailureResponse } from '@/lib/operations/session'
import { removeCompanyRole } from '@/lib/bolaget/roles'
import { bolagetGateResponse, operationContext } from '@/lib/bolaget/session'

/** DELETE /api/bolaget/roles/{id}: remove a role entered by mistake (operation company-roles.remove). */
export const DELETE = withRouteContext<{ params: Promise<{ id: string }> }>(
  'bolaget.role_remove',
  async (_request, ctx, { params }) => {
    const { id } = await params
    if (!z.string().uuid().safeParse(id).success) return errorResponseFromCode('COMPANY_ROLE_NOT_FOUND', ctx.log, { requestId: ctx.requestId })
    const gate = await bolagetGateResponse(ctx, 'registers')
    if (gate) return gate
    const outcome = await removeCompanyRole(operationContext(ctx), { company_role_id: id }, { dryRun: false })
    if (!outcome.ok) return sessionFailureResponse(outcome, ctx.log, ctx.requestId)
    if (outcome.dryRun) return NextResponse.json({ data: outcome.preview })
    return NextResponse.json({ data: outcome.data })
  },
  { requireAdmin: true },
)
