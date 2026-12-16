import { NextResponse } from 'next/server'
import { z } from 'zod'
import { withRouteContext } from '@/lib/api/with-route-context'
import { validateBody } from '@/lib/api/validate'
import { sessionFailureResponse } from '@/lib/operations/session'
import { requestMoreBankPayments } from '@/lib/payments/allowance'
import { createServiceClient } from '@/lib/supabase/server'

const RequestSchema = z.object({
  /** Payments a month the company needs: asked when the request waits for an operator, left out when the charge opens. */
  monthly_payments_wanted: z.number().int().min(1).max(10000).nullish(),
  message: z.string().max(2000).nullish(),
})

/**
 * POST /api/payments/allowance-requests: Fler betalningar. A company with a
 * payer opens the charge for payments above what is included at once (the
 * dialog stated the price; opened: true, with the month's usage after it).
 * A byrå's client asks the byrå that pays for it.
 * Otherwise the request is stored and support is mailed with the company,
 * the requester, this month's usage and what is asked for, and an operator
 * answers (opened: false). 201 with the request id; 409
 * BANK_PAYMENTS_ALLOWANCE_REQUEST_OPEN while an unanswered request from the
 * company is younger than a day, 429 RATE_LIMITED when the charge has been
 * turned on many times in a day. Cookie session only: no agent opens a charge.
 */
export const POST = withRouteContext(
  'payments.allowance_request',
  async (request, { companyId, user, log, requestId }) => {
    const validation = await validateBody(request, RequestSchema)
    if (!validation.success) return validation.response
    const message = validation.data.message?.trim() || null
    // The table has no browser-session write: the request is the server's to store.
    const outcome = await requestMoreBankPayments(
      createServiceClient(),
      { companyId, userId: user.id, email: user.email ?? null, log },
      { monthlyPaymentsWanted: validation.data.monthly_payments_wanted ?? null, message },
    )
    if (!outcome.ok) return sessionFailureResponse(outcome, log, requestId)
    if (outcome.dryRun) return NextResponse.json({ data: outcome.preview })
    return NextResponse.json({ data: outcome.data }, { status: 201 })
  },
  { requireWrite: true },
)
