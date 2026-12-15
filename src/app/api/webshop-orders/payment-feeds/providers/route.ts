import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { sessionFailureResponse } from '@/lib/operations/session'
import { listAvailablePaymentFeedProviders } from '@/lib/webshop-orders/payment-feeds/service'

/**
 * The payment providers Accounted Connect offers this company, each with the
 * feeds it delivers and the credential fields its connect form asks for.
 * None on an installation without a connector key. Rules in
 * lib/webshop-orders/payment-feeds/service.ts.
 */
export const GET = withRouteContext('payment_feeds.providers.list', async (_request, ctx) => {
  const { supabase, companyId, user, log, requestId } = ctx
  const outcome = await listAvailablePaymentFeedProviders({ supabase, companyId, userId: user.id, log })
  if (!outcome.ok) return sessionFailureResponse(outcome, log, requestId)
  if (outcome.dryRun) throw new Error('unreachable: a read')
  return NextResponse.json({ data: outcome.data })
})
