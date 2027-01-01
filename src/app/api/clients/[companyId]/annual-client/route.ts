import { NextResponse } from 'next/server'
import { z } from 'zod'
import { validateBody } from '@/lib/api/validate'
import { requireByraMember } from '@/lib/clients/byra-route'
import { isLiveClientOf } from '@/lib/clients/live-client'
import { errorResponse, errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { createLogger } from '@/lib/logger'

const log = createLogger('api/clients/annual-client')

type RouteContext = { params: Promise<{ companyId: string }> }

const BodySchema = z.object({ annual: z.boolean() })

const REFUSAL = {
  messageSv: 'Endast byråns ägare och administratörer kan ändra klienttyp.',
  messageEn: "Only the byrå's owners and admins can change the client type.",
}

/**
 * PUT /api/clients/:companyId/annual-client: the byrå marks one client
 * company as a year-end client (årskund) or as an ongoing one, from the
 * Klienter list. Body `{ annual: boolean }`. Answers
 * `{ data: { company_id, annual } }`. A label only: it decides no access,
 * feature or price.
 *
 * The same gate as the customer number beside it: an owner or admin of a byrå
 * team, for one of that team's live clients (404 otherwise, so other
 * companies' existence does not leak). The write runs on the caller's own
 * session, so the companies_update policy still applies underneath.
 */
export async function PUT(request: Request, context: RouteContext) {
  const requestId = `req_${crypto.randomUUID()}`
  try {
    const member = await requireByraMember(log, requestId, REFUSAL)
    if (!member.ok) return member.response
    const { supabase, membership } = member
    if (membership.role === 'member') return errorResponseFromCode('FORBIDDEN', log, { requestId, ...REFUSAL })

    const { companyId } = await context.params
    if (!z.string().uuid().safeParse(companyId).success) {
      return errorResponseFromCode('NOT_FOUND', log, { requestId })
    }

    const validation = await validateBody(request, BodySchema)
    if (!validation.success) return validation.response

    if (!(await isLiveClientOf(supabase, membership.teamId, companyId))) {
      return errorResponseFromCode('NOT_FOUND', log, { requestId })
    }

    const { data: updated, error } = await supabase
      .from('companies')
      .update({ byra_annual_client: validation.data.annual })
      .eq('id', companyId)
      .eq('team_id', membership.teamId)
      .select('id, byra_annual_client')
      .maybeSingle()
    if (error) throw error
    // RLS matched no row: the caller is a team admin without the company admin
    // role in this client (a membership that predates the team sync).
    if (!updated) return errorResponseFromCode('FORBIDDEN', log, { requestId })

    const row = updated as { id: string; byra_annual_client: boolean }
    return NextResponse.json({ data: { company_id: row.id, annual: row.byra_annual_client } })
  } catch (error) {
    return errorResponse(error, log, { requestId })
  }
}
