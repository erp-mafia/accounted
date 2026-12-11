/**
 * /api/v1/companies/{companyId}/webhooks/{id}: get / update / delete.
 *
 * GET   : return the full webhook row (no secret).
 * PATCH : update name, description, webhook_url, active, and the event
 *          types the webhook receives (event_types, or the single legacy
 *          event_type; the list is replaced, api_version_pinned is kept:
 *          the pin fixes payload shapes, not which events are subscribed).
 *          A new webhook_url is a new endpoint: the webhooks_verification_guard
 *          trigger resets its verification (and ends any grace window), so
 *          nothing is delivered to it until it passes the handshake.
 *          Cannot rotate the secret here: that is POST .../rotate-secret
 *          (see ./rotate-secret/route.ts).
 * DELETE: hard delete the webhook. The webhook_deliveries.webhook_id FK
 *          is ON DELETE SET NULL (declared in migration 20260515170000),
 *          so the delivery audit trail SURVIVES webhook deletion
 *          (BFNAR 2013:2 kap 8 § behandlingshistorik: accounting-event
 *          deliveries must be retained for 7 years). Pending/failed
 *          deliveries become dormant (the dispatcher skips
 *          webhook_id IS NULL rows); terminal rows stay queryable via
 *          the (future) per-company audit-trail surface.
 */

import { z } from 'zod'
import { ok, noContent } from '@/lib/api/v1/response'
import { dryRunPreview } from '@/lib/api/v1/dry-run'
import { registerEndpoint, dataEnvelope, NoBodyResponse } from '@/lib/api/v1/registry'
import { withApiV1 } from '@/lib/api/v1/with-api-v1'
import { v1ErrorResponse, v1ErrorResponseFromCode, v1ValidationError } from '@/lib/api/v1/errors'
import { readV1JsonBody } from '@/lib/api/v1/body'
import { validateWebhookUrl } from '@/lib/webhooks/url-guard'
import { hasScope } from '@/lib/auth/api-keys'
import { refusedEventFamily } from '@/lib/webhooks/public-events'
import { DEAD_DELIVERY_DISABLE_AFTER_DAYS } from '@/lib/webhooks/dead-streak'
import {
  WebhookEventTypeListSchema,
  WebhookEventTypeSchema,
  refineWebhookEventTypeFields,
  resolveWebhookEventTypes,
} from '@/lib/webhooks/subscription-event-types'
import {
  WEBHOOK_VERIFICATION_COLUMNS,
  WEBHOOK_VERIFICATION_RESPONSE_FIELDS,
  withVerificationStatus,
  type VerificationTimestamps,
} from '@/lib/webhooks/verification'

const WEBHOOK_DETAIL_COLUMNS = `id, name, description, event_type, event_types, webhook_url, active, api_version_pinned, disabled_at, disabled_reason, created_at, updated_at, ${WEBHOOK_VERIFICATION_COLUMNS}`

const EXAMPLE_VERIFIED = {
  verification_status: 'verified' as const,
  verified_at: '2026-05-15T12:01:02Z',
  verification_grace_ends_at: null,
  verification_attempts: 1,
  verification_last_attempt_at: '2026-05-15T12:01:02Z',
  verification_last_error: null,
  verification_next_attempt_at: null,
}

const WebhookDetail = z.object({
  id: z.string().uuid(),
  name: z.string(),
  description: z.string().nullable(),
  event_type: z.string().describe('The first of event_types, kept for clients that read a single type.'),
  event_types: z.array(z.string()).describe('Every event type this webhook receives.'),
  webhook_url: z.string(),
  active: z.boolean(),
  api_version_pinned: z.string(),
  disabled_at: z.string().nullable(),
  disabled_reason: z.string().nullable(),
  created_at: z.string(),
  updated_at: z.string(),
  ...WEBHOOK_VERIFICATION_RESPONSE_FIELDS,
})

