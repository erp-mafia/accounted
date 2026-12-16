import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { validateBody } from '@/lib/api/validate'
import { sessionFailureResponse } from '@/lib/operations/session'
import { takeBackSupplierInvoice } from '@/lib/webshop-orders/payment-feeds/handoffs'
import { PaymentFeedTakeBackBodySchema } from '@/lib/webshop-orders/payment-feeds/schemas'
import { paymentFeedsConnectDeps } from '@/lib/webshop-orders/payment-feeds/service'

// The provider is asked several times per invoice, through Connect.
export const maxDuration = 300

/**
 * Take a supplier invoice back from the payment provider, to pay it another
 * way. Refused once the provider has begun a payment of it. Rules in
 * lib/webshop-orders/payment-feeds/handoffs.ts.
 */
export const POST = withRouteContext(
  'payment_feeds.supplier_invoices.take_back',
  async (request, ctx) => {
    const { supabase, companyId, user, log, requestId } = ctx
    const body = await validateBody(request, PaymentFeedTakeBackBodySchema, { log, operation: 'payment_feeds.supplier_invoices.take_back' })
    if (!body.success) return body.response
    const outcome = await takeBackSupplierInvoice({ supabase, companyId, userId: user.id, log }, body.data, paymentFeedsConnectDeps())
    if (!outcome.ok) return sessionFailureResponse(outcome, log, requestId)
    if (outcome.dryRun) throw new Error('unreachable: no dry run on the dashboard')
    return NextResponse.json({ data: outcome.data })
  },
  { requireWrite: true },
)
