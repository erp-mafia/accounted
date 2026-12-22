import { NextResponse } from 'next/server'
import { createLogger } from '@/lib/logger'
import { checkRateLimit } from '@/lib/auth/rate-limit-http'
import { truncateIp } from '@/lib/api/v1/with-api-v1'

const log = createLogger('onboarding-client')

// This is an UNAUTHENTICATED client telemetry sink: it's called from the
// browser during onboarding, before a session necessarily exists, so it can't
// require auth. Abuse is bounded instead by a per-/24 rate limit (log-flooding,
// SOC2 CC6.1) and size caps on the client-supplied fields (OWASP V2.2). PII in
// message/extra is redacted by the structured logger before it reaches Vercel.
const RATE_LIMIT = { maxRequests: 30, windowMs: 60_000 }
const MAX_MESSAGE_LEN = 2000
const MAX_EXTRA_BYTES = 8000
// 64KB is a safe limit for telemetry that allows for some growth/overhead
// while preventing DoS.
const MAX_PAYLOAD_BYTES = 64 * 1024
const I18N_KIND = 'i18n_missing_message'

/**
 * The request body as text, or null once it exceeds `maxBytes`. The cap is
 * enforced while the stream is read, so a chunked request or one without (or
 * with a lying) Content-Length cannot make the route buffer more than the cap.
 */
async function readBodyCapped(request: Request, maxBytes: number): Promise<string | null> {
  if (!request.body) return ''
  const reader = request.body.getReader()
  const decoder = new TextDecoder()
  let total = 0
  let text = ''
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > maxBytes) {
      // The 413 answer does not depend on the cancel succeeding; log it so a
      // stream that will not release is still visible.
      await reader.cancel().catch((error: unknown) => {
        log.warn('client log body stream cancel failed', { message: error instanceof Error ? error.message : String(error) })
      })
      return null
    }
    text += decoder.decode(value, { stream: true })
  }
  return text + decoder.decode()
}

export async function POST(request: Request) {
  try {
    const fwd = request.headers.get('x-forwarded-for')
    const rawIp = fwd ? fwd.split(',')[0]?.trim() : request.headers.get('x-real-ip') ?? undefined
    const identifier = truncateIp(rawIp || undefined) ?? 'unknown'

    const url = new URL(request.url)
    const isI18n = url.searchParams.get('kind') === 'i18n'
    const admissionPrefix = isI18n ? 'client-log-admission-i18n' : 'client-log-admission'

    // 1. Admission rate limit before parsing the body: prevent an exhausted
    // caller from forcing JSON parsing (DoS protection, CWE-770).
    // I18n diagnostics (sent to ?kind=i18n) have their own admission bucket,
    // sized like their diagnostic quota, so a burst of missing-message reports
    // never consumes the admission capacity the onboarding and upload reports
    // need to reach their own `client-log` allowance.
    const admission = await checkRateLimit({ prefix: admissionPrefix, identifier, ...RATE_LIMIT })
    if (!admission.ok) return admission.response!

    // 2. Bound the request body size: unauthenticated input must not be able
    // to force large buffers. A declared oversize Content-Length is rejected
    // up front; the limit itself is enforced while reading, because a chunked
    // request has no Content-Length and the header can be missing or wrong.
    const contentLength = Number(request.headers.get('content-length'))
    const body = contentLength > MAX_PAYLOAD_BYTES ? null : await readBodyCapped(request, MAX_PAYLOAD_BYTES)
    if (body === null) {
      log.warn('client log payload too large', { identifier })
      return NextResponse.json({ ok: false, error: 'Payload too large' }, { status: 413 })
    }

    const parsed = JSON.parse(body)
    const isI18nReport = parsed?.kind === I18N_KIND

    // An ordinary report sent through the i18n admission bucket would
    // otherwise borrow the translation allowance; reject the mismatch.
    if (isI18n && !isI18nReport) return NextResponse.json({ ok: false }, { status: 400 })

    // 3. Specific diagnostic rate limit after parsing, chosen from the body
    // kind so the quota always matches the log line written below:
    // translation diagnostics have their own allowance so page loads do not
    // consume the onboarding and upload reporters' network-prefix quota.
    const prefix = isI18nReport ? 'client-log-i18n' : 'client-log'
    const rl = await checkRateLimit({ prefix, identifier, ...RATE_LIMIT })
    if (!rl.ok) return rl.response!

    // Bound the client-supplied fields before logging: cap the message length
    // and the serialized size of `extra` so a single request can't flood the
    // log pipeline. Shape is coerced rather than strictly schema-rejected:
    // dropping a malformed error report would lose the telemetry this endpoint
    // exists to capture.
    const message =
      typeof parsed?.message === 'string' ? parsed.message.slice(0, MAX_MESSAGE_LEN) : 'client onboarding error'
    let extra = parsed?.extra
    if (extra !== undefined) {
      try {
        if (JSON.stringify(extra).length > MAX_EXTRA_BYTES) extra = { truncated: true }
      } catch {
        extra = undefined // non-serializable (e.g. cyclic), drop it
      }
    }

    // Route through the structured logger so message + extra are PII-redacted
    // (personnummer / IBAN / tokens via REDACT_KEYS) before reaching Vercel logs.
    // warn, never error: this is client-supplied telemetry (mostly form
    // validation misses) - client input must not be able to emit error-level
    // lines that land in Vercel's runtime-error clustering.
    // Missing translations reported by the browser (src/i18n/report-missing-message.ts).
    if (isI18nReport) log.warn('client missing message', { clientMessage: message, extra })
    else log.warn('client onboarding error', { clientMessage: message, extra })

    return NextResponse.json({ ok: true })
  } catch (error) {
    // A body that is not JSON is the caller's mistake, answered with 400 and
    // deliberately not logged: an unauthenticated caller must not be able to
    // turn junk bodies into log lines.
    if (error instanceof SyntaxError) return NextResponse.json({ ok: false }, { status: 400 })
    // Anything else (an aborted upload, a failing rate limiter) is logged;
    // warn rather than error, since most of it is still client-driven.
    log.warn('client log request rejected', {
      name: error instanceof Error ? error.name : typeof error,
      message: error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200),
    })
    return NextResponse.json({ ok: false }, { status: 400 })
  }
}
