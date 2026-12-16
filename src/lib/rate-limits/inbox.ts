import type { SupabaseClient } from '@supabase/supabase-js'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { createLogger } from '@/lib/logger'

const log = createLogger('inbox-rate-limit')

/**
 * Per-company rate limiter for document-inbox ingestion. Backed by the
 * `check_and_increment_inbox_quota` Postgres RPC (atomic check + increment),
 * not Upstash: keeps the limiter on the same shared distributed store the
 * rest of the app already hits, and works without extra env vars on Vercel
 * and Docker self-hosters alike.
 *
 * Both windows are per-company:
 *   - MINUTE_MAX: a real user could only ever hit this with a script or by
 *     holding the upload button. The defense is against burst floods.
 *   - DAY_MAX: the backstop against slow drip abuse. A legitimate end-of-
 *     month batch is well under this number.
 */
export interface InboxLimitResult {
  ok: boolean
  retryAfterSec?: number
  scope?: 'minute' | 'day'
}

const MINUTE_MAX = 30
const DAY_MAX = 500

export async function checkInboxUploadRateLimit(
  supabase: SupabaseClient,
  companyId: string,
): Promise<InboxLimitResult> {
  const { data, error } = await supabase.rpc('check_and_increment_inbox_quota', {
    p_company_id: companyId,
    p_minute_max: MINUTE_MAX,
    p_day_max: DAY_MAX,
  })
  if (error) {
    // Fail open on infra error. The limiter is defense-in-depth: per-file
    // size + MIME checks still apply on the upload route. Better to accept
    // an upload than 500 a real user because Postgres blipped.
    console.error('[inbox-rate-limit] RPC failed:', error)
    return { ok: true }
  }
  // RPC returns jsonb_build_object payload. The JS client decodes as object.
  const result = (data ?? { ok: true }) as {
    ok: boolean
    scope?: 'minute' | 'day'
    retry_after_sec?: number
  }
  return {
    ok: result.ok,
    scope: result.scope,
    retryAfterSec: result.retry_after_sec,
  }
}

/**
 * What is left of the company's inbox quota right now, without spending any:
 * for a door that must leave the shared quota to the others (the mail
 * reader). Reads the counters in the windows check_and_increment_inbox_quota
 * counts in, the UTC minute and the Stockholm day. Service role only (the
 * counters have no policy for anyone else); null when they cannot be read.
 */
export async function inboxQuotaLeft(
  supabase: SupabaseClient,
  companyId: string,
  now: Date = new Date(),
): Promise<{ minute: number; day: number } | null> {
  // The RPC's keys: to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI')
  // and to_char(now() AT TIME ZONE 'Europe/Stockholm', 'YYYY-MM-DD').
  const minuteKey = now.toISOString().slice(0, 16)
  const dayKey = todayIsoStockholm(now)
  const { data, error } = await supabase
    .from('inbox_rate_counters')
    .select('window_kind, window_key, count')
    .eq('company_id', companyId)
    .in('window_key', [minuteKey, dayKey])
  if (error) {
    log.warn('inbox quota counters could not be read', { companyId, error: error.message })
    return null
  }
  let minute = 0
  let day = 0
  for (const row of (data ?? []) as Array<{ window_kind: string; window_key: string; count: number }>) {
    if (row.window_kind === 'minute' && row.window_key === minuteKey) minute = row.count
    if (row.window_kind === 'day' && row.window_key === dayKey) day = row.count
  }
  return { minute: MINUTE_MAX - minute, day: DAY_MAX - day }
}
