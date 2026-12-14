/**
 * /api/v1/companies/{companyId}/webhooks: list + create webhook subscriptions.
 *
 * GET: list all webhooks for the company. Secret never exposed.
 * POST: create. Returns the secret EXACTLY ONCE in the response. Idempotent
 *         via Idempotency-Key. Dry-runnable. A new webhook starts with
 *         verification_status 'pending': nothing is delivered until its URL
 *         passes the ownership handshake (lib/webhooks/verification.ts).
 *
 * Phase 6 PR-1 ships the substrate; subsequent commits within this PR will:
 *   - Add full registry metadata (description, useWhen, pitfalls, example).
 *   - Add integration tests under __tests__/.
 *   - Wire the OpenAPI generator's content-type for the secret-once response.
 */

import { z } from 'zod'
import { created, ok } from '@/lib/api/v1/response'
import { dryRunPreview } from '@/lib/api/v1/dry-run'
import { registerEndpoint, dataEnvelope } from '@/lib/api/v1/registry'
import { withApiV1 } from '@/lib/api/v1/with-api-v1'
import { v1ErrorResponse, v1ErrorResponseFromCode, v1ValidationError } from '@/lib/api/v1/errors'
import { readV1JsonBody } from '@/lib/api/v1/body'
import { generateWebhookSecret } from '@/lib/webhooks/signing'
import { validateWebhookUrl } from '@/lib/webhooks/url-guard'
import { API_V1_VERSION } from '@/lib/api/v1/version'
import { hasScope } from '@/lib/auth/api-keys'
import { refusedEventFamily } from '@/lib/webhooks/public-events'
import { DEAD_DELIVERIES_DISABLED_REASON, DEAD_DELIVERY_DISABLE_AFTER_DAYS } from '@/lib/webhooks/dead-streak'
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

// The event type enums are derived from the single catalogue the fan-out
// handler and the docs page also read, so the events an agent can subscribe
// to are exactly the events that get delivered.
const CreateWebhookSchema = z.object({
  event_types: WebhookEventTypeListSchema.optional().describe(
    'Event types this webhook receives, one or more. Required unless event_type is sent.',
  ),
  event_type: WebhookEventTypeSchema.optional().describe(
    'A single event type, accepted for clients written before event_types. When both are sent it must be one of event_types.',
  ),
  // Schema-level guard rejects non-https before the SSRF DNS check runs.
  // The full safety check (private/loopback/link-local/metadata IP rejection)
  // happens at handler time via validateWebhookUrl() because it needs DNS.
  webhook_url: z
    .string()
    .url()
    .max(2048)
    .refine((u) => u.startsWith('https://'), {
      message: 'webhook_url must use https://',
    }),
  name: z.string().min(1).max(120),
  description: z.string().max(500).optional(),
}).superRefine((value, ctx) => {
  refineWebhookEventTypeFields(value, ctx)
  if (!value.event_types && !value.event_type) {
    ctx.addIssue({ code: 'custom', path: ['event_types'], message: 'Send event_types (one or more event types).' })
  }
})

const WebhookSummary = z.object({
  id: z.string().uuid(),
  name: z.string(),
  event_type: z.string().describe('The first of event_types, kept for clients that read a single type.'),
  event_types: z.array(z.string()).describe('Every event type this webhook receives.'),
  webhook_url: z.string(),
  active: z.boolean(),
  api_version_pinned: z.string(),
  disabled_at: z.string().nullable(),
  disabled_reason: z.string().nullable(),
  created_at: z.string(),
  ...WEBHOOK_VERIFICATION_RESPONSE_FIELDS,
})

const WebhookCreated = WebhookSummary.extend({
  /** Secret returned EXACTLY ONCE on creation. Never exposed on list/detail. */
  secret: z.string(),
  description: z.string().nullable(),
})

const WebhooksListResponse = dataEnvelope(z.object({ webhooks: z.array(WebhookSummary) }))

const WEBHOOK_LIST_COLUMNS = `id, name, event_type, event_types, webhook_url, active, api_version_pinned, disabled_at, disabled_reason, created_at, ${WEBHOOK_VERIFICATION_COLUMNS}`

/** Example verification state of a live, verified webhook. */
const EXAMPLE_VERIFIED = {
  verification_status: 'verified' as const,
  verified_at: '2026-05-15T12:01:02Z',
  verification_grace_ends_at: null,
  verification_attempts: 1,
  verification_last_attempt_at: '2026-05-15T12:01:02Z',
  verification_last_error: null,
  verification_next_attempt_at: null,
}

// ──────────────────────────────────────────────────────────────────
// GET: list webhooks
// ──────────────────────────────────────────────────────────────────

