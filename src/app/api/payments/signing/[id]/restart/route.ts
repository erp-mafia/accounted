import { NextResponse } from 'next/server'
import { z } from 'zod'
import { withRouteContext } from '@/lib/api/with-route-context'
import { bankBrowserOriginAllowed } from '@/lib/bank-browser/client'
import { validateBody } from '@/lib/api/validate'
import { resolveRequestAppOrigin } from '@/lib/domains/trusted-app-origin'
import { sessionFailureResponse } from '@/lib/operations/session'
import { signerFromRequest } from '@/lib/payments/orders/request-signer'
import { restartPaymentSigning } from '@/lib/payments/orders/signing'

// One bank call per payment (up to 100), a basket and BankID: set the limit
// explicitly. A function cut off mid-signing leaves its orders in payment with
// an unknown outcome, never failed (lib/payments/orders/signing.ts).
export const maxDuration = 300

const RestartSchema = z.object({
  /** BankID in our screen (same_device, qr) or on the bank's own page (redirect); a bank that signs only there gets redirect whatever is asked. */
  method: z.enum(['same_device', 'qr', 'redirect']),
  northmill_session_id: z.uuid().optional(),
  northmill_digest: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  northmill_digests: z.record(z.uuid(), z.string().regex(/^[0-9a-f]{64}$/)).optional(),
  personal_number: z.string().max(20).nullish(),
  /** Nordea Corporate Netbank: the signer's own logon id, when they use it. Sent with a Nordea signing only, never stored. */
  psu_authoriser_id: z.string().max(100).nullish(),
})

/** POST /api/payments/signing/:id/restart: start BankID again on a signing whose payments wait unsigned at the bank. */
export const POST = withRouteContext<{ params: Promise<{ id: string }> }>(
  'payment_signing.restart',
  async (request, { supabase, companyId, user, log, requestId }, { params }) => {
    const { id } = await params
    const validation = await validateBody(request, RestartSchema)
    if (!validation.success) return validation.response
    if ((validation.data.northmill_session_id || validation.data.northmill_digest || validation.data.northmill_digests) && !bankBrowserOriginAllowed(request)) return Response.json({ error: 'ORIGIN_REFUSED' }, { status: 403 })
    const outcome = await restartPaymentSigning(
      { supabase, companyId, userId: user.id, log },
      {
        batchId: id,
        method: validation.data.method,
        signer: { ...signerFromRequest(request, validation.data.personal_number, validation.data.psu_authoriser_id),
          northmillSessionId: validation.data.northmill_session_id, northmillDigest: validation.data.northmill_digest,
          northmillDigests: validation.data.northmill_digests },
        returnOrigin: await resolveRequestAppOrigin(request, { onLookupFailure: 'canonical' }),
      },
    )
    if (!outcome.ok) return sessionFailureResponse(outcome, log, requestId)
    if (outcome.dryRun) return NextResponse.json({ data: outcome.preview })
    return NextResponse.json({ data: outcome.data })
  },
  { requireWrite: true },
)
