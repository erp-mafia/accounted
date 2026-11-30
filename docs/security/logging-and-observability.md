# Logging and Observability Pipeline

This document states what is logged in production, where each record goes,
and the non-negotiable redaction contract for anything that forwards log data
to a third party.

## What is logged and where

### Server log lines: Vercel runtime logs

- `src/lib/logger.ts` (`createLogger()`) writes one record per line to
  stdout/stderr. In production each record is a JSON object: `level`,
  `module`, `msg`, `ts`, the bound context (`requestId`, `userId`,
  `companyId`, `operation`, ...) and, for an error, `err` with its name,
  message and code. Stacks are stripped from these lines. Development prints
  pretty text; tests print error-level lines only.
- The message, the context and every argument are redacted (see below) before
  the line is written.
- On hosted (Vercel) these lines land in the project's runtime logs and stay
  there for Vercel's retention window. No log drain is configured: nothing
  forwards these lines to another store.
- Records written from the proxy (`src/proxy.ts`, which runs before every
  matched request) reach these runtime logs only. The proxy's bundle does not
  register the PostHog sink, so its `alert: true` records (missing Supabase
  configuration, the white-label backend guard) are not sent to PostHog.

### Server errors: PostHog Error Tracking

- `src/lib/analytics/ensure-observability.ts` registers the PostHog adapter
  (`src/lib/analytics/posthog-observability.ts`) on the provider-agnostic sink
  (`src/lib/observability/sink.ts`), once per process. It is called from
  `src/lib/server-baseline.ts`, which the route wrappers (`withRouteContext`,
  `withCronContext`, `withApiV1`) and the root layout import, and from
  `ensureInitialized()` in `src/lib/init.ts`.
- It registers only when `isAnalyticsEnabled()` is true: not self-hosted, and
  `NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN` is set. Otherwise the sink stays a no-op
  and PostHog is never constructed or contacted.
- Once registered, every error-level logger record, and every record flagged
  `alert: true` at any level, is forwarded: a record with an error as a
  PostHog exception (with its redacted stack, so events group), any other
  record as a `$log` event carrying its level. The adapter itself loads on the
  first event. Cron handlers await `flushObservability()` before they return
  (`src/lib/api/with-cron-context.ts`).
- `onRequestError` in `src/instrumentation.ts` sends every uncaught error in a
  route handler, server component or server action to PostHog Error Tracking,
  with the redacted request path and the method. A client that disconnected
  mid-response is not reported.
- Server-side events go straight to PostHog's EU host
  (`https://eu.i.posthog.com` unless `NEXT_PUBLIC_POSTHOG_HOST` says
  otherwise).

### Browser exceptions: PostHog Error Tracking

- posthog-js (`src/lib/analytics/client.ts`) captures uncaught browser errors
  and rejections (`capture_exceptions`) and the errors an error boundary
  caught. Events go through the same-origin `/rl` rewrite to PostHog's EU host.
  The same `isAnalyticsEnabled()` gate applies.

### Accounting audit trail: Postgres

- Database triggers (`write_audit_log()`) write compliance-relevant mutations
  to the `audit_log` table. Rows cannot be updated or deleted
  (`audit_log_immutable()`). This is application data in the database, not
  part of the log pipeline above.

### Self-hosted

- `isAnalyticsEnabled()` is false, so nothing is sent to PostHog. Log lines go
  to the container's stdout/stderr and nowhere else.

### Alerting

- `alert: true` marks a record a human must act on and forwards it to the sink
  at any level. Whether an event notifies anyone depends on alerts configured
  in PostHog, outside this repository.

## Redaction contract (GDPR, non-negotiable)

`src/lib/observability/redact.ts` is the single source of truth for what must
never leave the process in clear text: a key denylist (passwords, tokens,
IBAN, personnummer, ...), a personnummer regex applied to every string, and
substring patterns for emails, Swedish IBANs, and API keys (the `gnubok_` prefixes).

Structural guarantees, verified in the code:

- Every public entry point of the sink module (`captureException`,
  `captureMessage`) runs `redact()` / `redactString()` on the error, the
  message, and the context BEFORE the registered adapter sees anything. There
  is no code path from application data to a vendor that skips redaction.
- Adapters receive errors already serialized and redacted as plain objects,
  never live `Error` instances, and must not re-fetch original values.
- `redact()` is idempotent, so double-redaction on records the logger already
  cleaned is safe and is intentionally not "optimised away".
- `onRequestError` redacts the error (`redactedError()`) and the request path
  (`redactRequestPath()`) before it calls PostHog.
- In the browser, PostHog's `before_send` (`redactExceptionEvent` in
  `src/lib/analytics/client.ts`) runs `redact()` over the error payload of
  every exception event (`$exception_list`, `$exception_steps`,
  `$exception_message`), whichever path raised it: the SDK's capture of uncaught errors and
  rejections, the errors held before PostHog starts, and the errors an error
  boundary caught. An exception that cannot be redacted is dropped, not sent.

Rules for anyone adding an adapter or a new emission path:

1. Never call a vendor SDK directly from application code. Route through
   `captureException` / `captureMessage` so redaction stays structural.
2. A browser-side adapter (one reading `NEXT_PUBLIC_OBSERVABILITY_DSN`) ships
   data straight from the user's browser to the vendor and bypasses every
   server-side control. It MUST apply the same redaction module before
   emitting: import from `src/lib/observability/redact.ts` and run all payloads
   through `redact()` / `redactString()` client-side. Do not register a
   browser adapter that forwards raw console or log payloads.
3. Do not add a log emission path (new logger, direct `console.*` forwarding,
   CI log shipping, a log drain) that reaches a third party without going
   through the redact module first.

The redaction behavior is pinned by unit tests under
`src/lib/observability/__tests__/`; extend them when the denylist or patterns
change.
