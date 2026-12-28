/**
 * A payment signing link's own signing, as the link's routes answer it: where
 * its BankID stands (answerLinkPoll), and BankID on it once more
 * (answerLinkRestart). The poll route and the restart route answer with these,
 * and so does the start route once a press on the link moved the payments into
 * a signing: the answer to that press may never have reached the screen, and
 * the next press gets the same signing, never a second one over the same
 * payments.
 */

import { NextResponse } from 'next/server'
import { resolveRequestAppOrigin } from '@/lib/domains/trusted-app-origin'
import type { Logger } from '@/lib/logger'
import { sessionFailureResponse } from '@/lib/operations/session'
import type { OperationOutcome } from '@/lib/operations/types'
import type { SignerInput } from './party'
import { pollPaymentSigning, restartPaymentSigning, type SigningMethod } from './signing'
import type { SigningLinkRouteContext } from './signing-link-route'
import { consumePaymentSigningLink, loadSigningLinkBasket, recordSigningLinkBatch, signingLinkDone } from './signing-links'

/**
 * The signing a press on the link goes on with: the link's own, while every
 * payment is still in it, or past it. Null when there is none to go on with
 * (nothing started yet, or a payment changed another way).
 */
export function linkSigningToContinue({ state, batch }: Pick<Awaited<ReturnType<typeof loadSigningLinkBasket>>, 'state' | 'batch'>) {
  return state === 'in_signing' || state === 'done' ? batch : null
}

/**
 * Notes on the link which signing its payments are in: as soon as they are
 * claimed, before the bank is asked for anything, and again once the bank has
 * answered, should that note have been lost. After a refusal, which names no
 * signing, it is the one that was claimed: without the note the next press
 * would read the payments as changed elsewhere. Answers which signing it is.
 */
export function linkSigningNote({ link, service, log }: SigningLinkRouteContext): (batchId?: string) => Promise<string | null> {
  let claimed = link.batch_id
  let noted = link.batch_id
  return async (batchId) => {
    claimed = batchId ?? claimed
    if (claimed === null || claimed === noted) return claimed
    try {
      await recordSigningLinkBatch(service, link.id, claimed)
      noted = claimed
    } catch (error) {
      log.warn('payment signing link batch not recorded', { message: error instanceof Error ? error.message : String(error) })
    }
    return claimed
  }
}

/**
 * The refusals whose way out is on Betalningar, by the link's own code for
 * them: the signer has no login, so it sends them to the person who has.
 */
const LINK_CODES: Readonly<Record<string, string>> = {
  PAYMENT_SIGNING_NOT_REPEATABLE: 'PAYMENT_SIGNING_LINK_NOT_REPEATABLE',
  PAYMENT_NOT_FOUND_AT_BANK: 'PAYMENT_SIGNING_LINK_NOT_FOUND_AT_BANK',
  SAME_PAYMENT_NOT_FOUND_AT_BANK: 'PAYMENT_SIGNING_LINK_NOT_FOUND_AT_BANK',
}

/** A refused signing as the link's page is answered it: a sentence of the refusal's own speaks to a person on Betalningar, so a code of the link's own leaves it out. */
export function linkFailureResponse(outcome: Extract<OperationOutcome<unknown>, { ok: false }>, log: Logger, requestId: string): NextResponse {
  const code = LINK_CODES[outcome.code]
  return sessionFailureResponse(code ? { ok: false, code, details: outcome.details, error: outcome.error } : outcome, log, requestId)
}

/**
 * Where the link's BankID stands, asked with the typed signer: for a screen
 * that shows it, or for a press that picks it up (pollPaymentSigning). A
 * finalised signing consumes the link (signingLinkDone: a failed second
 * signature leaves it open for another try).
 */
export async function answerLinkPoll({ link, service, op, log, requestId }: SigningLinkRouteContext, batchId: string, signer: SignerInput, pickedUp?: boolean): Promise<NextResponse> {
  const outcome = await pollPaymentSigning(op, { batchId, signer, pickedUp })
  if (!outcome.ok) return linkFailureResponse(outcome, log, requestId)
  if (outcome.dryRun) return NextResponse.json({ data: outcome.preview })
  if (!link.consumed_at && signingLinkDone(outcome.data)) {
    await consumePaymentSigningLink(service, link.id).catch((error) =>
      log.error('payment signing link not consumed after its signing finalised', error instanceof Error ? error : new Error(String(error))),
    )
  }
  return NextResponse.json({ data: outcome.data })
}

/**
 * BankID again on a signing of the link whose payments wait unsigned at the
 * bank: on all of the link's payments, as the first press, or on none when the
 * bank has let one of them go or its invoice was paid meanwhile
 * (PAYMENT_SIGNING_LINK_ORDERS_CHANGED). The payments may move to a new
 * signing: the link follows them. A payment that cannot be signed again is
 * answered for the signer here, who has no Betalningar to cancel it on
 * (linkFailureResponse). When the start this press came after
 * has opened its BankID meanwhile, or got it signed, nothing is left to start:
 * the press gets where that signing stands.
 */
export async function answerLinkRestart(
  request: Request,
  ctx: SigningLinkRouteContext,
  batchId: string,
  input: { method: SigningMethod; signer: SignerInput },
): Promise<NextResponse> {
  const { link, service, op, log, requestId, returnPath } = ctx
  const note = linkSigningNote(ctx)
  const outcome = await restartPaymentSigning(op, {
    batchId,
    method: input.method,
    signer: input.signer,
    returnOrigin: await resolveRequestAppOrigin(request, { onLookupFailure: 'canonical' }),
    returnPath,
    linkOrderIds: link.order_ids,
    onClaimed: note,
  })
  if (!outcome.ok) {
    const batch_id = await note()
    if (outcome.code === 'PAYMENT_SIGNING_NOT_ACTIVE' || outcome.code === 'PAYMENT_SIGNING_NOTHING_TO_SIGN') {
      const signing = linkSigningToContinue(await loadSigningLinkBasket(service, { ...link, batch_id }))
      if (signing && signing.status !== 'created') return answerLinkPoll(ctx, signing.id, input.signer, true)
    }
    return linkFailureResponse(outcome, log, requestId)
  }
  if (outcome.dryRun) return NextResponse.json({ data: outcome.preview })
  await note(outcome.data.batch_id)
  return NextResponse.json({ data: outcome.data })
}
