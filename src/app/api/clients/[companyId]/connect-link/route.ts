import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { SupabaseClient } from '@supabase/supabase-js'
import { validateBody } from '@/lib/api/validate'
import { isMissingTableError } from '@/lib/bookkeeping/business-event-link'
import { loadClientLinkDialog, SendClientLinkSchema, sendClientLink, type ClientLinkScope } from '@/lib/clients/connect-link/send'
import { requireByraMember } from '@/lib/clients/byra-route'
import { isLiveClientOf } from '@/lib/clients/live-client'
import { errorResponse, errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { createLogger, type Logger } from '@/lib/logger'
import { createServiceClient } from '@/lib/supabase/server'

const log = createLogger('api/clients/connect-link')

type RouteContext = { params: Promise<{ companyId: string }> }

/**
 * GET /api/clients/:companyId/connect-link: what the Skicka länk dialog shows
 * for one client: each thing a link can ask for and where the company stands
 * on it, what a new link asks for by default, the latest link and the address
 * it went to.
 *
 * POST /api/clients/:companyId/connect-link: send the client's representative
 * a link (/anslut/<token>) that connects the company without an account:
 * BankID once, the byrå's PEP question, then the bank, Skatteverket and Kivra
 * (the bank and Kivra only from a company owner or admin, as the app's own
 * doors require).
 * Body `{ email, steps?, note? }`; steps left out = what the company still
 * needs. A newer link ends the earlier ones. Answers 201 with the URL (to copy
 * when the mail did not go out), its expiry and whether the mail went.
 *
 * Uses requireAuth() directly (the sanctioned withRouteContext opt-out of the
 * byrå routes, MFA still enforced): the byrå cockpit has no active-company
 * context. The caller must be in a byrå team and the company one of its live
 * clients (404 otherwise); the table's RLS and guard check the caller reaches
 * the client for writing.
 */
export async function GET(_request: Request, context: RouteContext) {
  return run(context, async (supabase, scope) => NextResponse.json({ data: await loadClientLinkDialog(supabase, createServiceClient(), scope) }))
}

export async function POST(request: Request, context: RouteContext) {
  return run(context, async (supabase, scope, requestId, routeLog) => {
    const validation = await validateBody(request, SendClientLinkSchema)
    if (!validation.success) return validation.response
    const outcome = await sendClientLink(supabase, createServiceClient(), scope, validation.data, routeLog)
    if (!outcome.ok) return errorResponseFromCode(outcome.code, routeLog, { requestId, details: outcome.details })
    return NextResponse.json({ data: outcome.data }, { status: 201 })
  })
}

async function run(
  context: RouteContext,
  handler: (supabase: SupabaseClient, scope: ClientLinkScope, requestId: string, routeLog: Logger) => Promise<Response>,
): Promise<Response> {
  const requestId = `req_${crypto.randomUUID()}`
  try {
    const member = await requireByraMember(log, requestId, {
      messageSv: 'Länken till kunden skickas från byråns team.',
      messageEn: "The link to the client is sent from an accounting firm's team.",
    })
    if (!member.ok) return member.response
    const { supabase, membership, userId } = member

    const { companyId } = await context.params
    const client = z.string().uuid().safeParse(companyId).success && (await isLiveClientOf(supabase, membership.teamId, companyId))
    if (!client) return errorResponseFromCode('NOT_FOUND', log, { requestId })

    return await handler(supabase, { teamId: membership.teamId, companyId, userId }, requestId, log.child({ companyId }))
  } catch (error) {
    // The code shipped before its migration: the table is not there yet.
    if (isMissingTableError(error as { code?: string })) {
      return errorResponseFromCode('TRANSIENT_ERROR', log, {
        requestId,
        reason: 'client_connect_links missing',
        messageSv: 'Länken till kunden är inte på plats ännu. Försök igen om en stund.',
        messageEn: 'The link to the client is not available yet. Try again in a moment.',
      })
    }
    return errorResponse(error, log, { requestId })
  }
}
