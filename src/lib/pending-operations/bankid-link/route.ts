/**
 * The door of /api/godkann/[token]: the link is the only thing a request
 * carries, so every route resolves the token first. No session, no
 * supabase.auth; the service role reads the rows; a general budget and a poll
 * budget of its own, both the proposal's, bound a leaked link; the clear token is never
 * logged (the logger gets the link id). Every way a token fails answers the
 * same 404. The posture of the signing link (lib/signing/route.ts).
 */
import { randomUUID } from 'node:crypto'
import { NextResponse } from 'next/server'
import { z } from 'zod'
import { createTokenRateLimiter } from '@/lib/api/token-rate-limit'
import { validateBody } from '@/lib/api/validate'
import { createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { errorResponse, errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { createLogger, type Logger } from '@/lib/logger'
import { sessionFailureResponse } from '@/lib/operations/session'
import { endUserIp } from '@/lib/signing/ceremony-routes'
import { cancelBankIdLinkDecision, pollBankIdLinkDecision, startBankIdLinkDecision, type BankIdLinkScope } from './decide'
import { resolveBankIdLink } from './links'
import { readBankIdLinkToken } from './token'
import { describeBankIdLink } from './subject'

// 60 requests per proposal per 10 minutes for what a sitting does by hand (the
// page, a few starts); the poll the page makes once a second while BankID is
// open has its own budget. A budget is the proposal's, whichever of its links
// a request carries (the agent's list hands out a new one a day), so more
// links never buy more BankID orders. Process-local, like the signing link's
// limiters.
const generalLimiter = createTokenRateLimiter({ max: 60, windowMs: 10 * 60_000 })
const pollLimiter = createTokenRateLimiter({ max: 900, windowMs: 10 * 60_000 })

const NO_STORE = { 'Cache-Control': 'private, no-store' }

export interface BankIdLinkRouteContext {
  scope: BankIdLinkScope
  log: Logger
  requestId: string
}

type Handler = (request: Request, ctx: BankIdLinkRouteContext) => Promise<Response>

export function withBankIdLinkToken(operation: string, options: { limiter?: 'general' | 'poll' }, handler: Handler) {
  return async (request: Request, { params }: { params: Promise<{ token: string }> }): Promise<Response> => {
    const requestId = randomUUID()
    const log = createLogger('godkann', { requestId, operation })
    const { token } = await params
    try {
      const limiter = options.limiter === 'poll' ? pollLimiter : generalLimiter
      const read = readBankIdLinkToken(token)
      const budget = read.ok ? `proposal:${read.operationId}` : `token:${token}`
      if (!limiter.allow(budget)) return errorResponseFromCode('RATE_LIMITED', log, { requestId, reason: 'BankID link over its budget' })
      const service = createServiceClientNoCookies()
      const resolved = await resolveBankIdLink(service, token)
      if (!resolved.ok) return errorResponseFromCode('NOT_FOUND', log, { requestId, reason: `BankID link ${resolved.reason}` })
      const linkLog = log.child({ companyId: resolved.link.company_id, linkId: resolved.link.id, operationId: resolved.link.pending_operation_id })
      return await handler(request, { scope: { service, link: resolved.link, log: linkLog }, log: linkLog, requestId })
    } catch (error) {
      return errorResponse(error, log, { requestId })
    }
  }
}

export async function respondDescribe(_request: Request, { scope, log, requestId }: BankIdLinkRouteContext): Promise<Response> {
  const data = await describeBankIdLink(scope.service, scope.link)
  if (!data) return errorResponseFromCode('NOT_FOUND', log, { requestId, reason: 'BankID link proposal missing' })
  return NextResponse.json({ data }, { headers: NO_STORE })
}

const StartSchema = z.object({ decision: z.enum(['approve', 'reject']) })

export async function respondStart(request: Request, { scope, log, requestId }: BankIdLinkRouteContext): Promise<Response> {
  const body = await validateBody(request, StartSchema)
  if (!body.success) return body.response
  const outcome = await startBankIdLinkDecision(scope, {
    decision: body.data.decision,
    endUserIp: endUserIp(request),
    userAgent: request.headers.get('user-agent'),
  })
  if (!outcome.ok) return sessionFailureResponse(outcome, log, requestId)
  return NextResponse.json({ data: outcome.dryRun ? outcome.preview : outcome.data }, { headers: NO_STORE })
}

export async function respondPoll(_request: Request, { scope, log, requestId }: BankIdLinkRouteContext): Promise<Response> {
  const outcome = await pollBankIdLinkDecision(scope)
  if (!outcome.ok) return sessionFailureResponse(outcome, log, requestId)
  return NextResponse.json({ data: outcome.dryRun ? outcome.preview : outcome.data }, { headers: NO_STORE })
}

const CancelSchema = z.object({ started_at: z.string().datetime({ offset: true }) })

export async function respondCancel(request: Request, { scope, log, requestId }: BankIdLinkRouteContext): Promise<Response> {
  const body = await validateBody(request, CancelSchema)
  if (!body.success) return body.response
  const outcome = await cancelBankIdLinkDecision(scope, { startedAt: body.data.started_at })
  if (!outcome.ok) return sessionFailureResponse(outcome, log, requestId)
  return NextResponse.json({ data: outcome.dryRun ? outcome.preview : outcome.data }, { headers: NO_STORE })
}
