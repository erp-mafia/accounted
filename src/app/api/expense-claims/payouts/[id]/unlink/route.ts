import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { unlinkExpensePayout } from '@/lib/expenses/expense-payout-link'
import { sessionFailureResponse } from '@/lib/operations/session'

/**
 * POST /api/expense-claims/payouts/[id]/unlink: take back a link to a
 * verifikat (payouts/link). The claims are unpaid again and the verifikat is
 * not touched. A payout that booked its own verifikat answers 404: that one
 * is reversed with a storno.
 */
export const POST = withRouteContext<{ params: Promise<{ id: string }> }>(
  'expense_claims.payouts.unlink',
  async (_request, { supabase, companyId, user, log, requestId }, { params }) => {
    const { id } = await params
    const outcome = await unlinkExpensePayout({ supabase, companyId, userId: user.id, log }, id)
    if (!outcome.ok) return sessionFailureResponse(outcome, log, requestId)
    return NextResponse.json({ data: outcome.dryRun ? outcome.preview : outcome.data })
  },
  { requireWrite: true, uuidParams: { id: 'EXPENSE_PAYOUT_LINK_NOT_FOUND' } },
)
