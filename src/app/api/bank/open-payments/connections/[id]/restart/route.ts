import { NextResponse } from 'next/server'
import { z } from 'zod'
import { withRouteContext } from '@/lib/api/with-route-context'
import { returnOriginFor } from '@/lib/bank-feed/request-return'
import { BANK_CONNECT_RETURN_SURFACES } from '@/lib/bank-feed/return-url'
import { restartBankFeedConsent } from '@/lib/bank-feed/service'
import { sessionFailureResponse } from '@/lib/operations/session'
import { signerFromRequest } from '@/lib/payments/orders/request-signer'

/** The body is optional: the row carries the method and the return page; a typed personnummer may come along. */
const RestartSchema = z.object({
  method: z.enum(['same_device', 'qr', 'redirect']).nullish(),
  personal_number: z.string().max(20).nullish(),
  /** Nordea Corporate Netbank: the signer's own logon id, when they use it. Sent with a Nordea signing only, never stored. */
  psu_authoriser_id: z.string().max(100).nullish(),
  return_to: z.enum(BANK_CONNECT_RETURN_SURFACES).nullish(),
})

async function readOptionalBody(request: Request): Promise<z.infer<typeof RestartSchema>> {
  const text = await request.text().catch(() => '')
  if (!text.trim()) return {}
  try {
    const parsed = RestartSchema.safeParse(JSON.parse(text))
    return parsed.success ? parsed.data : {}
  } catch {
    // A body that is not JSON reads as no body, as one the schema refuses
    // does: every field is optional, and without them the connection row's
    // own method and return page apply, as on a call with no body.
    return {}
  }
}

/**
 * POST /api/bank/open-payments/connections/:id/restart: a new BankID
 * authorisation for the pending consent (a new consent when the bank says
 * the first is over, or refuses to sign it again without a reason for the
 * person). Same answer shape as creating the connection. A
 * redirect attempt comes back to the page it was started from (kept on the
 * row), on the origin this request came to.
 */
export const POST = withRouteContext<{ params: Promise<{ id: string }> }>(
  'bank_feed.restart',
  async (request, { supabase, companyId, user, log, requestId }, { params }) => {
    const { id } = await params
    const body = await readOptionalBody(request)
    const outcome = await restartBankFeedConsent(
      { supabase, companyId, userId: user.id, log },
      {
        connectionId: id,
        method: body.method ?? null,
        returnTo: body.return_to ?? null,
        returnOrigin: await returnOriginFor(request),
        signer: signerFromRequest(request, body.personal_number, body.psu_authoriser_id),
      },
    )
    if (!outcome.ok) return sessionFailureResponse(outcome, log, requestId)
    if (outcome.dryRun) return NextResponse.json({ data: outcome.preview })
    return NextResponse.json({ data: outcome.data })
  },
  { requireWrite: true },
)
