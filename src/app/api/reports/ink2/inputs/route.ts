import { NextResponse } from 'next/server'
import { z } from 'zod'
import { withRouteContext } from '@/lib/api/with-route-context'
import { validateBody, validateQuery } from '@/lib/api/validate'
import { sessionFailureResponse } from '@/lib/operations/session'
import { Ink2InputsBodySchema } from '@/lib/reports/ink2/inputs'
import { getInk2DeclarationInputs, patchInk2DeclarationInputs } from '@/lib/reports/ink2/inputs-service'

const QuerySchema = z.object({ period_id: z.string().uuid() })

/**
 * GET /api/reports/ink2/inputs?period_id=…
 *
 * What the company has stated for the räkenskapsår's INK2 that the books
 * cannot show, by Skatteverket field code (8040/8041: the årsredovisning was
 * prepared with an uppdragstagare; 8044/8045: it has been föremål för
 * revision), and the prefill for revision from the årsredovisning's data.
 */
export const GET = withRouteContext('report.ink2.inputs.get', async (request, { supabase, companyId, user, log, requestId }) => {
  const query = validateQuery(request, QuerySchema)
  if (!query.success) return query.response
  const outcome = await getInk2DeclarationInputs({ supabase, companyId: companyId!, userId: user.id, log }, query.data.period_id)
  if (!outcome.ok) return sessionFailureResponse(outcome, log, requestId)
  if (outcome.dryRun) return NextResponse.json({ data: outcome.preview })
  return NextResponse.json({ data: outcome.data })
})

/**
 * PATCH /api/reports/ink2/inputs?period_id=…
 *
 * Sets or clears the given codes and share sale answers; the codes and sales
 * left out keep their saved value. Body: { field_values: { "8040": true,
 * "8041": null } } and/or { share_sales: { "<journal entry id>":
 * "kapitalplacering" } } (INK2S 4.7: what each sale sold, null to clear).
 * 4.7 e and f are confirmed with { field_values: { "7658": 45000 },
 * confirmed_against: { "7658": <the figure's basis in the declaration> } },
 * and asked again without it.
 * 409 CONFLICT when other writes kept landing between the read and the
 * write. Dashboard-only
 * in this step: v1 and MCP read the declaration (session-route-parity: gap).
 */
export const PATCH = withRouteContext(
  'report.ink2.inputs.patch',
  async (request, { supabase, companyId, user, log, requestId }) => {
    const query = validateQuery(request, QuerySchema)
    if (!query.success) return query.response
    const body = await validateBody(request, Ink2InputsBodySchema)
    if (!body.success) return body.response
    const outcome = await patchInk2DeclarationInputs(
      { supabase, companyId: companyId!, userId: user.id, log },
      query.data.period_id,
      body.data,
    )
    if (!outcome.ok) return sessionFailureResponse(outcome, log, requestId)
    if (outcome.dryRun) return NextResponse.json({ data: outcome.preview })
    return NextResponse.json({ data: outcome.data })
  },
  { requireWrite: true },
)
