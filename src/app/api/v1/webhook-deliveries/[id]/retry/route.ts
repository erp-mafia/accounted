/**
 * /api/v1/webhook-deliveries/{id}/retry: POST :retry verb.
 *
 * Re-enqueues a `dead` delivery by INSERTing a fresh row pointing at the
 * same payload, NOT by mutating the dead row in place (the immutability
 * trigger blocks that). The new row enters `pending` and the dispatcher
 * picks it up at next-minute boundary.
 *
 * Live (`pending` / `in_flight` / `failed`) deliveries cannot be retried
 * via this endpoint: the dispatcher already retries failed ones, and the
 * other states aren't terminal. Only `dead` (and `delivered`, for callers
 * that explicitly want to redeliver a message) qualify.
 *
 * The route lives outside the /companies/{companyId}/ tree because callers
 * referencing a delivery already have its id; nesting under company would
 * force the receiver-debugging UI to round-trip company resolution from
 * the delivery id. Tenancy is still enforced: the route resolves the
 * delivery's company_id from the row and runs the wrapper's company gate on
 * it (`ctx.checkCompanyAccess`): membership, the key's company allowlist,
 * and the write refusals for a viewer role or read-only key access.
 */

import { z } from 'zod'
import { ok } from '@/lib/api/v1/response'
import { registerEndpoint, dataEnvelope } from '@/lib/api/v1/registry'
import { type ApiV1Context, claimV1IdempotencyKey, v1RequestHash, withApiV1 } from '@/lib/api/v1/with-api-v1'
import type { IdempotencyClaim } from '@/lib/api/idempotency'
import { v1ErrorResponse, v1ErrorResponseFromCode } from '@/lib/api/v1/errors'
import { kickWebhookDispatch } from '@/lib/webhooks/dispatch-kick'
import { minimisePayload } from '@/lib/webhooks/handler'
import { refusedEventFamily } from '@/lib/webhooks/public-events'
import { validateWebhookUrl } from '@/lib/webhooks/url-guard'
import { verificationAllowsDelivery, webhookVerificationStatus } from '@/lib/webhooks/verification'
import { hasScope } from '@/lib/auth/api-keys'

registerEndpoint({
  operation: 'webhook_deliveries.retry',
  method: 'POST',
  path: '/api/v1/webhook-deliveries/:id/retry',
  summary: 'Retry a webhook delivery.',
  description:
    'Re-enqueues a dead (or delivered) delivery as a fresh pending row. The new delivery references the same webhook + payload; the dispatcher is kicked at once, and the per-minute cron picks it up if that attempt is missed. The original row is preserved in the audit log.',
  useWhen:
    'After a receiver outage you want to replay deliveries that died, or after fixing a receiver-side bug you want to redeliver a successful one.',
  doNotUseFor:
    'Retrying live deliveries (pending / in_flight / failed): the dispatcher is already managing them.',
  pitfalls: [
    'Retrying a delivered delivery causes the receiver to see the event twice, under a new X-Gnubok-Delivery id, so deduplicating on that header does not catch it. The replay repeats the original\'s type and data.object, and no delivery carries an id of the event itself: make the handler idempotent on the event (apply the record in data.object by its id, or key work that must run once on type together with data.object).',
    'Every call queues a new delivery with its own X-Gnubok-Delivery id. Send an Idempotency-Key: a repeat with the same key answers the first call\'s webhook_delivery_id (Idempotent-Replayed: true) instead of queueing another.',
    "The webhook must be deliverable: an endpoint whose verification_status is 'pending' or 'paused' answers 409 WEBHOOK_NOT_VERIFIED until it passes POST /webhooks/{id}/verify.",
    'A delivery is not sent again once names, addresses and other text have left its payload, which a nightly run does after it is 30 days old: 400 VALIDATION_ERROR, details.field created_at. Read the records it names instead.',
  ],
  example: {
    response: {
      data: {
        webhook_delivery_id: 'wh_dlv_NEW',
        status: 'pending',
      },
      meta: { request_id: 'req_…', api_version: '2026-05-12' },
    },
  },
  // Special-case scope: this endpoint lives outside the companies/ tree
  // but still belongs to the webhooks domain. Add to lib/auth/scopes.ts in
  // the same commit as the v1 wiring.
  scope: 'webhooks:manage',
  risk: 'medium',
  idempotent: false,
  reversible: false,
  dryRunSupported: false,
  response: {
    success: dataEnvelope(z.object({
      webhook_delivery_id: z.string().uuid(),
      status: z.literal('pending'),
    })),
  },
})

type OriginalDelivery = {
  id: string
  webhook_id: string
  company_id: string
  event_type: string
  payload: Record<string, unknown>
  previous_attributes: Record<string, unknown> | null
  api_version: string
  status: 'pending' | 'in_flight' | 'delivered' | 'failed' | 'dead'
  personal_details_removed_at: string | null
}

