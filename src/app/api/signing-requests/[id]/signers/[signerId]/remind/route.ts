import { NextResponse } from 'next/server'
import { z } from 'zod'
import { withRouteContext } from '@/lib/api/with-route-context'
import { isUuid } from '@/lib/invariants/uuid'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { sessionFailureResponse } from '@/lib/operations/session'
import { remindSigner } from '@/lib/signing/requests'

const RemindBody = z.object({ revoke_earlier_links: z.boolean().optional() }).strict()

/**
 * POST /api/signing-requests/:id/signers/:signerId/remind: mail a pending
 * signer again (once a day at most). The reminder carries a new link and the
 * one the signer already has keeps working; with { revoke_earlier_links:
 * true } (Ny länk) every earlier link stops working instead, at once. The
 * answer carries the new link only when no mail went out. An empty body is a
 * plain reminder.
 */
export const POST = withRouteContext<{ params: Promise<{ id: string; signerId: string }> }>(
  'signing_requests.remind',
  async (request, { supabase, companyId, user, log, requestId }, { params }) => {
    const { id, signerId } = await params
    if (!isUuid(id) || !isUuid(signerId)) return errorResponseFromCode('SIGNING_SIGNER_NOT_FOUND', log, { requestId })
    const text = await request.text().catch(() => '')
    let raw: unknown = {}
    try {
      raw = text.trim() ? JSON.parse(text) : {}
    } catch {
      // Not JSON: the caller gets the 400 that says so, and the envelope is logged by errorResponseFromCode.
      return errorResponseFromCode('VALIDATION_ERROR', log, { requestId, details: { reason: 'invalid json' } })
    }
    const body = RemindBody.safeParse(raw)
    if (!body.success) return errorResponseFromCode('VALIDATION_ERROR', log, { requestId, details: { field: 'revoke_earlier_links' } })
    const revokeEarlier = body.data.revoke_earlier_links === true
    const outcome = await remindSigner({ supabase, companyId, userId: user.id, log }, { signingRequestId: id, signerId, ...(revokeEarlier ? { revokeEarlier } : {}) })
    if (!outcome.ok) return sessionFailureResponse(outcome, log, requestId)
    if (outcome.dryRun) return NextResponse.json({ data: outcome.preview })
    return NextResponse.json({ data: outcome.data })
  },
  { requireWrite: true },
)
