/**
 * The wrapper of the byrå cockpit's routes (src/app/api/byra). They are
 * team-scoped, not company-scoped: the cockpit has no active company and each
 * route names the client it works on itself. So they use requireAuth()
 * directly (the sanctioned withRouteContext opt-out of the byrå routes, MFA
 * still enforced) instead of withRouteContext, whose active-company
 * resolution, tab guard and package doors belong to company-scoped routes.
 *
 * The caller must be a member of a byrå team; `managers` narrows a route to
 * its owners and admins. RLS decides which clients a member reaches.
 */
import type { SupabaseClient, User } from '@supabase/supabase-js'
import { requireAuth } from '@/lib/auth/require-auth'
import { getByraMembership, type ClientOverview } from '@/lib/clients/fetch-client-overview'
import { errorResponse, errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { createLogger, type Logger } from '@/lib/logger'
import { managesByra } from './access-model'

export interface ByraRouteContext {
  requestId: string
  log: Logger
  user: User
  supabase: SupabaseClient
  teamId: string
  role: ClientOverview['role']
}

type Handler<C, P> = (request: Request, ctx: C, params: P) => Promise<Response>

/** Next.js passes every route handler `{ params }`; a static route's is empty. */
export type StaticParams = { params: Promise<Record<string, never>> }

export interface ByraRouteOptions {
  /** Owners and admins only. */
  managers?: boolean
  /** What a caller outside every byrå team is told. */
  outsideSv?: string
  outsideEn?: string
  /** A route's own answer for an error it knows (null: the canonical envelope answers). */
  knownError?: (error: unknown, log: Logger, requestId: string) => Response | null
}

/**
 * A byrå route whose context the route family extends (`extend`): the task
 * routes add the scope of their writes.
 */
export function byraRouteWith<C, P extends { params: Promise<object> }>(
  operation: string,
  extend: (ctx: ByraRouteContext) => C,
  handler: Handler<C, P>,
  options: ByraRouteOptions = {},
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
          messageSv: options.outsideSv ?? 'Det här finns för byråns team.',
          messageEn: options.outsideEn ?? "This is for an accounting firm's team.",
        })
      }
      if (options.managers && !managesByra(membership.role)) {
        return errorResponseFromCode('FORBIDDEN', log, {
          requestId,
          messageSv: 'Åtkomst visas för byråns ägare och administratörer.',
          messageEn: "Access is shown to the firm's owners and admins.",
        })
      }
      const ctx: ByraRouteContext = { requestId, log, user: auth.user, supabase: auth.supabase, teamId: membership.teamId, role: membership.role }
      return await handler(request, extend(ctx), params)
    } catch (error) {
      return options.knownError?.(error, log, requestId) ?? errorResponse(error, log, { requestId })
    }
  }
}

/** A byrå route with the plain context. */
export function byraRoute<P extends { params: Promise<object> }>(
  operation: string,
  handler: Handler<ByraRouteContext, P>,
  options: ByraRouteOptions = {},
): (request: Request, params: P) => Promise<Response> {
  return byraRouteWith(operation, (ctx) => ctx, handler, options)
}
