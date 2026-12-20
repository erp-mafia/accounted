import { after, NextResponse } from 'next/server'
import { z } from 'zod'
import { privateNoStore } from '@/lib/api/private-no-store'
import { answerBringsRegisterRead, readRegistersForLink } from '@/lib/clients/connect-link/register-read'
import { withClientLink } from '@/lib/clients/connect-link/route'
import { answerPep } from '@/lib/clients/connect-link/sitting'
import { buildClientLinkView } from '@/lib/clients/connect-link/view'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'

/** A no, or a yes with which post (in the person's own words). */
const AnswerSchema = z
  .object({
    pep: z.boolean(),
    note: z.string().trim().max(500).nullish(),
  })
  .refine((body) => !body.pep || (body.note ?? '').length > 0, { message: 'Say which post when the answer is yes', path: ['note'] })

/**
 * POST /api/anslut/:token/answer: the person's answer to the byrå's question
 * about a politically exposed position. Stored on the person's identity, read
 * by the byrå for its kundkännedom, never by the client company's own users.
 * A firmatecknare's first answer also has Bolagsverket's registers read for
 * that kundkännedom, after the page has its answer.
 */
export const POST = withClientLink<{ token: string }>('client_link.answer', { sitting: 'required' }, async (request, ctx) => {
  const parsed = AnswerSchema.safeParse(await request.json().catch(() => null))
  if (!parsed.success) {
    return errorResponseFromCode('VALIDATION_ERROR', ctx.log, {
      requestId: ctx.requestId,
      details: { fields: parsed.error.issues.map((issue) => issue.path.join('.')) },
    })
  }
  if (!ctx.link.steps.includes('kyc')) return errorResponseFromCode('CLIENT_LINK_STEP_UNAVAILABLE', ctx.log, { requestId: ctx.requestId })
  const firstAnswer = ctx.identity!.answered_at === null
  const identity = await answerPep(ctx.service, ctx.identity!.id, { pep: parsed.data.pep, note: parsed.data.pep ? (parsed.data.note ?? null) : null })
  if (firstAnswer && answerBringsRegisterRead(ctx.link, identity)) after(() => readRegistersForLink(ctx.service, ctx.link, ctx.log))
  const view = await buildClientLinkView(ctx.service, ctx.link, identity, ctx.log)
  return privateNoStore(NextResponse.json({ data: view }))
})