const PatchWebhookSchema = z
  .object({
    name: z.string().min(1).max(120).optional(),
    description: z.string().max(500).nullable().optional(),
    webhook_url: z
      .string()
      .url()
      .max(2048)
      .refine((u) => u.startsWith('https://'), { message: 'webhook_url must use https://' })
      .optional(),
    active: z.boolean().optional(),
    event_types: WebhookEventTypeListSchema.optional().describe(
      'Replaces the event types this webhook receives, one or more.',
    ),
    event_type: WebhookEventTypeSchema.optional().describe(
      'A single event type, accepted for clients written before event_types: the webhook then receives only it. When both are sent it must be one of event_types.',
    ),
  })
  .refine((v) => Object.keys(v).length > 0, { message: 'At least one field is required.' })
  .superRefine(refineWebhookEventTypeFields)

// ──────────────────────────────────────────────────────────────────
// GET: detail
// ──────────────────────────────────────────────────────────────────

registerEndpoint({
  operation: 'webhooks.get',
  method: 'GET',
  path: '/api/v1/companies/:companyId/webhooks/:id',
  summary: 'Get a webhook subscription by id.',
  description:
    'Returns the webhook configuration and its endpoint verification state. The HMAC signing secret is never exposed.',
  useWhen:
    'You need the current state of a single webhook (e.g. to render a settings page, or to see why verification_status is not verified: verification_last_error).',
  doNotUseFor: 'Reading the secret (returned only once on creation).',
  pitfalls: [
    "Only 'verified' and 'grace_period' endpoints receive events. 'grace_period' ends at verification_grace_ends_at, after which the endpoint is 'paused' until it passes the handshake.",
  ],
  example: {
    response: {
      data: {
        id: 'a8f1…',
        name: 'CRM sync',
        description: null,
        event_type: 'invoice.paid',
        event_types: ['invoice.paid'],
        webhook_url: 'https://example.com/hooks/gnubok',
        active: true,
        api_version_pinned: '2026-05-12',
        disabled_at: null,
        disabled_reason: null,
        created_at: '2026-05-15T12:00:00Z',
        updated_at: '2026-05-15T12:00:00Z',
        ...EXAMPLE_VERIFIED,
      },
      meta: { request_id: 'req_…', api_version: '2026-05-12' },
    },
  },
  scope: 'webhooks:manage',
  risk: 'low',
  idempotent: true,
  reversible: false,
  dryRunSupported: false,
  response: { success: dataEnvelope(WebhookDetail) },
})

export const GET = withApiV1<{ params: Promise<{ companyId: string; id: string }> }>(
  'webhooks.get',
  async (_request, ctx, params) => {
    const { id } = await params.params
    const { data, error } = await ctx.supabase
      .from('webhooks')
      .select(WEBHOOK_DETAIL_COLUMNS)
      .eq('company_id', ctx.companyId!)
      .eq('id', id)
      .maybeSingle()

    if (error) return v1ErrorResponse(error, ctx.log, { requestId: ctx.requestId })
    if (!data) return v1ErrorResponseFromCode('NOT_FOUND', ctx.log, { requestId: ctx.requestId })

    return ok(withVerificationStatus(data as unknown as VerificationTimestamps), {
      requestId: ctx.requestId,
    })
  },
)

// ──────────────────────────────────────────────────────────────────
// PATCH: update
// ──────────────────────────────────────────────────────────────────

