import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { sessionFailureResponse } from '@/lib/operations/session'
import { disconnectPaymentFeedConnection } from '@/lib/webshop-orders/payment-feeds/service'

/**
 * End a payment feed connection: Connect forgets the credentials and nothing
 * more is read; the rows and payouts already read stay. Rules in
 * lib/webshop-orders/payment-feeds/service.ts.
 */
export const POST = withRouteContext<{ params: Promise<{ id: string }> }>(
  'payment_feeds.disconnect',
  async (_request, ctx, { params }) => {
    const { supabase, companyId, user, log, requestId } = ctx
    const { id } = await params
    const outcome = await disconnectPaymentFeedConnection({ supabase, companyId, userId: user.id, log }, { connection_id: id })
    if (!outcome.ok) return sessionFailureResponse(outcome, log, requestId)
    if (outcome.dryRun) throw new Error('unreachable: no dry run on the dashboard')
    return NextResponse.json({ data: outcome.data, ...(outcome.warnings ? { warnings: outcome.warnings } : {}) })
  },
  { requireWrite: true, uuidParams: { id: 'PAYMENT_FEED_CONNECTION_NOT_FOUND' } },
)
