import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { sessionFailureResponse } from '@/lib/operations/session'
import { loadGroupMap } from '@/lib/commitments/group-map'

/**
 * GET /api/commitments/group-map: the group map (Företaget > Koncern) from the
 * active company: the companies, the people and companies that own them and
 * what they own, merged from the aktiebok, the group links and the saved
 * public ownership trees. Reads only; trees_due says how many public trees
 * the refresh would fetch. 404 COMMITMENTS_UNAVAILABLE outside the Bolaget
 * rollout.
 */
export const GET = withRouteContext('commitments.group-map', async (_request, { supabase, companyId, user, log, requestId }) => {
  const outcome = await loadGroupMap({ supabase, companyId, userId: user.id })
  if (!outcome.ok) return sessionFailureResponse(outcome, log, requestId)
  if (outcome.dryRun) return NextResponse.json({ data: outcome.preview })
  return NextResponse.json({ data: outcome.data })
})
