/**
 * The wrapper of the byrå task routes (src/app/api/byra/tasks).
 *
 * The routes are team-scoped, not company-scoped: a task names its client
 * company itself, and the byrå cockpit has no active company. So they use
 * requireAuth() directly (the sanctioned withRouteContext opt-out of the byrå
 * routes, MFA still enforced) instead of withRouteContext, whose active-company
 * resolution, tab guard and package doors belong to company-scoped writes.
 * The caller must be a member of a byrå team; RLS decides which clients
 * they reach.
 */
import { NextResponse } from 'next/server'
import type { SupabaseClient, User } from '@supabase/supabase-js'
import { requireAuth } from '@/lib/auth/require-auth'
import { getByraMembership } from '@/lib/clients/fetch-client-overview'
import { errorResponse, errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { isMissingTableError } from '@/lib/bookkeeping/business-event-link'
import { createLogger, type Logger } from '@/lib/logger'
import type { TaskWriteResult, TaskWriteScope } from './write'

export interface ByraTaskRouteContext {
  requestId: string
  log: Logger
  user: User
  supabase: SupabaseClient
  teamId: string
  /** The scope of the writes: the caller's byrå team, written on their own session. */
  scope: TaskWriteScope
}

type Handler<P> = (request: Request, ctx: ByraTaskRouteContext, params: P) => Promise<Response>

/** Next.js passes every route handler `{ params }`; a static route's is empty. */
type StaticParams = { params: Promise<Record<string, never>> }

export function byraTaskRoute<P extends { params: Promise<object> } = StaticParams>(
  operation: string,
  handler: Handler<P>,
): (request: Request, params: P) => Promise<Response> {
  const log = createLogger(`api/${operation}`)
  return async (request, params) => {
    const requestId = `req_${crypto.randomUUID()}`
    try {
      const auth = await requireAuth()
      if (auth.error) return auth.error
      const membership = await getByraMembership(auth.supabase, auth.user.id)
      if (!membership) {
        return errorResponseFromCode('FORBIDDEN', log, {
          requestId,
          messageSv: 'Uppgifter finns för byråns team.',
          messageEn: "Tasks are for an accounting firm's team.",
        })
      }
      const scope: TaskWriteScope = { teamId: membership.teamId, userId: auth.user.id }
      return await handler(request, { requestId, log, user: auth.user, supabase: auth.supabase, teamId: membership.teamId, scope }, params)
    } catch (error) {
      // The code shipped before its migration: the tables are not there yet.
      if (isMissingTableError(error as { code?: string })) {
        return errorResponseFromCode('TRANSIENT_ERROR', log, {
          requestId,
          reason: 'byra task tables missing',
          messageSv: 'Uppgifterna är inte på plats ännu. Försök igen om en stund.',
          messageEn: 'Tasks are not available yet. Try again in a moment.',
        })
      }
      return errorResponse(error, log, { requestId })
    }
  }
}

/** A write's answer: its data with `status`, or the refusal in the error envelope. */
export function taskWriteResponse<T>(result: TaskWriteResult<T>, ctx: ByraTaskRouteContext, status = 200): Response {
  if (result.ok) return NextResponse.json({ data: result.dryRun ? result.preview : result.data }, { status })
  return errorResponseFromCode(result.code, ctx.log, {
    requestId: ctx.requestId,
    messageSv: result.messageSv,
    messageEn: result.messageEn,
    details: result.details,
  })
}
