import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { readUnderlagFetch } from '@/lib/providers/underlag-fetch'
import { yearsClosableTogether } from '@/lib/onboarding/close-earlier-year'
import { sessionFailureResponse } from '@/lib/operations/session'

/**
 * GET /api/bookkeeping/fiscal-periods/closable-earlier-years
 *
 * The ids of the years one press may mark as closed in the previous system,
 * for the offer that lists them (CloseImportedYearsOffer), and the fetch of
 * that system's underlag when one has not reached its end. The close itself,
 * POST .../{id}/close-external?earlier_years=1, answers by the same rules.
 */
export const GET = withRouteContext('period.closable_earlier_years', async (_request, ctx) => {
  const { user, supabase, companyId, log, requestId } = ctx
  const [answer, underlagFetch] = await Promise.all([
    yearsClosableTogether({ supabase, companyId, userId: user.id, log }),
    readUnderlagFetch(supabase, companyId),
  ])
  if (!answer.ok) return sessionFailureResponse(answer, log, requestId)
  return NextResponse.json({ data: { fiscal_period_ids: answer.yearIds, underlag_fetch: underlagFetch } })
})