registerEndpoint({
  operation: 'webhooks.update',
  method: 'PATCH',
  path: '/api/v1/companies/:companyId/webhooks/:id',
  summary: 'Update a webhook subscription.',
  description:
    `Update the URL, name, description, active flag, or the event types the webhook receives (event_types replaces the list; a single event_type is still accepted). api_version_pinned is kept. Setting active=false manually pauses delivery without deleting; setting active=true clears any disabled_at/disabled_reason set by an auto-disable (HTTP 410, or ${DEAD_DELIVERY_DISABLE_AFTER_DAYS} days in which every delivery died). A new webhook_url resets verification to 'pending' (and ends any grace window): nothing is delivered to the new URL until it passes the ownership handshake, which Accounted attempts within a minute; POST /webhooks/{id}/verify runs it immediately.`,
  useWhen: 'You need to point an existing webhook at a new URL or temporarily pause delivery.',
  doNotUseFor:
    'Rotating the signing secret: use POST /webhooks/{id}/rotate-secret, which issues a fresh secret in place and keeps the webhook id and delivery history.',
  pitfalls: [
    'Re-enabling a webhook (active: true) does NOT replay deliveries that went to dead status while it was disabled: those need POST /webhook-deliveries/{id}/retry.',
    'Changing webhook_url withholds deliveries until the new URL is verified: have the new receiver answer webhook.verification before you switch.',
    'active: true does not bypass verification: a pending or paused endpoint stays without deliveries until it passes the handshake.',
    'event_types replaces the whole list: send every type the webhook should keep. Listing salary_run.* or agi.generated requires payroll:read; listing company_question.* requires agent:read; listing pending_operation.* requires pending_operations:read. A new webhook_url on a webhook that lists one requires the same scope.',
  ],
  example: {
    request: { active: true },
    response: {
      data: {
        id: 'a8f1…',
        name: 'CRM sync',
        description: null,
        event_type: 'invoice.paid',
        event_types: ['invoice.paid'],
        webhook_url: 'https://example.com/hooks/gnubok',
        active: true,
        api_version_pinned: '2026-05-12',
        disabled_at: null,
        disabled_reason: null,
        created_at: '2026-05-15T12:00:00Z',
        updated_at: '2026-05-15T12:05:00Z',
        ...EXAMPLE_VERIFIED,
      },
      meta: { request_id: 'req_…', api_version: '2026-05-12' },
    },
  },
  scope: 'webhooks:manage',
  risk: 'low',
  idempotent: true,
  reversible: true,
  dryRunSupported: true,
  request: { body: PatchWebhookSchema },
  response: { success: dataEnvelope(WebhookDetail) },
})

