import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { releaseExpensePayoutClaims } from '@/lib/expenses/bank-payment'
import { sessionFailureResponse } from '@/lib/operations/session'

/**
 * POST /api/payments/orders/:id/release-claims: an owner or admin lets the
 * claims of an executed utlägg payment go (Släpp on the Utlägg page), when
 * the bank's debit never booked them. They are owed like any other claim
 * again; nothing else releases them while they are unpaid. Session only,
 * behind MFA and the owner or admin role: an agent never releases them. The
 * rules live in lib/expenses/bank-payment.ts and release_expense_payout_claims.
 */
export const POST = withRouteContext<{ params: Promise<{ id: string }> }>(
  'payment_orders.release_expense_claims',
  async (_request, { supabase, companyId, user, log, requestId }, { params }) => {
    const { id } = await params
    const outcome = await releaseExpensePayoutClaims({ supabase, companyId, userId: user.id, log }, { orderId: id })
    if (!outcome.ok) return sessionFailureResponse(outcome, log, requestId)
    if (outcome.dryRun) return NextResponse.json({ data: outcome.preview })
    return NextResponse.json({ data: outcome.data })
  },
  { requireAdmin: true, uuidParams: { id: 'PAYMENT_ORDER_NOT_FOUND' } },
)
