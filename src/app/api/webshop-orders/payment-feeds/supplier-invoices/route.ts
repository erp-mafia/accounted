import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { validateBody } from '@/lib/api/validate'
import { checkRateLimit } from '@/lib/auth/rate-limit-http'
import { sessionFailureResponse } from '@/lib/operations/session'
import { handOverSupplierInvoices } from '@/lib/webshop-orders/payment-feeds/handoffs'
import { PaymentFeedHandoffBodySchema } from '@/lib/webshop-orders/payment-feeds/schemas'
import { paymentFeedsConnectDeps } from '@/lib/webshop-orders/payment-feeds/service'

// The provider is asked several times per invoice, through Connect.
export const maxDuration = 300

/**
 * Hand supplier invoices over to a connected payment provider, to be paid
 * there by a person. Nothing is booked and no money moves here. An invoice
 * that can not go is answered with its reason, and the rest go all the same.
 * Rules in lib/webshop-orders/payment-feeds/handoffs.ts.
 */
export const POST = withRouteContext(
  'payment_feeds.supplier_invoices.hand_over',
  async (request, ctx) => {
    const { supabase, companyId, user, log, requestId } = ctx
    const body = await validateBody(request, PaymentFeedHandoffBodySchema, { log, operation: 'payment_feeds.supplier_invoices.hand_over' })
    if (!body.success) return body.response
    // Each call asks the provider several times per invoice, through Connect, against the company's own allowance there.
    const rl = await checkRateLimit({ prefix: 'payment_feeds:handoff', identifier: companyId, maxRequests: 30, windowMs: 60 * 60 * 1000 })
    if (!rl.ok) return rl.response!
    const outcome = await handOverSupplierInvoices({ supabase, companyId, userId: user.id, log }, body.data, paymentFeedsConnectDeps())
    if (!outcome.ok) return sessionFailureResponse(outcome, log, requestId)
    if (outcome.dryRun) throw new Error('unreachable: no dry run on the dashboard')
    return NextResponse.json({ data: outcome.data })
  },
  { requireWrite: true },
)