export const POST = withApiV1<{ params: Promise<{ id: string }> }>(
  'webhook_deliveries.retry',
  async (request, ctx, params) => {
    const { id } = await params.params

    // Fetch the original delivery and its company to enforce tenancy.
    const { data: original, error: lookupErr } = await ctx.supabase
      .from('webhook_deliveries')
      .select('id, webhook_id, company_id, event_type, payload, previous_attributes, api_version, status, personal_details_removed_at')
      .eq('id', id)
      .maybeSingle()

    if (lookupErr) return v1ErrorResponse(lookupErr, ctx.log, { requestId: ctx.requestId })
    if (!original) return v1ErrorResponseFromCode('NOT_FOUND', ctx.log, { requestId: ctx.requestId })

    const o = original as OriginalDelivery

    // Tenancy check: the wrapper does not have a companyId from the URL
    // here (deliberate; see file header), so run its company gate on the
    // delivery's company. A non-member and a company outside the key's
    // allowlist both get the same 404 as an unknown delivery id.
    const denied = await ctx.checkCompanyAccess(o.company_id)
    if (denied) return denied

    // Idempotency-Key. The wrapper's claim is keyed by the URL :companyId,
    // which this route does not have, so it claims here, keyed by the
    // delivery's company once the gate above has passed. Each retry inserts
    // a NEW delivery row with its own X-Gnubok-Delivery id, so a repeated
    // call is a second delivery the receiver cannot tell apart; a repeat
    // with the same key answers the first retry's delivery instead, and one
    // sent while the first still runs answers 409 IDEMPOTENCY_KEY_IN_PROGRESS.
    // The route takes no body, so the hash is method + path.
    const idempotencyKey = ctx.idempotencyKey
    let claim: IdempotencyClaim | null = null
    if (idempotencyKey) {
      const claimed = await claimV1IdempotencyKey(
        ctx.supabase,
        {
          userId: ctx.userId,
          companyId: o.company_id,
          scope: 'api_route',
          key: idempotencyKey,
          requestHash: v1RequestHash(request, null, false),
        },
        ctx,
      )
      if ('response' in claimed) return claimed.response
      claim = claimed.claim
    }

    let response: Response
    try {
      response = await queueRedelivery(ctx, o)
    } catch (err) {
      await claim?.release()
      throw err
    }
    // Only a queued delivery is stored. A refusal (not retryable, missing
    // scope, webhook gone, disabled or unverified) stores nothing, so a
    // retry with the same key is judged again, as before.
    if (claim) {
      if (response.ok) await claim.complete('success', (await response.clone().json()) as Record<string, unknown>)
      else await claim.release()
    }
    return response
  },
  { handlerIdempotency: true },
)

/**
 * Everything the retry checks and writes once the key (if any) is held: the
 * delivery's state, the scope its event family needs, the webhook itself, its
 * URL, then the new pending row. Returns the response; the caller settles the
 * key.
 */
