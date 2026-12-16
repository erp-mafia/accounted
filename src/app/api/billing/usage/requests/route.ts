import { NextResponse } from 'next/server'
import { z } from 'zod'
import { withRouteContext } from '@/lib/api/with-route-context'
import { validateBody } from '@/lib/api/validate'
import { getCompanyRole } from '@/lib/auth/require-write'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { sessionFailureResponse } from '@/lib/operations/session'
import { createServiceClient } from '@/lib/supabase/server'
import { isPricedKind, USAGE_GATED_KINDS, USAGE_KINDS } from '@/lib/usage/kinds'
import { requestMoreUsage } from '@/lib/usage/requests'

const RequestSchema = z.object({
  kind: z.enum(USAGE_KINDS),
  message: z.string().max(2000).nullish(),
  /** The unit price the screen stated, whole öre: sent by the press that opens the charge, left out by one that asks. */
  unit_price_ore: z.number().int().min(0).nullish(),
})

/**
 * POST /api/billing/usage/requests { kind, unit_price_ore?, message? }: more
 * of a priced service than what is included. An owner or an admin on the
 * side that pays (lib/usage/openers.ts) opens the charge at once, at the unit price the
 * screen stated (opened: true); a charge open already answers the same with
 * nothing written (200). A stated price that is not the company's price
 * today opens nothing: 400 VALIDATION_ERROR with details.reason
 * price_changed and today's details.unit_price_ore, for the screen to state
 * and the person to accept. Any other member who may record, a company
 * without a payer and a press without a price ask instead: the request is
 * stored and the people who decide are mailed, or support (opened: false,
 * asked says which; lib/usage/requests.ts). 201 with the request id; 409 USAGE_REQUEST_OPEN
 * while an unanswered request for the kind is younger than a day. A kind
 * with no price to open answers 400, and a charge turned on many times in a
 * day answers 429 RATE_LIMITED. Bank payments open through
 * POST /api/payments/allowance-requests instead. Cookie session only: no
 * agent opens a charge.
 */
export const POST = withRouteContext(
  'billing.usage.request',
  async (request, { supabase, companyId, user, role, log, requestId }) => {
    const validation = await validateBody(request, RequestSchema, { log, operation: 'billing.usage.request' })
    if (!validation.success) return validation.response
    const { kind } = validation.data
    if (kind === 'bank_payment' || !USAGE_GATED_KINDS.has(kind) || !isPricedKind(kind)) {
      return errorResponseFromCode('VALIDATION_ERROR', log, { requestId, details: { field: 'kind', reason: 'not_requestable' } })
    }
    // Who accepts a price for the company is the service's rule (owner or admin); the door says who pressed.
    const resolved = await getCompanyRole(supabase, user.id, { companyId, role })
    if (!resolved.ok) return resolved.response
    const message = validation.data.message?.trim() || null
    // The tables have no browser-session write: the request and the charge are the server's to store.
    const outcome = await requestMoreUsage(
      createServiceClient(),
      { companyId, userId: user.id, email: user.email ?? null, log, role: resolved.role },
      { kind, message, unitPriceOre: validation.data.unit_price_ore ?? null },
    )
    if (!outcome.ok) return sessionFailureResponse(outcome, log, requestId)
    if (outcome.dryRun) return NextResponse.json({ data: outcome.preview })
    return NextResponse.json({ data: outcome.data }, { status: outcome.created ? 201 : 200 })
  },
  { requireWrite: true },
)
