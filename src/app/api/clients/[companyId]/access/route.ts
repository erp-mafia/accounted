import { NextResponse } from 'next/server'
import { z } from 'zod'
import { validateBody } from '@/lib/api/validate'
import { activateByraPays, requestCompanyPays, stopByraPays } from '@/lib/byra-billing/actions'
import { requireByraManager } from '@/lib/byra-billing/route-gate'
import { resolveRequestAppOrigin } from '@/lib/domains/trusted-app-origin'
import { errorResponse, errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { isUuid } from '@/lib/invariants/uuid'
import { createLogger } from '@/lib/logger'
import { getStripe } from '@/lib/stripe/client'
import { createServiceClient } from '@/lib/supabase/server'
import { localeFromCookieHeader } from '@/i18n/config'
import { formatDateLong } from '@/lib/utils'

const log = createLogger('api/clients/access')

type RouteContext = { params: Promise<{ companyId: string }> }

const AccessSchema = z.object({
  /** byra: the byrå pays; company: the company is asked to pay itself (again: a reminder). */
  payer: z.enum(['byra', 'company']),
})

/**
 * Full access for one client company, chosen by its byrå (lib/byra-billing).
 *
 *   POST    `{ payer: 'byra' }`: the byrå pays. Answers `{ data: { kind:
 *           'activated' } }` when the byrå's subscription took the company, or
 *           `{ data: { kind: 'checkout', url } }` for the byrå's first company,
 *           whose card is entered in Stripe Checkout.
 *           `{ payer: 'company' }`: the company's own owners and admins are
 *           mailed to start its own subscription; again later, a reminder.
 *           Answers `{ data: { kind: 'requested', recipients } }`.
 *   DELETE  the byrå stops paying for the company. `{ data: { kind: 'stopped' } }`.
 *
 * The caller is an owner or admin of a byrå team (route-gate.ts) and the
 * company one of that team's clients (404 otherwise).
 */
export async function POST(request: Request, context: RouteContext) {
  const requestId = `req_${crypto.randomUUID()}`
  try {
    const gate = await requireByraManager(requestId, log, { choose: true })
    if ('response' in gate) return gate.response
    const { companyId } = await context.params
    if (!isUuid(companyId)) return notClient(requestId)

    const validation = await validateBody(request, AccessSchema)
    if (!validation.success) return validation.response
    const service = createServiceClient()

    if (validation.data.payer === 'byra') {
      const result = await activateByraPays(service, getStripe(), {
        teamId: gate.teamId,
        teamName: gate.teamName,
        companyId,
        userId: gate.userId,
        userEmail: gate.userEmail,
        appOrigin: await resolveRequestAppOrigin(request),
        locale: localeFromCookieHeader(request.headers.get('cookie')),
      })
      if (result.ok) {
        return NextResponse.json({ data: result.kind === 'checkout' ? { kind: 'checkout', url: result.url } : { kind: 'activated' } })
      }
      if (result.reason === 'not_client') return notClient(requestId)
      if (result.reason === 'agreement') return coveredByAgreement(requestId)
      if (result.reason === 'company_pays') return companyPaysItself(requestId)
      if (result.reason === 'busy') return busy(requestId)
      if (result.reason === 'payment_due') {
        return errorResponseFromCode('CONFLICT', log, {
          requestId,
          messageSv: 'Byråns senaste betalning har inte gått igenom. Byt kort under Betalning och försök igen.',
          messageEn: "The byrå's latest payment has not gone through. Change the card under Billing and try again.",
        })
      }
      return errorResponseFromCode('CONFLICT', log, {
        requestId,
        messageSv: 'Byrån kan inte betala för klientbolag här ännu.',
        messageEn: 'The byrå cannot pay for client companies here yet.',
      })
    }

    const result = await requestCompanyPays(service, {
      teamId: gate.teamId,
      teamName: gate.teamName,
      companyId,
      userId: gate.userId,
      log,
    })
    if (result.ok) return NextResponse.json({ data: { kind: 'requested', recipients: result.recipients } })
    switch (result.reason) {
      case 'not_client':
        return notClient(requestId)
      case 'agreement':
        return coveredByAgreement(requestId)
      case 'company_pays':
        return companyPaysItself(requestId)
      case 'already_byra':
        return errorResponseFromCode('CONFLICT', log, {
          requestId,
          messageSv: 'Byrån betalar redan för bolaget. Stäng av det under Betalning först.',
          messageEn: 'The byrå already pays for the company. Stop that under Billing first.',
        })
      case 'recently_requested':
        return errorResponseFromCode('RATE_LIMITED', log, {
          requestId,
          messageSv: `Bolaget fick ett mejl nyligen. Det går att påminna igen ${formatDateLong(result.nextAt)}.`,
          messageEn: `The company was mailed recently. You can remind it again on ${formatDateLong(result.nextAt, 'en')}.`,
          details: { next_at: result.nextAt },
        })
      case 'no_recipient':
        return errorResponseFromCode('CONFLICT', log, {
          requestId,
          messageSv: 'Bolaget har ingen egen ägare eller administratör att mejla. Bjud in kunden under Användare i bolaget först.',
          messageEn: 'The company has no owner or admin of its own to mail. Invite the client under Users in the company first.',
        })
      case 'mail_failed':
        return errorResponseFromCode('TRANSIENT_ERROR', log, {
          requestId,
          messageSv: 'Mejlet kunde inte skickas. Försök igen om en stund.',
          messageEn: 'The mail could not be sent. Try again shortly.',
        })
    }
  } catch (error) {
    return errorResponse(error, log, { requestId })
  }
}

export async function DELETE(_request: Request, context: RouteContext) {
  const requestId = `req_${crypto.randomUUID()}`
  try {
    const gate = await requireByraManager(requestId, log, { choose: false })
    if ('response' in gate) return gate.response
    const { companyId } = await context.params
    if (!isUuid(companyId)) return notClient(requestId)

    const result = await stopByraPays(createServiceClient(), getStripe(), { teamId: gate.teamId, companyId })
    if (!result.ok && result.reason === 'busy') return busy(requestId)
    if (!result.ok) {
      return errorResponseFromCode('NOT_FOUND', log, {
        requestId,
        messageSv: 'Byrån betalar inte för bolaget.',
        messageEn: 'The byrå does not pay for the company.',
      })
    }
    return NextResponse.json({ data: { kind: 'stopped' } })
  } catch (error) {
    return errorResponse(error, log, { requestId })
  }
}

function busy(requestId: string): Response {
  return errorResponseFromCode('CONFLICT', log, {
    requestId,
    messageSv: 'En annan ändring av byråns betalning pågår just nu. Försök igen om en stund.',
    messageEn: "Another change to the byrå's payment is under way. Try again shortly.",
  })
}

function companyPaysItself(requestId: string): Response {
  return errorResponseFromCode('CONFLICT', log, {
    requestId,
    messageSv: 'Bolaget betalar redan sitt eget abonnemang.',
    messageEn: 'The company already pays its own subscription.',
  })
}

function coveredByAgreement(requestId: string): Response {
  return errorResponseFromCode('CONFLICT', log, {
    requestId,
    messageSv: 'Byråns avtal täcker redan alla klientbolag.',
    messageEn: "The byrå's agreement already covers every client company.",
  })
}

function notClient(requestId: string): Response {
  return errorResponseFromCode('NOT_FOUND', log, {
    requestId,
    messageSv: 'Bolaget finns inte bland byråns klienter.',
    messageEn: "The company is not among the byrå's clients.",
  })
}
