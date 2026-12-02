import { NextResponse } from 'next/server'
import { z } from 'zod'
import { withRouteContext } from '@/lib/api/with-route-context'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { validateBody } from '@/lib/api/validate'
import { companyRolesCorrect } from '@/lib/operations/bolaget'
import { sessionFailureResponse } from '@/lib/operations/session'
import { correctCompanyRole } from '@/lib/bolaget/roles'
import { bolagetGateResponse, operationContext } from '@/lib/bolaget/session'

const CorrectSchema = companyRolesCorrect.input.omit({ company_role_id: true })

/** POST /api/bolaget/roles/{id}/correct: correct a role entered wrong (operation company-roles.correct). */
export const POST = withRouteContext<{ params: Promise<{ id: string }> }>(
  'bolaget.role_correct',
  async (request, ctx, { params }) => {
    const { id } = await params
    if (!z.string().uuid().safeParse(id).success) return errorResponseFromCode('COMPANY_ROLE_NOT_FOUND', ctx.log, { requestId: ctx.requestId })
    const gate = await bolagetGateResponse(ctx, 'registers')
    if (gate) return gate
    const validation = await validateBody(request, CorrectSchema)
    if (!validation.success) return validation.response
    const input = validation.data
    const named = input.party_id || input.name
    const outcome = await correctCompanyRole(
      operationContext(ctx),
      {
        company_role_id: id,
        party: named ? { party_id: input.party_id ?? null, name: input.name ?? null, kind: input.kind ?? null, org_number: input.org_number ?? null } : null,
        role: input.role as never,
        valid_from: input.valid_from,
        valid_to: input.valid_to,
        registered_at: input.registered_at,
      },
      { dryRun: false },
    )
    if (!outcome.ok) return sessionFailureResponse(outcome, ctx.log, ctx.requestId)
    if (outcome.dryRun) return NextResponse.json({ data: outcome.preview })
    return NextResponse.json({ data: outcome.data })
  },
  { requireAdmin: true },
)