async function queueRedelivery(ctx: ApiV1Context, o: OriginalDelivery): Promise<Response> {
  if (o.status !== 'dead' && o.status !== 'delivered') {
    return v1ErrorResponseFromCode('VALIDATION_ERROR', ctx.log, {
      requestId: ctx.requestId,
      details: {
        field: 'status',
        message: `Only dead or delivered deliveries can be retried (current: ${o.status}).`,
      },
    })
  }

  // Once a delivery is 30 days old, the nightly run takes names, addresses
  // and other text out of its payload (remove_event_personal_details, which
  // alone defines the 30 days). Sent again, the event would reach the receiver
  // with those fields null, as if they had been cleared, so it is not sent:
  // the records it names are read instead. Until that run the payload is
  // whole and is sent as before, as GET /api/events serves an event in full
  // until the same run.
  if (o.personal_details_removed_at) {
    return v1ErrorResponseFromCode('VALIDATION_ERROR', ctx.log, {
      requestId: ctx.requestId,
      details: {
        field: 'created_at',
        message:
          'This delivery is more than 30 days old and names, addresses and other text have left its payload, so it is not sent again. Read the records it names instead.',
      },
    })
  }

  // Mirror the create-route elevated-scope gate. A key with only
  // webhooks:manage must NOT be able to re-emit a salary_run.* / agi.*
  // payload: those carry personnummer, lönesummor, skatteavdrag, and
  // the original create call required webhooks:manage AND payroll:read.
  // Retry checks the SAME pair against the CALLING key's scopes (which
  // may differ from the key that created the webhook in the first place).
  // The families and their scopes are the ones create asks
  // (SCOPED_EVENT_FAMILIES): company_question.* needs agent:read and
  // pending_operation.* needs pending_operations:read.
  const refused = refusedEventFamily([o.event_type], (scope) => hasScope(ctx.scopes, scope))
  if (refused) {
    return v1ErrorResponseFromCode('INSUFFICIENT_SCOPE', ctx.log, {
      requestId: ctx.requestId,
      details: {
        required_scope: refused.scope,
        reason: `Retrying ${o.event_type} requires ${refused.scope} in addition to webhooks:manage.`,
      },
    })
  }

  // Re-verify that the parent webhook still exists, still belongs to the
  // delivery's company, and is still active immediately before INSERT.
  // Closes the TOCTOU window between the membership check above and the
  // INSERT: without this a webhook deleted in between would have its
  // retry land in webhook_deliveries with a now-dangling webhook_id, and
  // a webhook re-registered to a different company in between would let
  // the caller redeliver an event to a webhook they never created.
  const { data: webhook, error: webhookErr } = await ctx.supabase
    .from('webhooks')
    .select('id, webhook_url, active, disabled_at, verified_at, verification_grace_ends_at')
    .eq('id', o.webhook_id)
    .eq('company_id', o.company_id)
    .maybeSingle()

  if (webhookErr) return v1ErrorResponse(webhookErr, ctx.log, { requestId: ctx.requestId })
  if (!webhook) {
    // The original webhook no longer exists or is no longer in this
    // company. There's nothing to redeliver to. 404, not VALIDATION_ERROR:
    // the resource the caller targeted is genuinely gone.
    return v1ErrorResponseFromCode('NOT_FOUND', ctx.log, { requestId: ctx.requestId })
  }
  const w = webhook as {
    id: string
    webhook_url: string
    active: boolean
    disabled_at: string | null
    verified_at: string | null
    verification_grace_ends_at: string | null
  }
  if (!w.active || w.disabled_at) {
    return v1ErrorResponseFromCode('VALIDATION_ERROR', ctx.log, {
      requestId: ctx.requestId,
      details: { field: 'webhook.active', message: 'Webhook is disabled: re-enable before retrying.' },
    })
  }

  // Ownership gate (ADA CASA 7.1.2): a replay is a delivery, so it needs a
  // verified endpoint (or one still inside its legacy grace window).
  if (!verificationAllowsDelivery(w)) {
    return v1ErrorResponseFromCode('WEBHOOK_NOT_VERIFIED', ctx.log, {
      requestId: ctx.requestId,
      details: { verification_status: webhookVerificationStatus(w) },
    })
  }

  // Re-run the SSRF guard against the webhook's CURRENT url. The URL
  // may have changed via PATCH between the original delivery and this
  // retry call. The dispatch-time guard would catch a malicious URL
  // eventually, but allowing the INSERT first means a poisoned row
  // sits in the queue until the next cron tick. Validating here closes
  // the window: the retry refuses up-front and the audit trail gets
  // a clean VALIDATION_ERROR rather than a deferred dispatch-time
  // 'dead' row with reason='url_unsafe'.
  const urlCheck = await validateWebhookUrl(w.webhook_url)
  if (!urlCheck.ok) {
    return v1ErrorResponseFromCode('VALIDATION_ERROR', ctx.log, {
      requestId: ctx.requestId,
      details: { field: 'webhook.webhook_url', reason: urlCheck.reason, message: urlCheck.detail },
    })
  }

  // Re-run the data-minimisation projection on the original payload
  // before re-enqueueing. If the original delivery predates a
  // minimisePayload tightening (e.g. a future projection drops more
  // fields), the retry must not silently re-deliver the unminimised
  // shape. Idempotent on already-minimised payloads.
  const minimised = minimisePayload(o.payload)

  const { data: replay, error: insertErr } = await ctx.supabase
    .from('webhook_deliveries')
    .insert({
      webhook_id: o.webhook_id,
      company_id: o.company_id,
      event_type: o.event_type,
      payload: minimised,
      previous_attributes: o.previous_attributes,
      api_version: o.api_version,
      // Link the retry to the API request that triggered it. The
      // original delivery's request_id is preserved on its own audit
      // row; the retry gets a fresh correlation pointing at the
      // :retry call.
      request_id: ctx.requestId,
    })
    .select('id')
    .single()

  if (insertErr || !replay) {
    return v1ErrorResponse(insertErr ?? new Error('insert returned no row'), ctx.log, {
      requestId: ctx.requestId,
    })
  }

  // Deliver now rather than on the next cron tick (#1201). A manual retry
  // is someone watching a failed delivery and asking for it again; the
  // cron stays the path for the automatic backoff retries.
  kickWebhookDispatch()

  return ok(
    { webhook_delivery_id: (replay as { id: string }).id, status: 'pending' as const },
    { requestId: ctx.requestId },
  )
}
