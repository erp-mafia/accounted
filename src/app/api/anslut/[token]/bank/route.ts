import { NextResponse } from 'next/server'
import { z } from 'zod'
import { privateNoStore } from '@/lib/api/private-no-store'
import { withClientLink } from '@/lib/clients/connect-link/route'
import { startBankStep } from '@/lib/clients/connect-link/step-actions'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'

/** The bank the person chose on the link's tiles, by BIC; no body (or no bic) opens the bank list. */
const BankChoiceSchema = z
  .object({ bic: z.string().regex(/^[A-Z0-9]{8}([A-Z0-9]{3})?$/).nullish() })
  .nullish()

/**
 * POST /api/anslut/:token/bank: the bank step. Answers the URL of a fresh
 * signatory link (/koppla/<token>) for the company, made in the name of the
 * person who sent the client link; the page sends the person through it and
 * they come back here when the accounts are chosen. With a chosen bank the
 * flow there opens at that bank's BankID.
 */
export const POST = withClientLink<{ token: string }>('client_link.bank', { sitting: 'required' }, async (request, ctx) => {
  // No body (the bank list) reads as no choice.
  const parsed = BankChoiceSchema.safeParse(await request.json().catch(() => null))
  if (!parsed.success) {
    return errorResponseFromCode('VALIDATION_ERROR', ctx.log, {
      requestId: ctx.requestId,
      details: { fields: parsed.error.issues.map((issue) => issue.path.join('.')) },
    })
  }
  const outcome = await startBankStep(
    { service: ctx.service, link: ctx.link, identity: ctx.identity!, log: ctx.log },
    { bic: parsed.data?.bic ?? null },
  )
  if (!outcome.ok) return errorResponseFromCode(outcome.code, ctx.log, { requestId: ctx.requestId })
  return privateNoStore(NextResponse.json({ data: outcome.data }))
})
