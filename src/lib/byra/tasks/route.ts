/**
 * The wrapper of the byrå task routes (src/app/api/byra/tasks): the byrå
 * route (../route.ts), team-scoped with requireAuth() and MFA, whose context
 * adds the scope of the writes. The caller must be a member of a byrå team;
 * RLS decides which clients they reach.
 */
import { NextResponse } from 'next/server'
import type { SupabaseClient, User } from '@supabase/supabase-js'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { isMissingTableError } from '@/lib/bookkeeping/business-event-link'
import type { Logger } from '@/lib/logger'
import { byraRouteWith, type StaticParams } from '../route'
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

export function byraTaskRoute<P extends { params: Promise<object> } = StaticParams>(
  operation: string,
  handler: Handler<P>,
): (request: Request, params: P) => Promise<Response> {
  return byraRouteWith<ByraTaskRouteContext, P>(
    operation,
    (ctx) => ({
      requestId: ctx.requestId,
      log: ctx.log,
      user: ctx.user,
      supabase: ctx.supabase,
      teamId: ctx.teamId,
      scope: { teamId: ctx.teamId, userId: ctx.user.id },
    }),
    handler,
    {
      outsideSv: 'Uppgifter finns för byråns team.',
      outsideEn: "Tasks are for an accounting firm's team.",
      // The code shipped before its migration: the tables are not there yet.
      knownError: (error, log, requestId) =>
        isMissingTableError(error as { code?: string })
          ? errorResponseFromCode('TRANSIENT_ERROR', log, {
              requestId,
              reason: 'byra task tables missing',
              messageSv: 'Uppgifterna är inte på plats ännu. Försök igen om en stund.',
              messageEn: 'Tasks are not available yet. Try again in a moment.',
            })
          : null,
    },
  )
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
