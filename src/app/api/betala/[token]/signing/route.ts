import { NextResponse } from 'next/server'
import { z } from 'zod'
import { validateBody } from '@/lib/api/validate'
import { resolveRequestAppOrigin } from '@/lib/domains/trusted-app-origin'
import { sessionFailureResponse } from '@/lib/operations/session'
import { startPaymentSigning, startSecondSignature } from '@/lib/payments/orders/signing'
import { typedPersonalNumber, withSigningLinkToken } from '@/lib/payments/orders/signing-link-route'
import { answerLinkPoll, answerLinkRestart, linkSigningNote, linkSigningToContinue } from '@/lib/payments/orders/signing-link-signing'
import { loadSigningLinkBasket } from '@/lib/payments/orders/signing-links'

// One bank call per payment (up to 100), a basket and BankID, as the session
// route: a function cut off mid-signing leaves its orders in payment with an
// unknown outcome, never failed (lib/payments/orders/signing.ts).
export const maxDuration = 300

/**
 * The session route's body without the orders: the link names them. The
 * personnummer is required (the firmatecknare has nothing on file, and the
 * sender's number must never name their BankID).
 */
const StartSchema = z.object({
  /** BankID in our screen (same_device, qr) or on the bank's own page (redirect); a bank that signs only there gets redirect whatever is asked. */
  method: z.enum(['same_device', 'qr', 'redirect']),
  personal_number: z.string().max(20).nullish(),
  /** Nordea Corporate Netbank: the signer's own logon id, when they use it. Sent with a Nordea signing only, never stored. */
  psu_authoriser_id: z.string().max(100).nullish(),
})

/**
 * POST /api/betala/:token/signing: send the link's payments to the bank and
 * start BankID for the firmatecknare, through the same startPaymentSigning as
 * POST /api/payments/signing, acting as the sender for the company of the
 * link. Refused with PAYMENT_SIGNING_LINK_ORDERS_CHANGED when any order left
 * 'approved' another way since the link was made: nothing is signed then.
 * When it was a press on this link that moved them, the next press continues
 * that signing and never starts a second one: an open BankID is followed, as
 * the poll does it, and payments waiting at the bank without one get BankID
 * again, as the restart does it. A link that asks for the second signature
 * (state second_signature) starts the other signatory's BankID on its signing
 * instead (startSecondSignature). A bank that signs on its own page sends the
 * browser back to this link.
 */
export const POST = withSigningLinkToken<{ token: string }>('payment_signing.start', { stage: 'open' }, async (request, ctx) => {
  const { link, service, op, log, requestId, signer, signerRequired, returnPath } = ctx
  const validation = await validateBody(request, StartSchema)
  if (!validation.success) return validation.response
  const personalNumber = typedPersonalNumber(validation.data.personal_number)
  if (!personalNumber) return signerRequired()
  const basket = await loadSigningLinkBasket(service, link)
  if (basket.state === 'second_signature' && link.batch_id) {
    const second = await startSecondSignature(op, {
      batchId: link.batch_id,
      method: validation.data.method,
      signer: signer(personalNumber, validation.data.psu_authoriser_id),
      returnOrigin: await resolveRequestAppOrigin(request, { onLookupFailure: 'canonical' }),
      returnPath,
      linkOrderIds: link.order_ids,
    })
    if (!second.ok) return sessionFailureResponse(second, log, requestId)
    if (second.dryRun) return NextResponse.json({ data: second.preview })
    return NextResponse.json({ data: second.data })
  }
  const own = linkSigningToContinue(basket)
  if (own) {
    const typed = signer(personalNumber, validation.data.psu_authoriser_id)
    return own.status === 'created'
      ? answerLinkRestart(request, ctx, own.id, { method: validation.data.method, signer: typed })
      : answerLinkPoll(ctx, own.id, typed, true)
  }
  if (basket.state !== 'ready') {
    return sessionFailureResponse({ ok: false, code: 'PAYMENT_SIGNING_LINK_ORDERS_CHANGED', details: { state: basket.state } }, log, requestId)
  }
  const note = linkSigningNote(ctx)
  const outcome = await startPaymentSigning(op, {
    orderIds: link.order_ids,
    method: validation.data.method,
    signer: signer(personalNumber, validation.data.psu_authoriser_id),
    returnOrigin: await resolveRequestAppOrigin(request, { onLookupFailure: 'canonical' }),
    returnPath,
    // The signing is the link's as soon as the payments are in it, before the
    // bank answers: a press or a reload meanwhile, or after a start the bank
    // refused, continues it instead of reading as payments changed elsewhere.
    onClaimed: note,
  })
  if (!outcome.ok) {
    await note()
    return sessionFailureResponse(outcome, log, requestId)
  }
  if (outcome.dryRun) return NextResponse.json({ data: outcome.preview })
  await note(outcome.data.batch_id)
  return NextResponse.json({ data: outcome.data })
})
