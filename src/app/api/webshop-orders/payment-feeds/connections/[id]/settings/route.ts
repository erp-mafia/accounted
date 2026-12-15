import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { validateBody } from '@/lib/api/validate'
import { sessionFailureResponse } from '@/lib/operations/session'
import { PaymentFeedSettingsBodySchema } from '@/lib/webshop-orders/payment-feeds/schemas'
import { updatePaymentFeedSettings } from '@/lib/webshop-orders/payment-feeds/service'

/**
 * Change what a person chose for a payment feed connection: the cash account
 * and the first day to read per balance, the first day of payouts. A cash
 * account must be the company's own, in the balance's currency. Rules in
 * lib/webshop-orders/payment-feeds/service.ts.
 */
export const PATCH = withRouteContext<{ params: Promise<{ id: string }> }>(
  'payment_feeds.settings.update',
  async (request, ctx, { params }) => {
    const { supabase, companyId, user, log, requestId } = ctx
    const { id } = await params
    const body = await validateBody(request, PaymentFeedSettingsBodySchema, { log, operation: 'payment_feeds.settings.update' })
    if (!body.success) return body.response
    const outcome = await updatePaymentFeedSettings(
      { supabase, companyId, userId: user.id, log },
      { connection_id: id, settings: body.data.settings },
    )
    if (!outcome.ok) return sessionFailureResponse(outcome, log, requestId)
    if (outcome.dryRun) throw new Error('unreachable: no dry run on the dashboard')
    return NextResponse.json({ data: outcome.data })
  },
  { requireWrite: true, uuidParams: { id: 'PAYMENT_FEED_CONNECTION_NOT_FOUND' } },
)
