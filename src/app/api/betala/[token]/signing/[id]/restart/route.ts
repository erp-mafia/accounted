import { z } from 'zod'
import { validateBody } from '@/lib/api/validate'
import { isUuid } from '@/lib/invariants/uuid'
import { sessionFailureResponse } from '@/lib/operations/session'
import { typedPersonalNumber, withSigningLinkToken } from '@/lib/payments/orders/signing-link-route'
import { answerLinkRestart } from '@/lib/payments/orders/signing-link-signing'
import { signingBelongsToLink } from '@/lib/payments/orders/signing-links'

// One bank call per payment (up to 100), a basket and BankID, as the session route.
export const maxDuration = 300

const RestartSchema = z.object({
  method: z.enum(['same_device', 'qr', 'redirect']),
  personal_number: z.string().max(20).nullish(),
  /** Nordea Corporate Netbank: the signer's own logon id, when they use it. Sent with a Nordea signing only, never stored. */
  psu_authoriser_id: z.string().max(100).nullish(),
})

/**
 * POST /api/betala/:token/signing/:id/restart: BankID again on a signing of
 * the link whose payments wait unsigned at the bank, through the same
 * restartPaymentSigning as the session restart (which re-reads each payment
 * at the bank and re-checks every invoice under lock). Only the link's own
 * signing; the typed personnummer is required (answerLinkRestart).
 */
export const POST = withSigningLinkToken<{ token: string; id: string }>('payment_signing.restart', { stage: 'open' }, async (request, ctx, { id }) => {
  const { link, service, log, requestId, signer, signerRequired } = ctx
  if (!isUuid(id) || !(await signingBelongsToLink(service, link, id))) return sessionFailureResponse({ ok: false, code: 'NOT_FOUND' }, log, requestId)
  const validation = await validateBody(request, RestartSchema)
  if (!validation.success) return validation.response
  const personalNumber = typedPersonalNumber(validation.data.personal_number)
  if (!personalNumber) return signerRequired()
  return answerLinkRestart(request, ctx, id, { method: validation.data.method, signer: signer(personalNumber, validation.data.psu_authoriser_id) })
})
