import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { validateBody } from '@/lib/api/validate'
import { checkRateLimit } from '@/lib/auth/rate-limit-http'
import { sessionFailureResponse } from '@/lib/operations/session'
import { PaymentFeedFetchBodySchema } from '@/lib/webshop-orders/payment-feeds/schemas'
import { fetchPaymentFeedsNow } from '@/lib/webshop-orders/payment-feeds/service'

// Several windows of rows and payouts through Connect.
export const maxDuration = 300

/** No read is started later than this into the request; what is left is read by the next run. */
const TIME_BUDGET_MS = 200_000

/** A person needs a handful of reads; the scheduled run does the rest. */
const RATE_LIMIT_FETCH = { maxRequests: 12, windowMs: 60 * 60 * 1000 }

/**
 * "Hämta nu": read the company's payment feeds now instead of waiting for
 * the next scheduled run, all active connections or the one named. Nothing
 * is booked. Rules in lib/webshop-orders/payment-feeds/service.ts.
 */
export const POST = withRouteContext(
  'payment_feeds.fetch',
  async (request, ctx) => {
    const { supabase, companyId, user, log, requestId } = ctx
    const startedAt = Date.now()
    const body = await validateBody(request, PaymentFeedFetchBodySchema, { log, operation: 'payment_feeds.fetch' })
    if (!body.success) return body.response

    const rl = await checkRateLimit({ prefix: 'payment_feeds:fetch', identifier: companyId, ...RATE_LIMIT_FETCH })
    if (!rl.ok) return rl.response!

    const outcome = await fetchPaymentFeedsNow({ supabase, companyId, userId: user.id, log }, body.data, {
      deadlineMs: startedAt + TIME_BUDGET_MS,
    })
    if (!outcome.ok) return sessionFailureResponse(outcome, log, requestId)
    if (outcome.dryRun) throw new Error('unreachable: no dry run on the dashboard')
    return NextResponse.json({ data: outcome.data })
  },
  { requireWrite: true },
)
