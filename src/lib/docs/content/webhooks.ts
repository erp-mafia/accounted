import {
  PUBLIC_WEBHOOK_EVENT_GROUPS,
  type PublicWebhookEventGroup,
} from '@/lib/webhooks/public-events'
import { DEAD_DELIVERIES_DISABLED_REASON, DEAD_DELIVERY_DISABLE_AFTER_DAYS } from '@/lib/webhooks/dead-streak'

/**
 * The "Event types" section, rendered from the same catalogue the fan-out
 * handler subscribes to and the v1 create schema validates against.
 */
function renderEventTypes(): string {
  return PUBLIC_WEBHOOK_EVENT_GROUPS.map((group: PublicWebhookEventGroup) => {
    const heading = group.note ? `**${group.title}** *(${group.note})*` : `**${group.title}**`
    const lines = group.events.map((event) =>
      event.description ? `- \`${event.type}\`: ${event.description}` : `- \`${event.type}\``,
    )
    return [heading, ...lines].join('\n')
  }).join('\n\n')
}

export const WEBHOOKS_MD = `# Webhooks

> Receive HMAC-signed POST notifications when state changes in Accounted: invoices paid, journal entries committed, periods locked, salary runs booked, AGI files generated. At-least-once delivery with exponential backoff over ~87 hours (about 3.6 days).

If you've used [Stripe webhooks](https://docs.stripe.com/webhooks), the model is identical: subscribe a URL to one or more event types, Accounted POSTs each event with a signed JSON body, your receiver returns 2xx to acknowledge. The signature header format and retry policy are the same. The event types are gnubok-specific.

## Lifecycle

1. **Register a receiver** with [\`POST /api/v1/companies/{companyId}/webhooks\`](/docs/api/reference/webhooks#post-webhooks-create), listing the events it should receive in \`event_types\` (one or more; the single \`event_type\` is still accepted). Every delivery carries one event, named by \`type\` and \`X-Gnubok-Event\`. Change the list later with \`PATCH\` (\`event_types\` replaces it). The response includes an HMAC signing secret returned **exactly once**: store it on the receiver side immediately. If you lose it, rotate it with [\`POST /api/v1/companies/{companyId}/webhooks/{webhookId}/rotate-secret\`](/docs/api/reference/webhooks#post-webhooks-rotate_secret): a fresh secret is issued in place and the old one is invalidated immediately, with no change to the webhook's id or delivery history.
2. **Prove you own the URL.** A new webhook starts with \`verification_status: "pending"\` and receives nothing until its URL passes the [verification handshake](#endpoint-verification): Accounted POSTs a signed \`webhook.verification\` event and your receiver answers with the challenge it contains. Run it with [\`POST /api/v1/companies/{companyId}/webhooks/{webhookId}/verify\`](/docs/api/reference/webhooks#post-webhooks-verify) once your receiver handles it.
3. **Accounted emits events** internally (e.g. an invoice is marked paid via the dashboard or another API call). The webhook handler enqueues a delivery row.
4. **The dispatcher runs immediately after the event**, signs the payload with HMAC-SHA256, and POSTs to your URL with a 10-second timeout. A cron sweep every minute picks up anything the immediate pass did not get to, so first-attempt latency is normally a second or two but is never guaranteed to be: treat delivery as prompt, not synchronous.
5. **Your receiver verifies the signature**, processes the event idempotently, and returns 2xx.
6. **Failed deliveries retry** at \`1m / 5m / 30m / 2h / 12h / 24h / 48h\` (7 retries, ~87 hours total, about 3.6 days). After all attempts the delivery is marked \`dead\`. HTTP 410 from your receiver short-circuits to \`dead\` immediately and **auto-disables** the webhook; so do ${DEAD_DELIVERY_DISABLE_AFTER_DAYS} days in which every delivery died.

## Endpoint verification

Before Accounted delivers events to a URL, the URL has to show that whoever runs it wants them. This is a challenge-response handshake, required for every new webhook and whenever \`webhook_url\` changes.

**The request.** Accounted POSTs to your \`webhook_url\` exactly like a delivery: same headers, same \`X-Gnubok-Signature\` (signed with the webhook's own secret, so verify it as usual), same envelope. \`X-Gnubok-Event\` and \`type\` are \`webhook.verification\`, and \`data.object\` carries a random challenge:

\`\`\`json
{
  "id": "5b0e8c1e-3f5a-4d0c-9d7e-2a61c1f0b9a4",
  "type": "webhook.verification",
  "api_version": "2026-05-12",
  "created": 1778846400,
  "data": {
    "object": {
      "webhook_id": "a8f1e4c2-3b5d-4e6f-8a90-1b2c3d4e5f60",
      "challenge": "k3JvNfQm7Zx2cW8pLr5TbY1uHs9DgE4aVq6oMn0iXtA"
    }
  },
  "previous_attributes": null
}
\`\`\`

**The answer.** Within 10 seconds, without a redirect, respond with any \`2xx\` status and a JSON body whose top-level \`challenge\` is the value you received:

\`\`\`json
{ "challenge": "k3JvNfQm7Zx2cW8pLr5TbY1uHs9DgE4aVq6oMn0iXtA" }
\`\`\`

The challenge is nested in the request but must come back at the top level: echoing the request body back does not pass. The response is read up to 4 KB; the \`Content-Type\` is not checked. Anything else (another status, a timeout, a redirect, no or a different \`challenge\`) fails the attempt and nothing is delivered.

**When it runs.** Call [\`POST /webhooks/{webhookId}/verify\`](/docs/api/reference/webhooks#post-webhooks-verify) to run it immediately: \`200\` with \`verification_status: "verified"\` on a pass, \`422 WEBHOOK_VERIFICATION_FAILED\` with \`details.reason\` on a failure (one call per webhook per 10 seconds; faster repeats get \`429\`). Accounted also tries on its own after 1 minute, 5 minutes, 30 minutes, 2 hours, 12 hours, then daily, 8 attempts in all for a new or changed URL. Each attempt carries a fresh challenge and a fresh \`X-Gnubok-Delivery\` id.

**Where you see it.** Every webhook read returns \`verification_status\`, \`verified_at\`, \`verification_grace_ends_at\`, \`verification_attempts\`, \`verification_last_attempt_at\`, \`verification_last_error\` and \`verification_next_attempt_at\`:

| \`verification_status\` | Events delivered? | Meaning |
|---|---|---|
| \`verified\` | yes | The current URL passed the handshake. |
| \`pending\` | no | A new URL, or one changed with \`PATCH\`, that has not passed yet. Events in the meantime are skipped, as for a disabled webhook, not delivered later. |
| \`grace_period\` | yes | A webhook that existed before verification was introduced (2026-09). It keeps receiving events until \`verification_grace_ends_at\`, 30 days after the change went live, while Accounted attempts the handshake daily. |
| \`paused\` | no | The same webhook after its grace window closed without a pass. Deliveries already queued are withheld (\`error: endpoint_unverified\`) and retry on the normal schedule; pass the handshake to resume. |

\`POST /webhooks/{webhookId}/test\` and \`POST /webhook-deliveries/{deliveryId}/retry\` send events, so they answer \`409 WEBHOOK_NOT_VERIFIED\` for a \`pending\` or \`paused\` webhook. Changing \`webhook_url\` resets verification (and ends any grace window): have the new receiver answer \`webhook.verification\` before you switch.

## Event types

The following event types are deliverable as webhooks. Listing a type that requires elevated scope (\`salary_run.*\` and \`agi.*\` need \`payroll:read\`; \`company_question.*\` need \`agent:read\`; \`pending_operation.*\` need \`pending_operations:read\`) returns \`INSUFFICIENT_SCOPE\` at registration time, and when \`PATCH\` sets it.

${renderEventTypes()}

## Payload shape

Every delivery wraps the event in a Stripe-style envelope:

\`\`\`json
{
  "id": "d290f1ee-6c54-4b01-90e6-d701748f0851",
  "type": "invoice.paid",
  "api_version": "2026-05-12",
  "created": 1778846400,
  "data": {
    "object": {
      "invoice": { "id": "...", "invoice_number": "2026-0042", "total": 12500.00, ... },
      "paymentAmount": 12500.00,
      "paymentDate": "2026-05-15",
      "companyId": "..."
    }
  },
  "previous_attributes": null
}
\`\`\`

- \`id\` matches the \`webhook_delivery_id\` you can poll at [\`GET /api/v1/companies/{companyId}/webhooks/{webhookId}/deliveries\`](/docs/api/reference/webhooks#get-webhooks-deliveries-list).
- \`api_version\` is the version pinned to your webhook at creation time. Payload shapes for *your* webhook will not change until you explicitly upgrade.
- \`previous_attributes\` is reserved for a future field-diff feature and is currently always \`null\` for every event type.
- \`data.object\` never carries personnummer or internal user ids, at any depth: \`personal_number\`, \`personnummer\`, \`deduction_personnummer_encrypted\`, \`deduction_personnummer_last4\`, \`deduction_buyers\`, \`personnummer_encrypted\`, \`personnummer_last4\`, \`user_id\` and \`userId\` are removed from the event and from every nested row (an \`invoice.created\` invoice's \`customer\` and \`items\` included). \`GET /api/events\` returns the same projection.

## Request headers

Every outbound POST carries:

\`\`\`
POST /your-receiver-url HTTP/1.1
Content-Type: application/json
User-Agent: gnubok-webhook/1
X-Gnubok-Signature: t=1778846400,v1=2f5c...
X-Gnubok-Event: invoice.paid
X-Gnubok-Delivery: d290f1ee-6c54-4b01-90e6-d701748f0851
X-Gnubok-Api-Version: 2026-05-12
X-Request-Id: whdel_d290f1ee-6c54-4b01-90e6-d701748f0851
\`\`\`

The \`X-Gnubok-Delivery\` header is the canonical correlation id: log it on receipt and use it to deduplicate the dispatcher's retries (deliveries are at-least-once, so the same delivery id may arrive more than once after a network blip). A replay through the retry endpoint is a new delivery with a new id, which this header does not catch: see *Delivery debugging*.

## Verifying signatures

The signature header has the format \`t=<unix-seconds>,v1=<hex-HMAC-SHA256>\`. The signed payload is \`\${t}.\${rawBody}\`: the timestamp is included so receivers can implement a replay window (we recommend rejecting deliveries with \`t\` more than 5 minutes old).

You **must** verify the signature on every delivery before processing it. Without verification, anyone who learns your URL can forge events.

### Node.js

\`\`\`javascript
import crypto from 'node:crypto'
import express from 'express'

const app = express()
const SECRET = process.env.GNUBOK_WEBHOOK_SECRET // whsec_...

// Important: capture the RAW body before any JSON parsing: the signature
// is computed against the exact bytes Accounted sent, not a re-serialised JSON.
app.post(
  '/webhook',
  express.raw({ type: 'application/json' }),
  (req, res) => {
    const sigHeader = req.header('x-gnubok-signature') ?? ''
    const rawBody = req.body.toString('utf8')

    if (!verifySignature(rawBody, sigHeader, SECRET)) {
      return res.status(400).send('invalid signature')
    }

    const event = JSON.parse(rawBody)
    // Ownership handshake: echo the challenge at the top level.
    if (event.type === 'webhook.verification') {
      return res.status(200).json({ challenge: event.data.object.challenge })
    }
    // Idempotency: process the delivery id once.
    if (alreadyProcessed(event.id)) return res.status(200).send('ok')
    handleEvent(event)
    return res.status(200).send('ok')
  },
)

function verifySignature(body, header, secret) {
  const parts = Object.fromEntries(
    header.split(',').map((p) => p.split('=', 2)),
  )
  const t = Number.parseInt(parts.t, 10)
  const v1 = parts.v1
  if (!t || !v1) return false

  // Reject deliveries older than 5 minutes: replay protection.
  const ageSec = Math.floor(Date.now() / 1000) - t
  if (Math.abs(ageSec) > 300) return false

  const expected = crypto
    .createHmac('sha256', secret)
    .update(\`\${t}.\${body}\`)
    .digest('hex')

  // Constant-time comparison.
  const expectedBuf = Buffer.from(expected, 'hex')
  const actualBuf = Buffer.from(v1, 'hex')
  if (expectedBuf.length !== actualBuf.length) return false
  return crypto.timingSafeEqual(expectedBuf, actualBuf)
}
\`\`\`

### Python

\`\`\`python
import hmac
import hashlib
import json
import os
import time
from flask import Flask, request, abort

app = Flask(__name__)
SECRET = os.environ["GNUBOK_WEBHOOK_SECRET"].encode("utf-8")  # whsec_...

@app.post("/webhook")
def webhook():
    raw_body = request.get_data()  # bytes: must be the raw request body
    sig_header = request.headers.get("X-Gnubok-Signature", "")

    if not verify_signature(raw_body, sig_header, SECRET):
        abort(400, "invalid signature")

    event = json.loads(raw_body)
    # Ownership handshake: echo the challenge at the top level.
    if event["type"] == "webhook.verification":
        return {"challenge": event["data"]["object"]["challenge"]}, 200
    if already_processed(event["id"]):
        return "", 200
    handle_event(event)
    return "", 200


def verify_signature(body: bytes, header: str, secret: bytes) -> bool:
    parts = dict(p.split("=", 1) for p in header.split(","))
    try:
        t = int(parts["t"])
        v1 = parts["v1"]
    except (KeyError, ValueError):
        return False

    # Replay protection: 5-minute window.
    if abs(int(time.time()) - t) > 300:
        return False

    signed = f"{t}.".encode("utf-8") + body
    expected = hmac.new(secret, signed, hashlib.sha256).hexdigest()
    return hmac.compare_digest(expected, v1)
\`\`\`

### Common pitfalls

- **Using parsed JSON instead of raw bytes.** Re-serialising the body (\`JSON.stringify(req.body)\`) produces different bytes than Accounted sent: the signature won't match. Capture the raw body before any framework parses it.
- **Forgetting the timestamp window.** Without checking \`t\`, an attacker who captured one signed payload can replay it forever. 5 minutes is our recommended window; tighten if your clock skew is small.
- **Treating retries as duplicates of failure.** Retries arrive when *we* didn't get a 2xx. A 200 response that arrives slowly may not reach us in time and we'll retry: your receiver sees the same \`X-Gnubok-Delivery\` twice. Idempotency is on you.
- **Returning 5xx for application errors.** A 5xx triggers the full retry policy (~87h of attempts). If your handler hit an application bug that won't resolve on retry, return 200 and queue the failure for internal investigation; only return 5xx for genuinely transient problems.
- **Missing \`redirect: 'error'\`-style refusal at receiver level.** If your receiver follows redirects, an attacker who can MITM the response could redirect re-tries to a malicious URL. Modern HTTP clients refuse redirects by default for POST; verify yours does.

## Catching up: the event feed

Every event type listed under [Event types](#event-types) is also written to the event log of its company, which \`GET /api/events\` serves in \`sequence\` order (scope \`events:read\`; \`salary_run.*\` and \`agi.*\` also need \`payroll:read\`, \`company_question.*\` also need \`agent:read\` and \`pending_operation.*\` also need \`pending_operations:read\`: a key without the scope does not see those events, and naming one in \`types\` answers \`403 INSUFFICIENT_SCOPE\`). The feed reads one company per key, the key's default company: the company the key was created in, or the first company on its list when the key is limited to others. It takes no company parameter (a \`company_id\` in the query is ignored), so a key that reaches several companies through \`/api/v1\` still reads only that one here; across companies, catch up through the delivery log as described at the end of this section. The feed is not part of \`/api/v1\` and is not in the OpenAPI document at \`/api/v1/openapi.json\`.

Pass \`after\` (the last \`sequence\` you processed), optionally \`types\` (comma-separated) and \`limit\` (up to 100), and keep the returned \`cursor\`. For the key's default company, a receiver that was down past the retry window, or whose webhook was paused, reads from its last cursor to catch up; an agent can use the feed instead of a webhook. Rows are kept for as long as the company is. After 30 days an event's \`data\` keeps its ids, dates, amounts, flags, statuses and codes; names, e-mail and postal addresses, phone numbers, references and other text in it become \`null\`, and so do \`operationType\`, \`taskState\`, \`riskLevel\`, \`actorType\` and \`rejectionCategory\` of a \`pending_operation.*\` event. A polled row carries the same minimised payload under \`data\` but no delivery id, so deduplicate on event type and entity, not on \`X-Gnubok-Delivery\`.

\`journal_entry.committed\` is written to the feed in the same database transaction that posts the verifikat: the row exists exactly when the voucher was posted, even if the request that posted it crashed right after. Webhook deliveries are queued after that commit, so a crash in between can still cost a delivery but never the feed row; reconcile against the feed. Other event types are written to the feed right after their change commits.

**Across several companies**, catch up through each webhook's delivery log (scope \`webhooks:manage\`). [\`GET /api/v1/companies/{companyId}/webhooks/{webhookId}/deliveries\`](/docs/api/reference/webhooks#get-webhooks-deliveries-list) lists every delivery queued for the webhook, newest first, each with its \`status\`. [\`POST /api/v1/webhook-deliveries/{deliveryId}/retry\`](/docs/api/reference/webhooks#post-webhook_deliveries-retry) sends a \`dead\` (or \`delivered\`) delivery of the last 30 days again as a new delivery with its own \`X-Gnubok-Delivery\` id, so deduplicate a replayed event on the event, not on that header (see *Delivery debugging*). A retry needs the webhook active and receiving events (\`verified\` or \`grace_period\`): switch a disabled webhook back on with \`PATCH\` and \`active: true\` first. The log holds only what was queued: an event that fired while the webhook was disabled, \`pending\` or \`paused\` was never queued and cannot be retried. For those, read the feed with a key created in that company.

## Delivery debugging

Use [\`GET /api/v1/companies/{companyId}/webhooks/{webhookId}/deliveries\`](/docs/api/reference/webhooks#get-webhooks-deliveries-list) to list the recent delivery history for a webhook: every row has the response status, response body (truncated to 4 KB, only \`text/plain\` and \`application/json\` content types persisted, and kept for 30 days), error message, and current state (\`pending\` / \`in_flight\` / \`delivered\` / \`failed\` / \`dead\`).

To replay a \`dead\` or \`delivered\` delivery, call [\`POST /api/v1/webhook-deliveries/{deliveryId}/retry\`](/docs/api/reference/webhooks#post-webhook_deliveries-retry). The retry creates a fresh delivery row pointing at the same payload: the original audit row stays in place. Once names and other text have left a delivery's payload, which a nightly run does after it is 30 days old, it is not sent again (\`400 VALIDATION_ERROR\`; see *Audit + retention* below). The replay is a new delivery: its \`id\`, \`X-Gnubok-Delivery\` and \`created\` (the time of the attempt) are new, its \`type\` and \`data.object\` are the original's, and no delivery carries an id of the event itself. Deduplicating on \`X-Gnubok-Delivery\` therefore does not catch a replay, and a replayed \`delivered\` delivery reaches a receiver that already processed it. Make the handler idempotent on the event instead: apply the record in \`data.object\` by its id, so a second copy changes nothing, or key work that must run once on \`type\` together with \`data.object\`, which a replay repeats unchanged.

To send a synthetic test event without driving real state, call [\`POST /api/v1/companies/{companyId}/webhooks/{webhookId}/test\`](/docs/api/reference/webhooks#post-webhooks-test). The dispatcher delivers a \`webhook.test\` event with a static payload immediately, so the outcome is normally visible within a second or two. The webhook must be verified (or in its grace window) first.

When a webhook is not \`verified\`, \`verification_last_error\` on the webhook says why the last handshake failed: \`http_<status>\`, \`timeout\`, \`redirect_blocked\`, \`response_not_json\`, \`response_too_large\`, \`challenge_missing\`, \`challenge_mismatch\`, \`transport_error\` or \`url_unsafe:<class>\`.

## Auto-disable behaviour

The dispatcher disables a webhook (sets \`active=false\` + \`disabled_reason\`) and stops attempting delivery when:

- The receiver returns **HTTP 410 Gone**: explicit "stop sending"
- The receiver returns **HTTP 3xx redirect**: refusing to follow redirects to internal IPs is a security policy; a stable receiver should not return 3xx
- The webhook URL **resolves to a private/loopback/link-local/cloud-metadata IP** at dispatch time (DNS rebinding refusal)
- **Every delivery has died for ${DEAD_DELIVERY_DISABLE_AFTER_DAYS} days**: nothing was delivered in that time, the last delivery before it used up its retries and died within it, and the webhook was not changed in it (\`disabled_reason: "${DEAD_DELIVERIES_DISABLED_REASON}"\`). A new URL, a new secret or switching it back on starts a fresh ${DEAD_DELIVERY_DISABLE_AFTER_DAYS} days

Re-enable with [\`PATCH /api/v1/companies/{companyId}/webhooks/{webhookId}\`](/docs/api/reference/webhooks#patch-webhooks-update) setting \`active: true\`. This clears \`disabled_at\` + \`disabled_reason\` but does NOT replay the deliveries that died while disabled: replay them individually with the retry endpoint.

## Audit + retention

Webhook delivery rows are *behandlingshistorik* (a system-event log) per BFNAR 2013:2 kap 8 §: they are immutable once they reach a terminal state (\`delivered\` or \`dead\`) so the audit trail of who-was-notified-when stays intact. Such a row takes two changes: its \`webhook_id\` becomes \`null\` when its webhook is deleted (below), and it takes the change an event in the feed takes: 30 days after the delivery was queued, its payload keeps its ids, dates, amounts, flags, statuses and codes; names, e-mail and postal addresses, phone numbers, references and other text in it become \`null\`; and the receiver's response body is removed. The event type, status, attempts, response status and error stay. A delivery past that point is not sent again by the retry endpoint. The underlying *räkenskapsinformation* (the verifikation, the faktura, the AGI XML itself) lives in its own table with its own BFL 7 kap retention: webhook delivery rows are NOT räkenskapsinformation and the 7-year retention applies to the underlying record, not to the delivery envelope.

For accounting-event delivery rows (\`journal_entry.*\`, \`period.*\`, \`salary_run.booked\`, \`agi.generated\`, \`invoice.paid\`, \`supplier_invoice.paid\`), Accounted keeps the delivery rows for 7 years. **This is a voluntary operational audit-trail policy Accounted chose because the duration aligns conveniently with BFL 7 kap retention on the underlying records: it is NOT itself a statutory obligation.** The 7-year statutory retention under BFL 7 kap 1 § applies to the underlying verifikation / faktura / AGI XML in its own table, not to the delivery envelope. The integrator's own retention obligations likewise attach to the underlying records you receive (and any local copies you persist), not to the delivery-row metadata.

Deleting a webhook does not delete its delivery history; the FK is \`ON DELETE SET NULL\` so the audit trail survives.
`
