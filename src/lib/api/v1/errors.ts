/**
 * v1 REST error envelope.
 *
 * Wraps the existing structured-error machinery (lib/errors/get-structured-error)
 * into the v1-specific shape that agents consume:
 *
 *   {
 *     error: {
 *       code:               machine-readable, stable forever
 *       message:            Swedish prose
 *       message_en:         English prose (agents prefer this)
 *       details:            structured context (pgCode, field issues, period_id...)
 *       recovery_hint:      natural-language next step the agent can act on
 *       docs_url:           the code's entry in the error catalogue (error-docs.ts)
 *       valid_alternatives: hints like { unlock_endpoint, next_open_period, ...}
 *       request_id:         correlation id, echoed in X-Request-Id header
 *     }
 *   }
 *
 * The first three fields exist on the legacy `getStructuredError` output.
 * `recovery_hint`, `docs_url`, `valid_alternatives` are additive: derived from
 * the registry's `remediation` block (when present) plus a per-code doc-URL
 * derivation rule.
 */

import { NextResponse } from 'next/server'
import { z } from 'zod'
import {
  errorResponse as legacyErrorResponse,
  errorResponseFromCode as legacyErrorResponseFromCode,
  type StructuredErrorRemediation,
} from '@/lib/errors/get-structured-error'
import type { Logger } from '@/lib/logger'
import { INVOICER_ROUTE_REFUSAL } from '@/lib/auth/invoicer-role'
import { docsUrlFor } from './error-docs'
import { API_V1_VERSION, API_V1_VERSION_HEADER } from './version'

/**
 * The error envelope as a schema: the OpenAPI document's shared `Error`
 * response (components.responses.Error in registry.ts) is generated from it,
 * so the published contract and the body below cannot drift apart.
 */
export const V1ErrorBodySchema = z.object({
  error: z.object({
    code: z.string().describe('Machine-readable error code, stable forever.'),
    message: z.string().describe('Swedish prose.'),
    message_en: z.string().optional().describe('English prose.'),
    details: z.unknown().optional().describe('Structured context: field issues, period_id, pgCode.'),
    recovery_hint: z.string().optional().describe('The next step the caller can take.'),
    docs_url: z.string().optional().describe("The code's entry in the error catalogue."),
    valid_alternatives: z.record(z.string(), z.unknown()).optional().describe('Hints such as unlock_endpoint or next_open_period.'),
    request_id: z.string().optional().describe('Correlation id, echoed in the X-Request-Id header.'),
  }),
})

export type V1ErrorBody = z.infer<typeof V1ErrorBodySchema>

export interface V1ErrorContext {
  requestId: string
  /** Extra structured context for the agent (period_id, customer_id, ...). */
  details?: unknown
  /** Override the http status from the registry entry. */
  status?: number
  /** Agent-actionable next-step suggestions: { unlock_endpoint, next_open_period }. */
  validAlternatives?: Record<string, unknown>
  /**
   * Seconds to advertise in `Retry-After`. Set on retryable throttles so an
   * unattended client can pace itself instead of backing off blindly.
   */
  retryAfterSeconds?: number
}

/**
 * Transform a legacy error envelope from `errorResponse()` into the v1 shape.
 *
 * The legacy shape is:
 *   { error: { code, message, message_en?, remediation?, requestId?, details? } }
 *
 * v1 needs:
 *   { error: { code, message, message_en?, details?, recovery_hint?, docs_url, valid_alternatives?, request_id? } }
 *
 * The remediation.description becomes recovery_hint; docs_url is derived from
 * the code; valid_alternatives is passed through unchanged.
 */
async function rewriteEnvelope(
  legacyResponse: NextResponse,
  ctx: V1ErrorContext,
): Promise<NextResponse> {
  const status = ctx.status ?? legacyResponse.status
  const body = (await legacyResponse.json().catch(() => null)) as
    | { error: { code: string; message: string; message_en?: string; remediation?: { description?: string }; details?: unknown } }
    | null

  if (!body?.error) {
    // Should never happen: legacyErrorResponse always returns the envelope.
    const fallback: V1ErrorBody = {
      error: {
        code: 'INTERNAL_ERROR',
        message: 'Ett oväntat serverfel uppstod. Försök igen senare.',
        message_en: 'Internal server error.',
        docs_url: docsUrlFor('INTERNAL_ERROR'),
        request_id: ctx.requestId,
      },
    }
    return finalize(NextResponse.json(fallback, { status }), ctx, legacyResponse)
  }

  const { code, message, message_en, remediation, details } = body.error

  const v1Body: V1ErrorBody = {
    error: {
      code,
      message,
      ...(message_en ? { message_en } : {}),
      ...(details !== undefined ? { details } : {}),
      ...(remediation?.description ? { recovery_hint: remediation.description } : {}),
      docs_url: docsUrlFor(code),
      ...(ctx.validAlternatives ? { valid_alternatives: ctx.validAlternatives } : {}),
      request_id: ctx.requestId,
    },
  }

  return finalize(NextResponse.json(v1Body, { status }), ctx, legacyResponse)
}

