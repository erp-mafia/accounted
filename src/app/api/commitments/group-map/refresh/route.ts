import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { sessionFailureResponse } from '@/lib/operations/session'
import { refreshGroupMap } from '@/lib/commitments/group-map'

/**
 * POST /api/commitments/group-map/refresh: fetch the public ownership trees
 * the map is missing or has held for more than 30 days (one Lens call per
 * tree, under the group_tree budget), then answer the map with what the
 * refresh did. A tree fetched in the last 30 days is never fetched again, so
 * pressing it twice costs nothing. 404 COMMITMENTS_UNAVAILABLE outside the
 * Bolaget rollout.
 */
export const POST = withRouteContext(
  'commitments.group-map.refresh',
  async (_request, { supabase, companyId, user, log, requestId }) => {
    const outcome = await refreshGroupMap({ supabase, companyId, userId: user.id })
    if (!outcome.ok) return sessionFailureResponse(outcome, log, requestId)
    if (outcome.dryRun) return NextResponse.json({ data: outcome.preview })
    return NextResponse.json({ data: outcome.data })
  },
  { requireWrite: true },
)
