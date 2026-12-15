import { NextResponse, after } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { validateBody } from '@/lib/api/validate'
import { createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { sessionFailureResponse } from '@/lib/operations/session'
import { PaymentFeedConnectBodySchema } from '@/lib/webshop-orders/payment-feeds/schemas'
import { connectPaymentFeedProvider, listPaymentFeedConnections, paymentFeedsConnectDeps } from '@/lib/webshop-orders/payment-feeds/service'
import { syncPaymentFeedConnection } from '@/lib/webshop-orders/payment-feeds/sync'

/**
 * The company's payment feed connections (payment providers through
 * Accounted Connect).
 *
 * GET  the connections, ended ones included, with their health, their
 *      balances and what a person chose for each.
 * POST { provider, credentials }: connect a provider that
 *      GET /api/webshop-orders/payment-feeds/providers listed, with the
 *      values of its credential fields. The credentials go to Connect, which
 *      keeps them; this ledger stores, logs and answers none of them. The
 *      first read runs right after the answer.
 *
 * Rules live in lib/webshop-orders/payment-feeds/service.ts. Nothing here
 * books.
 */
export const GET = withRouteContext('payment_feeds.connections.list', async (_request, ctx) => {
  const { supabase, companyId, user, log, requestId } = ctx
  const outcome = await listPaymentFeedConnections({ supabase, companyId, userId: user.id, log }, { include_ended: true })
  if (!outcome.ok) return sessionFailureResponse(outcome, log, requestId)
  if (outcome.dryRun) throw new Error('unreachable: a read')
  return NextResponse.json({ data: outcome.data })
})

export const POST = withRouteContext(
  'payment_feeds.connect',
  async (request, ctx) => {
    const { supabase, companyId, user, log, requestId } = ctx
    // No logger on purpose: nothing about a body that holds credentials is logged, not even which field failed.
    const body = await validateBody(request, PaymentFeedConnectBodySchema)
    if (!body.success) return body.response

    const outcome = await connectPaymentFeedProvider({ supabase, companyId, userId: user.id, log }, body.data)
    if (!outcome.ok) return sessionFailureResponse(outcome, log, requestId)
    if (outcome.dryRun) throw new Error('unreachable: no dry run on the dashboard')

    const connectionId = outcome.data.connection.id
    after(async () => {
      try {
        await syncPaymentFeedConnection(createServiceClientNoCookies(), connectionId, { log, connect: paymentFeedsConnectDeps() })
      } catch (err) {
        log.error('first payment feed read after connect failed', err as Error, { connectionId })
      }
    })
    return NextResponse.json({ data: outcome.data }, { status: outcome.created ? 201 : 200 })
  },
  { requireWrite: true },
)
