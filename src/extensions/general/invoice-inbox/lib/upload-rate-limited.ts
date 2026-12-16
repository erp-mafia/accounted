import { NextResponse } from 'next/server'
import type { InboxLimitResult } from '@/lib/rate-limits/inbox'

/**
 * The inbox upload's answer over its per-company quota (30 a minute, 500 a
 * day), the same from every upload route: the multipart upload, the signed
 * upload's first step and a saved mail. The client waits out a short
 * Retry-After and sends the file again (lib/documents/upload-pacing.ts).
 */
export function uploadRateLimitedResponse(limit: InboxLimitResult): NextResponse {
  return NextResponse.json(
    {
      error: {
        code: 'RATE_LIMITED',
        message:
          limit.scope === 'minute'
            ? 'För många uppladdningar på kort tid. Försök igen om en stund.'
            : 'Dagsgränsen för uppladdningar är nådd. Försök igen imorgon.',
        message_en:
          limit.scope === 'minute'
            ? 'Too many uploads in a short time. Try again in a moment.'
            : 'The daily upload limit has been reached. Try again tomorrow.',
      },
      retry_after: limit.retryAfterSec,
    },
    { status: 429, headers: { 'Retry-After': String(limit.retryAfterSec ?? 60) } },
  )
}
