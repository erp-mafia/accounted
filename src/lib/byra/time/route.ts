/**
 * The wrapper of the byrå's time routes (src/app/api/byra/time): the byrå
 * route (../route.ts), team-scoped with requireAuth() and MFA, whose context
 * adds the scope of the writes. The caller must be a member of a byrå team;
 * RLS decides whose hours they reach.
 */
import { NextResponse } from 'next/server'
import type { SupabaseClient } from '@supabase/supabase-js'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import type { Logger } from '@/lib/logger'
import { managesByra } from '../access-model'
import { byraRouteWith, type StaticParams } from '../route'
import { isTimeRegisterMissing } from './load'
import type { TimeResult, TimeScope } from './write'

export interface ByraTimeRouteContext {
  requestId: string
  log: Logger
  supabase: SupabaseClient
  /** The scope of the writes: the caller in their byrå team, on their own session. */
  scope: TimeScope
}

export function byraTimeRoute<P extends { params: Promise<object> } = StaticParams>(
  operation: string,
  handler: (request: Request, ctx: ByraTimeRouteContext, params: P) => Promise<Response>,
): (request: Request, params: P) => Promise<Response> {
  return byraRouteWith<ByraTimeRouteContext, P>(
    operation,
    (ctx) => ({
      requestId: ctx.requestId,
      log: ctx.log,
      supabase: ctx.supabase,
      scope: { teamId: ctx.teamId, userId: ctx.user.id, manages: managesByra(ctx.role), source: 'app' },
    }),
    handler,
    {
      outsideSv: 'Tid finns för byråns team.',
      outsideEn: "Time is for an accounting firm's team.",
      knownError: (error, log, requestId) =>
        isTimeRegisterMissing(error)
          ? errorResponseFromCode('TRANSIENT_ERROR', log, {
              requestId,
              reason: 'byra time tables missing',
              messageSv: 'Tid är inte på plats ännu. Försök igen om en stund.',
              messageEn: 'Time is not available yet. Try again in a moment.',
            })
          : null,
    },
  )
}

/** A write's answer: its data with `status`, or the refusal in the error envelope. */
export function timeWriteResponse<T>(result: TimeResult<T>, ctx: ByraTimeRouteContext, status = 200): Response {
  if (result.ok) return NextResponse.json({ data: result.data }, { status })
  return errorResponseFromCode(result.code, ctx.log, {
    requestId: ctx.requestId,
    messageSv: result.messageSv,
    messageEn: result.messageEn,
    details: result.details,
  })
}