export const PATCH = withApiV1<{ params: Promise<{ companyId: string; id: string }> }>(
  'webhooks.update',
  async (request, ctx, params) => {
    const { id } = await params.params

    const rawBodyResult = await readV1JsonBody(request, ctx)
    if (!rawBodyResult.ok) return rawBodyResult.response
    const rawBody = rawBodyResult.body
    const parsed = PatchWebhookSchema.safeParse(rawBody)
    if (!parsed.success) return v1ValidationError(ctx, parsed.error)
    const body = parsed.data
    const eventTypes = resolveWebhookEventTypes(body)

    // Same elevated-scope gate as create: listing a payroll type routes
    // lönesummor and skatteavdrag to the receiver, and a question list or a
    // pending operation type needs the scope its list is read with
    // (SCOPED_EVENT_FAMILIES).
    const refused = eventTypes ? refusedEventFamily(eventTypes, (scope) => hasScope(ctx.scopes, scope)) : null
    if (refused) {
      return v1ErrorResponseFromCode('INSUFFICIENT_SCOPE', ctx.log, {
        requestId: ctx.requestId,
        details: {
          required_scope: refused.scope,
          reason: `Subscribing to ${refused.eventTypes.join(', ')} requires ${refused.scope} in addition to webhooks:manage.`,
        },
      })
    }

    // SSRF guard on webhook_url change: same DNS/IP-class validation as
    // POST /webhooks. Skip when webhook_url isn't being changed.
    if (body.webhook_url !== undefined) {
      const urlCheck = await validateWebhookUrl(body.webhook_url)
      if (!urlCheck.ok) {
        return v1ErrorResponseFromCode('VALIDATION_ERROR', ctx.log, {
          requestId: ctx.requestId,
          details: { field: 'webhook_url', reason: urlCheck.reason, message: urlCheck.detail },
        })
      }

      // A new URL sends what the webhook already lists to a new receiver, so
      // it asks for the scopes that listing those types asks for.
      if (!eventTypes) {
        const { data: stored, error: storedError } = await ctx.supabase
          .from('webhooks')
          .select('event_type, event_types')
          .eq('company_id', ctx.companyId!)
          .eq('id', id)
          .maybeSingle()
        if (storedError) return v1ErrorResponse(storedError, ctx.log, { requestId: ctx.requestId })
        const listed = stored ? resolveWebhookEventTypes(stored) : null
        const kept = listed ? refusedEventFamily(listed, (scope) => hasScope(ctx.scopes, scope)) : null
        if (kept) {
          return v1ErrorResponseFromCode('INSUFFICIENT_SCOPE', ctx.log, {
            requestId: ctx.requestId,
            details: {
              required_scope: kept.scope,
              reason: `Sending ${kept.eventTypes.join(', ')} to a new URL requires ${kept.scope} in addition to webhooks:manage.`,
            },
          })
        }
      }
    }

    // Re-enable clears disabled_at/disabled_reason (legitimate operator
    // action after fixing the receiver). Manual disable sets them.
    const { event_type: _eventType, event_types: _eventTypes, ...fields } = body
    const update: Record<string, unknown> = { ...fields }
    if (eventTypes) {
      update.event_type = eventTypes[0]
      update.event_types = eventTypes
    }
    if (body.active === true) {
      update.disabled_at = null
      update.disabled_reason = null
    } else if (body.active === false) {
      update.disabled_at = new Date().toISOString()
      update.disabled_reason = 'manually_disabled'
    }

    if (ctx.dryRun) {
      return dryRunPreview(
        {
          id,
          ...update,
          // A URL change resets verification in the database trigger.
          ...(body.webhook_url !== undefined
            ? { verification_status: 'pending', verified_at: null, verification_grace_ends_at: null }
            : {}),
          would_persist: true,
        },
        { requestId: ctx.requestId, log: ctx.log },
      )
    }

    // Capture prior state for the audit_log old_state field. One extra
    // SELECT: cost is negligible for a manual webhook PATCH and the
    // before/after pair is what makes the audit row reconstructible.
    const { data: prior } = await ctx.supabase
      .from('webhooks')
      .select('name, description, event_type, event_types, webhook_url, active, disabled_at, disabled_reason, verified_at')
      .eq('company_id', ctx.companyId!)
      .eq('id', id)
      .maybeSingle()

    const { data, error } = await ctx.supabase
      .from('webhooks')
      .update(update)
      .eq('company_id', ctx.companyId!)
      .eq('id', id)
      .select(WEBHOOK_DETAIL_COLUMNS)
      .maybeSingle()

    if (error) return v1ErrorResponse(error, ctx.log, { requestId: ctx.requestId })
    if (!data) return v1ErrorResponseFromCode('NOT_FOUND', ctx.log, { requestId: ctx.requestId })

    // V16 audit log: webhook lifecycle event. Record the diff.
    //
    // new_state is populated from the DB-confirmed returned row (`data`)
    // through an explicit field allowlist: NOT from the spread
    // `update` object. Two reasons: (a) the post-UPDATE state is the
    // ground truth, and a future column-level CHECK/trigger that
    // rejects a field would leave the request-body-derived shape
    // misleadingly out of sync (A.8.11 / V16.1.1); (b) the allowlist
    // foreclosures any future widening of PatchWebhookSchema that
    // accidentally pulls a sensitive field into the audit trail.
    const changedFields = Object.keys(body)
    const d = data as Record<string, unknown>
    const { error: auditErr } = await ctx.supabase.from('audit_log').insert({
      user_id: ctx.userId,
      company_id: ctx.companyId,
      action: 'UPDATE',
      table_name: 'webhooks',
      record_id: id,
      actor_id: ctx.apiKeyId ?? null,
      actor_type: ctx.actor.type,
      actor_label: ctx.actor.label ?? null,
      description: `Webhook updated: ${changedFields.join(', ')}`,
      old_state: prior ?? null,
      new_state: {
        name: d.name,
        description: d.description,
        event_type: d.event_type,
        event_types: d.event_types,
        webhook_url: d.webhook_url,
        active: d.active,
        disabled_at: d.disabled_at,
        disabled_reason: d.disabled_reason,
        verified_at: d.verified_at,
      },
    })
    if (auditErr) {
      ctx.log.warn('audit_log insert failed for webhook update', { webhookId: id, code: auditErr.code })
    }

    return ok(withVerificationStatus(data as unknown as VerificationTimestamps), {
      requestId: ctx.requestId,
    })
  },
)