function finalize(res: NextResponse, ctx: V1ErrorContext, legacyResponse: NextResponse): NextResponse {
  res.headers.set('X-Request-Id', ctx.requestId)
  res.headers.set(API_V1_VERSION_HEADER, API_V1_VERSION)
  // The published skill tells agents to honor Retry-After on a 429. Until
  // this landed, /api/v1 never sent one, so that instruction pointed at a
  // header that did not exist. The wait the route knows, else the one the
  // code's registry entry holds, which the legacy response carries.
  const retryAfter = ctx.retryAfterSeconds ?? legacyResponse.headers.get('Retry-After')
  if (retryAfter !== null) res.headers.set('Retry-After', String(retryAfter))
  return res
}

/**
 * v1 error response from a thrown value. Dispatches through the legacy
 * machinery for code resolution, then rewrites into the v1 shape.
 *
 * Always logs the underlying error; never throws.
 */
export async function v1ErrorResponse(
  err: unknown,
  log: Logger,
  ctx: V1ErrorContext,
): Promise<NextResponse> {
  const legacy = legacyErrorResponse(err, log, {
    requestId: ctx.requestId,
    details: ctx.details,
    status: ctx.status,
  })
  return rewriteEnvelope(legacy, ctx)
}

/**
 * v1 error response from a known code (no thrown value involved).
 *
 * Use this when the route already knows the failure mode:
 *
 *   return v1ErrorResponseFromCode('PERIOD_LOCKED', log, {
 *     requestId: ctx.requestId,
 *     details: { period_id, locked_at },
 *     validAlternatives: { unlock_endpoint: '/v1/.../fiscal-periods/:id:unlock' },
 *   })
 */
export async function v1ErrorResponseFromCode(
  code: string,
  log: Logger,
  ctx: V1ErrorContext & {
    reason?: string
    /** The thrower's own sentences, for a code whose message names something (thrown_message_sv). */
    messageSv?: string
    messageEn?: string
    /** Replaces the registry's next step (recovery_hint): see errorResponseFromCode. */
    remediation?: StructuredErrorRemediation
  },
): Promise<NextResponse> {
  const legacy = legacyErrorResponseFromCode(code, log, {
    requestId: ctx.requestId,
    details: ctx.details,
    status: ctx.status,
    reason: ctx.reason,
    ...(ctx.messageSv ? { messageSv: ctx.messageSv } : {}),
    ...(ctx.messageEn ? { messageEn: ctx.messageEn } : {}),
    ...(ctx.remediation ? { remediation: ctx.remediation } : {}),
  })
  return rewriteEnvelope(legacy, ctx)
}

/**
 * The answer to the invoicing role at a door its dashboard routes do not
 * give it (lib/auth/invoicer-role.ts): the dashboard's 403, in the v1
 * envelope. The company gate and the input checks of an operation and of a
 * hand-written route all answer with it.
 */
export function v1InvoicerRouteRefusal(log: Logger, requestId: string): Promise<NextResponse> {
  return v1ErrorResponseFromCode('FORBIDDEN', log, {
    requestId,
    messageSv: INVOICER_ROUTE_REFUSAL.messageSv,
    messageEn: INVOICER_ROUTE_REFUSAL.messageEn,
    details: { code: INVOICER_ROUTE_REFUSAL.code },
  })
}

/** Minimal slice of the v1 route context the validation helpers need. */
export interface V1ValidationContext {
  requestId: string
  log: Logger
}

/** Structural view of a ZodError: enough to render the v1 issues list. */
export interface V1ZodErrorLike {
  issues: ReadonlyArray<{ path: ReadonlyArray<PropertyKey>; message: string }>
}

/**
 * Map Zod issues into the `{ field, message }` list the v1 envelope carries
 * under `details.issues`.
 */
export function v1ZodIssues(err: V1ZodErrorLike): Array<{ field: string; message: string }> {
  return err.issues.map((i) => ({
    field: i.path.join('.'),
    message: i.message,
  }))
}

/**
 * VALIDATION_ERROR envelope for a failed Zod parse:
 *
 *   const parsed = Schema.safeParse(rawBody)
 *   if (!parsed.success) return v1ValidationError(ctx, parsed.error)
 */
export async function v1ValidationError(
  ctx: V1ValidationContext,
  err: V1ZodErrorLike,
): Promise<NextResponse> {
  return v1ErrorResponseFromCode('VALIDATION_ERROR', ctx.log, {
    requestId: ctx.requestId,
    details: {
      issues: v1ZodIssues(err),
    },
  })
}