registerEndpoint({
  operation: 'webhooks.list',
  method: 'GET',
  path: '/api/v1/companies/:companyId/webhooks',
  summary: 'List webhook subscriptions for a company.',
  description:
    'Returns all webhook subscriptions for the company. The HMAC signing secret is never exposed by this endpoint: it is returned exactly once when the webhook is created.',
  useWhen:
    'You need to enumerate the webhook subscriptions an integration has registered, e.g. to build a UI listing or sync state with an external system.',
  doNotUseFor:
    'Reading delivery history (use GET /webhooks/{id}/deliveries). Reading the secret (it is unrecoverable after the create response: generate a new webhook if lost).',
  pitfalls: [
    `Disabled webhooks (auto-disabled after HTTP 410 or after ${DEAD_DELIVERY_DISABLE_AFTER_DAYS} days in which every delivery died, or manually disabled via PATCH) appear in the list with active=false and a disabled_reason.`,
    "verification_status tells whether events reach the URL: 'verified' and 'grace_period' receive events; 'pending' (new or changed URL) and 'paused' (a pre-verification endpoint whose grace window closed) receive nothing until the URL passes the handshake (POST /webhooks/{id}/verify).",
  ],
  example: {
    response: {
      data: {
        webhooks: [
          {
            id: 'a8f1…',
            name: 'CRM sync',
            event_type: 'invoice.paid',
            event_types: ['invoice.paid', 'credit_note.created'],
            webhook_url: 'https://example.com/hooks/gnubok',
            active: true,
            api_version_pinned: API_V1_VERSION,
            disabled_at: null,
            disabled_reason: null,
            created_at: '2026-05-15T12:00:00Z',
            ...EXAMPLE_VERIFIED,
          },
        ],
      },
      meta: { request_id: 'req_…', api_version: API_V1_VERSION },
    },
  },
  scope: 'webhooks:manage',
  risk: 'low',
  idempotent: true,
  reversible: false,
  dryRunSupported: false,
  response: { success: WebhooksListResponse },
})

export const GET = withApiV1<{ params: Promise<{ companyId: string }> }>(
  'webhooks.list',
  async (_request, ctx) => {
    const { data, error } = await ctx.supabase
      .from('webhooks')
      .select(WEBHOOK_LIST_COLUMNS)
      .eq('company_id', ctx.companyId!)
      .order('created_at', { ascending: false })

    if (error) {
      return v1ErrorResponse(error, ctx.log, { requestId: ctx.requestId })
    }

    // Wrap as `{ webhooks: [...] }` to match the registered
    // WebhooksListResponse schema and the inline example. Use `ok()`
    // (not `paginated()`): the registered schema is an OBJECT envelope,
    // not a top-level list. `paginated()` wraps the value in
    // `{ data, meta }` and would surface as `data: [...]` instead of the
    // documented `data: { webhooks: [...] }`. Cursor pagination on this
    // surface would require a fields-level array under the envelope:     // out of scope for the v1.0 contract since the webhook-count ceiling
    // per company is bounded.
    const now = new Date()
    const webhooks = ((data ?? []) as unknown as VerificationTimestamps[]).map((row) =>
      withVerificationStatus(row, now),
    )
    return ok({ webhooks }, { requestId: ctx.requestId })
  },
)

// ──────────────────────────────────────────────────────────────────
// POST: create webhook
// ──────────────────────────────────────────────────────────────────

