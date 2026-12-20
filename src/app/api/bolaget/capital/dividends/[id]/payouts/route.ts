import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { bolagetGateResponse } from '@/lib/bolaget/session'
import { dividendPayoutCandidates, loadDividend, unpostedSteps } from '@/lib/bolaget/capital/dividends'
import { isUuid } from '@/lib/invariants/uuid'

/**
 * GET /api/bolaget/capital/dividends/{id}/payouts: the payout verifikat
 * already in the ledger for a booked dividend, or one whose payout was never posted (posted from the decision day
 * on, debiting 2898, named by no dividend, one or several paying its amount):
 * what the payout step offers to link before it books a new one.
 */
export const GET = withRouteContext<{ params: Promise<{ id: string }> }>(
  'bolaget.dividend_payout_candidates',
  async (_request, ctx, { params }) => {
    const gate = await bolagetGateResponse(ctx)
    if (gate) return gate
    const { id } = await params
    if (!isUuid(id)) return errorResponseFromCode('DIVIDEND_NOT_FOUND', ctx.log, { requestId: ctx.requestId })
    const dividend = await loadDividend(ctx.supabase, ctx.companyId, id)
    if (!dividend) return errorResponseFromCode('DIVIDEND_NOT_FOUND', ctx.log, { requestId: ctx.requestId })
    const payable = dividend.status === 'booked' || (dividend.status === 'paid' && (await unpostedSteps(ctx.supabase, ctx.companyId, [dividend])).has(dividend.id))
    const payouts = payable ? await dividendPayoutCandidates(ctx.supabase, ctx.companyId, dividend) : []
    return NextResponse.json({ data: { payouts } })
  },
)
