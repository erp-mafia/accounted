import { NextResponse } from 'next/server'
import { z } from 'zod'
import { withRouteContext } from '@/lib/api/with-route-context'
import { validateQuery } from '@/lib/api/validate'
import { closeFiscalPeriodExternally } from '@/lib/core/bookkeeping/fiscal-year-service'
import { closeEarlierYearExternally, closesWithEarlierYears } from '@/lib/onboarding/close-earlier-year'
import { sessionFailureResponse } from '@/lib/operations/session'

// "Klarmarkera": mark an imported historical year as closed in a previous
// bookkeeping system. The rules live in period-service's
// markPeriodClosedExternally; lib/core/bookkeeping/fiscal-year-service.ts
// turns its refusals into registry codes, shared with the v1 operation
// fiscal-periods.close-external. Failures answer the canonical
// `{ error: { code, message } }` envelope (the year-end page and
// FiscalYearsManager read error.message).
//
// ?earlier_years=1 comes from the offer that closes several years in one
// press (CloseImportedYearsOffer): the server then refuses a year that offer
// would not list, above all the latest ended one (close-earlier-year.ts).
const CloseExternalQuery = z.object({ earlier_years: z.literal('1').optional() })

export const POST = withRouteContext(
  'period.close_external',
  async (request, ctx, { params }: { params: Promise<{ id: string }> }) => {
    const { id } = await params
    const { user, supabase, companyId, log, requestId } = ctx
    const opLog = log.child({ periodId: id })
    const query = validateQuery(request, CloseExternalQuery, { log: opLog, operation: 'period.close_external' })
    if (!query.success) return query.response

    const close = query.data.earlier_years === '1' ? closeEarlierYearExternally : closeFiscalPeriodExternally
    const outcome = await close({ supabase, companyId, userId: user.id, log: opLog }, id)
    if (!outcome.ok) return sessionFailureResponse(outcome, opLog, requestId)
    if (outcome.dryRun) return NextResponse.json({ data: outcome.preview })
    return NextResponse.json({ data: outcome.data })
  },
  { requireWrite: true },
)

/**
 * GET: whether the press that closes the earlier years together takes this
 * year too. The offer asks it for the latest ended year only, which joins
 * them when the books prove it was closed in the previous system.
 */
export const GET = withRouteContext<{ params: Promise<{ id: string }> }>(
  'period.close_external_offer',
  async (_request, ctx, { params }) => {
    const { id } = await params
    const { user, supabase, companyId, log, requestId } = ctx
    const opLog = log.child({ periodId: id })
    const answer = await closesWithEarlierYears({ supabase, companyId, userId: user.id, log: opLog }, id)
    if (!answer.ok) return sessionFailureResponse(answer, opLog, requestId)
    return NextResponse.json({ data: { offered: answer.offered } })
  },
)