registerEndpoint({
  operation: 'webhooks.create',
  method: 'POST',
  path: '/api/v1/companies/:companyId/webhooks',
  summary: 'Register a webhook subscription.',
  description:
    'Creates a webhook subscription for one or more event types (event_types; the single event_type is still accepted). Each delivery carries one event, named by its type field and the X-Gnubok-Event header. The response includes a freshly generated HMAC signing secret, returned EXACTLY ONCE: store it on the receiver side immediately. The webhook is pinned to the current API version on creation; payload shapes for this webhook will not change until you explicitly upgrade. The webhook starts with verification_status \'pending\': no event is delivered until the URL passes the ownership handshake. Accounted POSTs a signed webhook.verification event whose data.object.challenge your endpoint must return as {"challenge": "<value>"} with a 2xx within 10 seconds; call POST /webhooks/{id}/verify once your receiver answers it, or let the automatic attempts (after 1m, 5m, 30m, 2h, 12h, then daily, 8 in all) pick it up.',
  useWhen:
    'You are wiring a downstream integration that needs push notifications instead of polling.',
  doNotUseFor:
    'Subscribing to internal MCP telemetry events (mcp.tool_called etc. are not delivered as webhooks). Replacing an existing webhook URL: use PATCH instead.',
  pitfalls: [
    'The secret is returned exactly once. If lost, rotate it with POST /webhooks/{id}/rotate-secret: a fresh secret is issued in place, the webhook id and delivery history are kept.',
    'Listing salary_run.* or agi.generated in event_types requires payroll:read in addition to webhooks:manage, as for a single event_type. Listing company_question.* requires agent:read the same way, and pending_operation.* requires pending_operations:read.',
    "A receiver that missed deliveries replays them from the webhook's delivery log: GET /webhooks/{id}/deliveries lists every delivery queued for it, newest first, and POST /webhook-deliveries/{id}/retry sends a dead or delivered one of the last 30 days again as a new delivery with its own X-Gnubok-Delivery id. An event that fired while the webhook was disabled, pending or paused was never queued and is not in the log.",
    "GET /api/events (scope events:read) serves every deliverable event type from a sequence cursor, also the events no webhook was sent, but for one company only: the key's default company, whatever other companies the key reaches. It is not part of /api/v1 or the OpenAPI document at /api/v1/openapi.json. Across several companies, catch up through each webhook's delivery log.",
    'Delivery is at-least-once with exponential backoff (1m / 5m / 30m / 2h / 12h / 24h / 48h). Receivers MUST be idempotent.',
    'HTTP 410 from your receiver auto-disables the webhook (sets active=false + disabled_reason).',
    `A webhook whose deliveries have all died for ${DEAD_DELIVERY_DISABLE_AFTER_DAYS} days, with no change to it in that time, is auto-disabled too (disabled_reason ${DEAD_DELIVERIES_DISABLED_REASON}); PATCH active=true switches it back on and starts a fresh ${DEAD_DELIVERY_DISABLE_AFTER_DAYS} days.`,
    "Events emitted while verification_status is 'pending' are not delivered later: they are skipped, as for a disabled webhook. Verify before you depend on the webhook.",
  ],
  example: {
    request: {
      event_types: ['invoice.paid', 'credit_note.created'],
      webhook_url: 'https://example.com/hooks/gnubok',
      name: 'CRM sync',
    },
    response: {
      data: {
        id: 'a8f1…',
        name: 'CRM sync',
        event_type: 'invoice.paid',
        event_types: ['invoice.paid', 'credit_note.created'],
        webhook_url: 'https://example.com/hooks/gnubok',
        active: true,
        api_version_pinned: API_V1_VERSION,
        disabled_at: null,
        disabled_reason: null,
        secret: 'whsec_…',
        description: null,
        created_at: '2026-05-15T12:00:00Z',
        verification_status: 'pending',
        verified_at: null,
        verification_grace_ends_at: null,
        verification_attempts: 0,
        verification_last_attempt_at: null,
        verification_last_error: null,
        verification_next_attempt_at: '2026-05-15T12:00:00Z',
      },
      meta: { request_id: 'req_…', api_version: API_V1_VERSION },
    },
  },
  scope: 'webhooks:manage',
  risk: 'low',
  idempotent: true,
  reversible: true,
  dryRunSupported: true,
  request: { body: CreateWebhookSchema },
  response: { success: dataEnvelope(WebhookCreated) },
})

