import { NextResponse } from 'next/server'
import { z } from 'zod'
import { requireAuth } from '@/lib/auth/require-auth'
import { validateBody } from '@/lib/api/validate'
import { getByraMembership } from '@/lib/clients/fetch-client-overview'
import { managesByra } from '@/lib/byra/access-model'
import { listTakeInCandidates, requestTakeIn, TAKE_IN_DECLINE_PAUSE_DAYS } from '@/lib/clients/take-in'
import { sendTakeInRequestMail } from '@/lib/email/send-take-in-request'
import { errorResponse, errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { createLogger } from '@/lib/logger'
import { createServiceClient } from '@/lib/supabase/server'

const log = createLogger('api/clients/take-in')

const TakeInSchema = z.object({
  company_id: z.string().uuid(),
})

/**
 * Ta in befintligt bolag: a byrå asks a company's owner to move the company
 * into the byrå's client list (lib/clients/take-in.ts).
 *
 *   GET   the companies the caller can ask about: those they belong to that
 *         are no byrå's clients, each with whether this byrå already asked
 *   POST  `{ company_id }` asks, and mails the company's owners; asking again
 *         while the ask is open changes nothing and mails nobody. A company
 *         the caller owns moves at once (`moved: true`): nobody else could
 *         answer the ask, so nobody is mailed
 *
 * requireAuth() directly (the sanctioned withRouteContext opt-out, MFA still
 * enforced): the byrå cockpit has no active-company context. The byrå's
 * owners and admins ask, the same people who create client companies.
 */
export async function GET() {
  const requestId = `req_${crypto.randomUUID()}`
  try {
    const gate = await byraManager(requestId)
    if ('response' in gate) return gate.response
    const candidates = await listTakeInCandidates(createServiceClient(), { userId: gate.userId, teamId: gate.teamId })
    return NextResponse.json({ data: { companies: candidates } })
  } catch (error) {
    return errorResponse(error, log, { requestId })
  }
}

export async function POST(request: Request) {
  const requestId = `req_${crypto.randomUUID()}`
  try {
    const gate = await byraManager(requestId)
    if ('response' in gate) return gate.response

    const validation = await validateBody(request, TakeInSchema)
    if (!validation.success) return validation.response
    const companyId = validation.data.company_id

    const service = createServiceClient()
    const result = await requestTakeIn(service, { userId: gate.userId, teamId: gate.teamId, companyId })
    if (!result.ok) {
      if (result.reason === 'declined') {
        return errorResponseFromCode('CONFLICT', log, {
          requestId,
          messageSv: `Ägaren har tackat nej. Det går att fråga igen ${TAKE_IN_DECLINE_PAUSE_DAYS} dagar efter svaret.`,
          messageEn: `The owner said no. You can ask again ${TAKE_IN_DECLINE_PAUSE_DAYS} days after the answer.`,
        })
      }
      if (result.reason === 'refused') {
        return errorResponseFromCode('CONFLICT', log, {
          requestId,
          messageSv: 'Bolaget kunde inte flyttas in. Det har ändrats sedan listan hämtades: ladda om och försök igen.',
          messageEn: 'The company could not be moved in. It changed after the list was loaded: reload and try again.',
        })
      }
      if (result.reason === 'pending_elsewhere') {
        return errorResponseFromCode('CONFLICT', log, {
          requestId,
          messageSv: 'En annan byrå har redan frågat ägaren om bolaget. Det går att fråga när ägaren har svarat.',
          messageEn: 'Another byrå has already asked the owner about this company. You can ask once the owner has answered.',
        })
      }
      return errorResponseFromCode('NOT_FOUND', log, {
        requestId,
        messageSv: 'Bolaget finns inte bland de bolag du kan ta in.',
        messageEn: 'The company is not among the companies you can take in.',
      })
    }

    const emailSent = result.created
      ? (await sendTakeInRequestMail(service, {
          companyId,
          companyName: result.candidate.name,
          byraName: gate.teamName,
          requesterId: gate.userId,
          log,
        })).emailSent
      : false
    return NextResponse.json({ data: { company: result.candidate, created: result.created, moved: result.moved, email_sent: emailSent } })
  } catch (error) {
    return errorResponse(error, log, { requestId })
  }
}

async function byraManager(
  requestId: string,
): Promise<{ userId: string; teamId: string; teamName: string } | { response: Response }> {
  const auth = await requireAuth()
  if (auth.error) return { response: auth.error }
  const membership = await getByraMembership(auth.supabase, auth.user.id)
  if (!membership || !managesByra(membership.teamRole)) {
    return {
      response: errorResponseFromCode('FORBIDDEN', log, {
        requestId,
        messageSv: 'Endast byråns ägare och administratörer kan lägga till bolag.',
        messageEn: "Only the byrå's owners and admins can take in companies.",
      }),
    }
  }
  return { userId: auth.user.id, teamId: membership.teamId, teamName: membership.teamName }
}
