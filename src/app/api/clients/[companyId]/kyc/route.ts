import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { SupabaseClient } from '@supabase/supabase-js'
import { requireAuth } from '@/lib/auth/require-auth'
import { validateBody } from '@/lib/api/validate'
import { isMissingTableError } from '@/lib/bookkeeping/business-event-link'
import { getByraMembership } from '@/lib/clients/fetch-client-overview'
import { KycCreateSchema, createClientKyc, loadClientKyc, type KycScope } from '@/lib/clients/kyc'
import { errorResponse, errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { createLogger } from '@/lib/logger'
import { createServiceClient } from '@/lib/supabase/server'

const log = createLogger('api/clients/kyc')

type RouteContext = { params: Promise<{ companyId: string }> }

/**
 * GET /api/clients/:companyId/kyc: the byrå's kundkännedom of one client
 * company, from Klienter. Answers `{ data: { records, beneficial_owners } }`:
 * every record of the team for the client, newest first (the first is in
 * force), and the company's latest beneficial owner assessment, which a new
 * record links to. It also answers for a former client, one that left the team
 * or that its owner deleted, to the team's owners and admins, from Tidigare
 * klienter: the records stay readable for five years after the relationship
 * ended (Lag 2017:630 5 kap. 3 §); can_write is false and beneficial_owners
 * null, as a former client takes no new record.
 *
 * POST /api/clients/:companyId/kyc: a new record, which supersedes the one in
 * force; the earlier stay. Body `{ risk_level: 'low' | 'normal' | 'high',
 * risk_reason, pep, pep_note?, purpose, identity_methods, identity_note? }`.
 * Answers 201 with the same shape as GET.
 *
 * Uses requireAuth() directly (the sanctioned withRouteContext opt-out of the
 * byrå routes, MFA still enforced): the byrå cockpit has no active-company
 * context. The caller must be a member of a byrå team and reach the company as
 * one of the team's live clients, or for GET as an owner or admin read a
 * record of the team about it (404 otherwise, so other companies' existence
 * does not leak). Everything runs on the caller's own session, so the table's
 * RLS (byra_task_clients, and byra_client_kyc_select_team_admin for a former
 * client) decides who reads and writes: never the client's own users outside
 * the byrå team (Lag 2017:630 4 kap. 9 §).
 */
export async function GET(_request: Request, context: RouteContext) {
  return run(context, { former: true }, async (supabase, scope, _requestId, former) =>
    NextResponse.json({ data: await loadClientKyc(supabase, createServiceClient(), scope, { former }) }),
  )
}

export async function POST(request: Request, context: RouteContext) {
  return run(context, { former: false }, async (supabase, scope, requestId) => {
    const validation = await validateBody(request, KycCreateSchema)
    if (!validation.success) return validation.response
    const result = await createClientKyc(supabase, scope, validation.data)
    if (!result.ok) {
      return errorResponseFromCode(result.code, log, { requestId, messageSv: result.messageSv, messageEn: result.messageEn })
    }
    return NextResponse.json({ data: await loadClientKyc(supabase, createServiceClient(), scope) }, { status: 201 })
  })
}

async function run(
  context: RouteContext,
  options: { former: boolean },
  /** `former`: the company is no longer a live client of the team, only read (GET). */
  handler: (supabase: SupabaseClient, scope: KycScope, requestId: string, former: boolean) => Promise<Response>,
): Promise<Response> {
  const requestId = `req_${crypto.randomUUID()}`
  try {
    const auth = await requireAuth()
    if (auth.error) return auth.error
    const { user, supabase } = auth

    const membership = await getByraMembership(supabase, user.id)
    if (!membership) {
      return errorResponseFromCode('FORBIDDEN', log, {
        requestId,
        messageSv: 'Kundkännedom finns för byråns team.',
        messageEn: "Customer due diligence is for an accounting firm's team.",
      })
    }

    const { companyId } = await context.params
    if (!z.string().uuid().safeParse(companyId).success) {
      return errorResponseFromCode('NOT_FOUND', log, { requestId })
    }
    const { data: client, error: clientError } = await supabase
      .from('companies')
      .select('id')
      .eq('id', companyId)
      .eq('team_id', membership.teamId)
      .is('archived_at', null)
      .maybeSingle()
    if (clientError) throw clientError
    if (!client) {
      // A former client: the team's owners and admins read its records, and
      // only those (byra_client_kyc_select_team_admin). The writable check in
      // loadClientKyc answers false, as the company is no live client.
      if (!options.former || (membership.role !== 'owner' && membership.role !== 'admin')) {
        return errorResponseFromCode('NOT_FOUND', log, { requestId })
      }
      const { data: records, error: recordsError } = await supabase
        .from('byra_client_kyc')
        .select('id')
        .eq('team_id', membership.teamId)
        .eq('company_id', companyId)
        .limit(1)
      if (recordsError) throw recordsError
      if (!records || records.length === 0) return errorResponseFromCode('NOT_FOUND', log, { requestId })
    }

    return await handler(supabase, { teamId: membership.teamId, companyId }, requestId, !client)
  } catch (error) {
    // The code shipped before its migration: the table is not there yet.
    if (isMissingTableError(error as { code?: string })) {
      return errorResponseFromCode('TRANSIENT_ERROR', log, {
        requestId,
        reason: 'byra_client_kyc missing',
        messageSv: 'Kundkännedomen är inte på plats ännu. Försök igen om en stund.',
        messageEn: 'Customer due diligence is not available yet. Try again in a moment.',
      })
    }
    return errorResponse(error, log, { requestId })
  }
}