// ──────────────────────────────────────────────────────────────────
// DELETE
// ──────────────────────────────────────────────────────────────────

registerEndpoint({
  operation: 'webhooks.delete',
  method: 'DELETE',
  path: '/api/v1/companies/:companyId/webhooks/:id',
  summary: 'Delete a webhook subscription.',
  description:
    'Hard-deletes the webhook. The delivery audit trail SURVIVES: both terminal (delivered, dead) and non-terminal (pending, failed) delivery rows persist with webhook_id = NULL so the BFNAR 2013:2 kap 8 § behandlingshistorik (7-year retention) for accounting-event deliveries is preserved. Non-terminal rows go dormant (the dispatcher skips them).',
  useWhen: 'You no longer want this webhook to receive events.',
  doNotUseFor:
    'Temporarily pausing delivery: use PATCH with active=false instead so the configuration survives.',
  pitfalls: ['Audit history survives DELETE; only the receiver subscription is removed. To suppress future events without retaining the registration use PATCH active=false.'],
  example: {
    response: {
      data: { deleted: true },
      meta: { request_id: 'req_…', api_version: '2026-05-12' },
    },
  },
  scope: 'webhooks:manage',
  risk: 'medium',
  idempotent: true,
  reversible: false,
  dryRunSupported: false,
  response: { success: NoBodyResponse },
})

export const DELETE = withApiV1<{ params: Promise<{ companyId: string; id: string }> }>(
  'webhooks.delete',
  async (_request, ctx, params) => {
    const { id } = await params.params

    // Atomic delete + returning. One round trip captures both the
    // deletion-confirmation row count and the deleted row's prior state
    // for the audit_log entry: eliminates the pre-read TOCTOU window
    // a separate SELECT introduced (V8.2.1). Idempotent DELETE: a 0-row
    // delete (already-deleted webhook) still returns 204 because the
    // resource is gone, which is the desired end state.
    const { data: deleted, error } = await ctx.supabase
      .from('webhooks')
      .delete()
      .eq('company_id', ctx.companyId!)
      .eq('id', id)
      .select('name, event_type, event_types, webhook_url, active')
      .maybeSingle()

    if (error) return v1ErrorResponse(error, ctx.log, { requestId: ctx.requestId })

    // V16 audit log: webhook lifecycle event. Records the deletion
    // UNCONDITIONALLY. When `deleted` is null (no row matched:
    // idempotent re-delete or cross-tenant id), the audit row still
    // captures the attempt: record_id + actor_id + action + timestamp
    // is the minimum CC6.3 attribution contract; old_state degrades
    // to null.
    const p = deleted as
      | { name: string; event_type: string; event_types: string[]; webhook_url: string; active: boolean }
      | null
    const { error: auditErr } = await ctx.supabase.from('audit_log').insert({
      user_id: ctx.userId,
      company_id: ctx.companyId,
      action: 'DELETE',
      table_name: 'webhooks',
      record_id: id,
      actor_id: ctx.apiKeyId ?? null,
      actor_type: ctx.actor.type,
      actor_label: ctx.actor.label ?? null,
      description: p
        ? `Webhook deleted: "${p.name}" (${p.event_type})`
        : `Webhook delete attempted on missing id=${id} (idempotent or cross-tenant)`,
      old_state: p,
    })
    if (auditErr) {
      ctx.log.warn('audit_log insert failed for webhook delete', { webhookId: id, code: auditErr.code })
    }

    return noContent({ requestId: ctx.requestId })
  },
)