export const POST = withApiV1<{ params: Promise<{ companyId: string }> }>(
  'webhooks.create',
  async (request, ctx) => {
    const rawBodyResult = await readV1JsonBody(request, ctx)
    if (!rawBodyResult.ok) return rawBodyResult.response
    const rawBody = rawBodyResult.body

    const parsed = CreateWebhookSchema.safeParse(rawBody)
    if (!parsed.success) return v1ValidationError(ctx, parsed.error)
    const body = parsed.data
    // The schema refuses a body with neither field, so this is never null.
    const eventTypes = resolveWebhookEventTypes(body)!

    // Elevated-scope check for high-sensitivity payloads. Subscribing to
    // salary_run.* or agi.generated routes personnummer + lönesummor +
    // skatteavdrag to an external receiver: a payroll-grade exposure.
    // Require BOTH webhooks:manage AND payroll:read so a key minted only
    // for webhook management can't reach the payroll surface. Any listed
    // payroll type triggers it. The families and their scopes are
    // SCOPED_EVENT_FAMILIES (lib/webhooks/public-events.ts): company_question.*
    // needs agent:read the same way, the scope the question list is read with,
    // and pending_operation.* pending_operations:read.
    const refused = refusedEventFamily(eventTypes, (scope) => hasScope(ctx.scopes, scope))
    if (refused) {
      return v1ErrorResponseFromCode('INSUFFICIENT_SCOPE', ctx.log, {
        requestId: ctx.requestId,
        // Art.5(1)(f): don't echo the API key's granted_scopes set back to
        // the caller. The required_scope alone tells them what to add;
        // surfacing the full grant leaks the key's capability surface
        // both to the caller (acceptable) and to any log path that
        // captures the error envelope (not acceptable).
        details: {
          required_scope: refused.scope,
          reason: `Subscribing to ${refused.eventTypes.join(', ')} requires ${refused.scope} in addition to webhooks:manage.`,
        },
      })
    }

    // SSRF guard: resolve hostname, reject private/loopback/link-local/CGNAT/
    // metadata addresses. Runs BEFORE the secret is generated and BEFORE
    // dry-run preview so a caller can't probe internal hostnames via repeated
    // dry-run calls. Re-checked at dispatch time as defense in depth.
    const urlCheck = await validateWebhookUrl(body.webhook_url)
    if (!urlCheck.ok) {
      return v1ErrorResponseFromCode('VALIDATION_ERROR', ctx.log, {
        requestId: ctx.requestId,
        details: { field: 'webhook_url', reason: urlCheck.reason, message: urlCheck.detail },
      })
    }

    if (ctx.dryRun) {
      return dryRunPreview(
        {
          id: null,
          name: body.name,
          event_type: eventTypes[0],
          event_types: eventTypes,
          webhook_url: body.webhook_url,
          active: true,
          api_version_pinned: API_V1_VERSION,
          disabled_at: null,
          disabled_reason: null,
          // Never generate or echo a secret on dry-run.
          secret: null,
          description: body.description ?? null,
          created_at: null,
          verification_status: 'pending',
          verified_at: null,
          verification_grace_ends_at: null,
        },
        { requestId: ctx.requestId, log: ctx.log },
      )
    }

    const secret = `whsec_${generateWebhookSecret()}`

    // No user_id field on the webhooks table: the column never existed
    // in the automation_webhooks predecessor (20260415000000_schema_sync.sql)
    // and webhooks_v2 (20260515170000) didn't add it. Actor attribution
    // lives on created_by_api_key_id instead (which leads back to the
    // owning user via api_keys.user_id).
    const { data, error } = await ctx.supabase
      .from('webhooks')
      .insert({
        company_id: ctx.companyId!,
        name: body.name,
        description: body.description ?? null,
        event_type: eventTypes[0],
        event_types: eventTypes,
        webhook_url: body.webhook_url,
        secret,
        api_version_pinned: API_V1_VERSION,
        created_by_api_key_id: ctx.apiKeyId ?? null,
        active: true,
      })
      .select(`${WEBHOOK_LIST_COLUMNS}, description`)
      .single()

    if (error) {
      return v1ErrorResponse(error, ctx.log, { requestId: ctx.requestId })
    }

    // V16 audit log: webhook lifecycle event. Records creation + actor
    // attribution. new_state captures the row WITHOUT the secret (signing
    // material must not land in the audit trail). A failed audit write
    // is logged structurally so SIEM tooling can alert on the gap
    // (CC7.2): we don't roll back the create on audit failure because
    // the webhook itself is already persisted.
    const created_row = data as Record<string, unknown> & { id: string }
    const { error: auditErr } = await ctx.supabase.from('audit_log').insert({
      user_id: ctx.userId,
      company_id: ctx.companyId,
      action: 'INSERT',
      table_name: 'webhooks',
      record_id: created_row.id,
      actor_id: ctx.apiKeyId ?? null,
      actor_type: ctx.actor.type,
      actor_label: ctx.actor.label ?? null,
      description: `Webhook created: "${body.name}" → ${body.webhook_url} (${eventTypes.join(', ')})`,
      new_state: {
        name: body.name,
        event_type: eventTypes[0],
        event_types: eventTypes,
        webhook_url: body.webhook_url,
        api_version_pinned: API_V1_VERSION,
        active: true,
      },
    })
    if (auditErr) {
      ctx.log.warn('audit_log insert failed for webhook create', {
        webhookId: created_row.id,
        code: auditErr.code,
      })
    }

    // Secret returned exactly once. Caller must persist it on the receiver
    // side: Accounted will not surface it on any subsequent endpoint.
    // Cache-Control: no-store mirrors the rotate-secret response (A.8.12 /
    // Art.25) so no intermediary (CDN / proxy / gateway log / browser
    // cache) persists the secret beyond the direct response chain.
    return created(
      { ...withVerificationStatus(created_row as unknown as VerificationTimestamps), secret },
      {
        requestId: ctx.requestId,
        headers: {
          'Cache-Control': 'no-store, no-cache, must-revalidate, private',
          Pragma: 'no-cache',
        },
      },
    )
  },
  { requireIdempotencyKey: true },
)
