/**
 * The door of the token routes under /api/anslut/[token]: the client connect
 * link is the authentication for the start (the BankID identification), and
 * the sitting cookie that identification sets is the authentication for the
 * rest. No session, no supabase.auth: the posture of /api/koppla/[token].
 *
 * The service-role client reads the rows; per-token limiters bound abuse of a
 * leaked link (each BankID start is a billable session, so it has the smallest
 * budget); the clear token and the cookie are never logged.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { NextResponse } from 'next/server'
import { randomUUID } from 'node:crypto'
import { createTokenRateLimiter } from '@/lib/api/token-rate-limit'
import { createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { errorResponse, errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { createLogger, type Logger } from '@/lib/logger'
import { expiredCookieOptions, httpOnlyCookieOptions, requestProtocolFromHeaders } from '@/lib/supabase/cookie-options'
import { resolveClientLinkToken, type ClientLinkRow } from './links'
import { readSitting, type ClientLinkIdentity } from './sitting'
import { sittingCookieName } from './tokens'

const generalLimiter = createTokenRateLimiter({ max: 60, windowMs: 10 * 60_000 })
// The BankID poll runs once a second while the app is open (a few minutes).
const pollLimiter = createTokenRateLimiter({ max: 600, windowMs: 10 * 60_000 })
// Every start is a billable BankID session: a budget per link, and one per
// company across its links, so a new link does not bring a new budget.
const startLimiter = createTokenRateLimiter({ max: 6, windowMs: 10 * 60_000 })
const companyStartLimiter = createTokenRateLimiter({ max: 12, windowMs: 10 * 60_000 })

export type ClientLinkLimiter = 'general' | 'poll' | 'start'

export interface ClientLinkRouteContext {
  link: ClientLinkRow
  service: SupabaseClient
  /** The person in this browser's sitting; null on routes that do not need one. */
  identity: ClientLinkIdentity | null
  log: Logger
  requestId: string
  /** A cookie of the request, by name. */
  cookie: (name: string) => string | undefined
  /** Set an HttpOnly cookie on a response (null value clears it). */
  setCookie: (response: NextResponse, name: string, value: string | null, maxAgeSeconds?: number) => NextResponse
}

export interface ClientLinkRouteOptions {
  /** 'required': the call needs the BankID sitting of this browser (401 CLIENT_LINK_IDENTIFY_FIRST without it). */
  sitting: 'required' | 'none'
  limiter?: ClientLinkLimiter
}

type Params<P> = { params: Promise<P> }

function readCookies(request: Request): Map<string, string> {
  const jar = new Map<string, string>()
  for (const part of (request.headers.get('cookie') ?? '').split(';')) {
    const index = part.indexOf('=')
    if (index <= 0) continue
    const name = part.slice(0, index).trim()
    if (jar.has(name)) continue
    const raw = part.slice(index + 1).trim()
    try {
      jar.set(name, decodeURIComponent(raw))
    } catch {
      // Another site cookie that is not URI-encoded: ours are base64url and
      // never need decoding, so it is kept as it is rather than failing the call.
      jar.set(name, raw)
    }
  }
  return jar
}

/** Wrap a token route. `operation` names it in the logs; the token never reaches a log line. */
export function withClientLink<P extends { token: string }>(
  operation: string,
  options: ClientLinkRouteOptions,
  handler: (request: Request, ctx: ClientLinkRouteContext, params: P) => Promise<NextResponse>,
) {
  return async (request: Request, { params }: Params<P>): Promise<NextResponse> => {
    const requestId = randomUUID()
    const log = createLogger('anslut', { requestId, operation })
    const resolvedParams = await params
    const token = resolvedParams.token
    const limiter = options.limiter === 'poll' ? pollLimiter : options.limiter === 'start' ? startLimiter : generalLimiter
    if (!limiter.allow(token)) return errorResponseFromCode('RATE_LIMITED', log, { requestId, reason: 'client link over its budget' })

    const service = createServiceClientNoCookies()
    try {
      const resolved = await resolveClientLinkToken(service, token)
      if (!resolved.ok) return errorResponseFromCode('NOT_FOUND', log, { requestId, reason: `client link ${resolved.reason}` })
      const { link } = resolved
      const linkLog = log.child({ companyId: link.company_id, clientLinkId: link.id })
      if (options.limiter === 'start' && !companyStartLimiter.allow(link.company_id)) {
        return errorResponseFromCode('RATE_LIMITED', linkLog, { requestId, reason: 'client link BankID starts for the company over their budget' })
      }
      const jar = readCookies(request)
      const identity = options.sitting === 'required' ? await readSitting(service, link, jar.get(sittingCookieName(link.id))) : null
      if (options.sitting === 'required' && !identity) {
        return errorResponseFromCode('CLIENT_LINK_IDENTIFY_FIRST', linkLog, { requestId, reason: 'no sitting for this link in this browser' })
      }
      const protocol = requestProtocolFromHeaders(request.headers)
      const ctx: ClientLinkRouteContext = {
        link,
        service,
        identity,
        log: linkLog,
        requestId,
        cookie: (name) => jar.get(name),
        setCookie: (response, name, value, maxAgeSeconds) => {
          if (value === null) response.cookies.set(name, '', expiredCookieOptions(protocol))
          else response.cookies.set(name, value, httpOnlyCookieOptions(maxAgeSeconds, protocol))
          return response
        },
      }
      return await handler(request, ctx, resolvedParams)
    } catch (error) {
      return errorResponse(error, log, { requestId })
    }
  }
}

