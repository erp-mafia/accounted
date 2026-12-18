import { NextResponse } from 'next/server'
import { z } from 'zod'
import { isMissingTableError } from '@/lib/bookkeeping/business-event-link'
import { checkRateLimit } from '@/lib/auth/rate-limit-http'
import { requireByraMember } from '@/lib/clients/byra-route'
import { isLiveClientOf } from '@/lib/clients/live-client'
import { runRegisterCheck } from '@/lib/clients/register-check'
import { errorResponse, errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { createLogger } from '@/lib/logger'
import { createServiceClient } from '@/lib/supabase/server'

const log = createLogger('api/clients/kyc/register-check')

// A read that gives no answer is counted too (lib/clients/register-allowance):
// two tries a day per client, so one that fails does not use up the byrå's reads.
const READS_PER_CLIENT = { maxRequests: 2, windowMs: 24 * 60 * 60_000 }

const UNAVAILABLE = {
  messageSv: 'Bolagsverkets register gick inte att läsa just nu.',
  messageEn: "Bolagsverket's registers could not be read right now.",
}

/**
 * POST /api/clients/:companyId/kyc/register-check: read Bolagsverket's
 * registers about one client company for its kundkännedom and keep what they
 * said (lib/clients/register-check). No body: the number is the client's own,
 * and what is kept is what the register answered. A check under four weeks old
 * is answered again without a new read.
 *
 * Answers `{ data: { status: 'checked', check } }`, or the status `not_found`
 * (no company under the number), `not_applicable` (an enskild firma, or no
 * number) or `limit_reached` (the byrå's reads for the cycle are used, with
 * when new ones come). 503 when the register does not answer: the assessment
 * can still be made without it. 429 after two asks about one client in a day.
 *
 * As the kundkännedom route beside it: requireAuth() directly (the sanctioned
 * withRouteContext opt-out of the byrå routes, MFA still enforced), a member
 * of a byrå team, one of its live clients (404 otherwise), and a caller who
 * may write for the client (a viewer reads only).
 */
export async function POST(_request: Request, context: { params: Promise<{ companyId: string }> }) {
  const requestId = `req_${crypto.randomUUID()}`
  try {
    const member = await requireByraMember(log, requestId, {
      messageSv: 'Kundkännedom finns för byråns team.',
      messageEn: "Customer due diligence is for an accounting firm's team.",
    })
    if (!member.ok) return member.response
    const { supabase, membership, userId } = member
    const { companyId } = await context.params
    if (!z.string().uuid().safeParse(companyId).success || !(await isLiveClientOf(supabase, membership.teamId, companyId))) {
      return errorResponseFromCode('NOT_FOUND', log, { requestId })
    }
    const scope = { teamId: membership.teamId, companyId }
    const writable = await supabase.rpc('byra_task_clients', { p_for_write: true }).eq('team_id', scope.teamId).eq('company_id', scope.companyId)
    if (writable.error) throw writable.error
    if (!Array.isArray(writable.data) || writable.data.length === 0) {
      return errorResponseFromCode('FORBIDDEN', log, {
        requestId,
        messageSv: 'Du kan inte göra kundkännedom för den här klienten.',
        messageEn: 'You cannot record customer due diligence for this client.',
      })
    }

    const budget = await checkRateLimit({ prefix: 'kyc:register-check', identifier: `${scope.teamId}:${companyId}`, ...READS_PER_CLIENT })
    if (!budget.ok) return errorResponseFromCode('RATE_LIMITED', log, { requestId, reason: 'register reads of one client' })

    const result = await runRegisterCheck(supabase, createServiceClient(), scope, userId)
    if (result.status === 'unavailable') {
      return errorResponseFromCode('TRANSIENT_ERROR', log, { requestId, reason: `register ${result.reason}`, ...UNAVAILABLE })
    }
    return NextResponse.json({ data: result })
  } catch (error) {
    // The code shipped before its migration: the table is not there yet.
    if (isMissingTableError(error as { code?: string })) {
      return errorResponseFromCode('TRANSIENT_ERROR', log, { requestId, reason: 'byra_client_register_checks missing', ...UNAVAILABLE })
    }
    return errorResponse(error, log, { requestId })
  }
}
