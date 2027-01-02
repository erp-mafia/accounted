import { Ratelimit } from '@upstash/ratelimit'
import { Redis } from '@upstash/redis'
import { NextResponse } from 'next/server'
import { isSelfHosted } from '@/lib/env/public-flags'
import { createLogger } from '@/lib/logger'

const log = createLogger('auth.rate-limit')

let redis: Redis | null = null

/**
 * The REST credential pairs the limiter accepts, first complete pair wins.
 * UPSTASH_REDIS_REST_* is what Upstash itself documents and what self-hosted
 * installs set. The Vercel Marketplace integration writes KV_REST_API_* under
 * a prefix chosen at install: none, or UPSTASH_STORAGE_ (the hosted project,
 * 2026-09-23). A URL is only ever used with the token of its own pair, never
 * one integration's URL with another's token.
 */
const CREDENTIAL_PAIRS = [
  ['UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN'],
  ['KV_REST_API_URL', 'KV_REST_API_TOKEN'],
  ['UPSTASH_STORAGE_KV_REST_API_URL', 'UPSTASH_STORAGE_KV_REST_API_TOKEN'],
] as const

/**
 * The Upstash REST pair to use, or null. Exported for callers that need a
 * client with per-call options (the provider limiter's budgeted path); every
 * other caller takes the shared client from getRedis().
 */
export function upstashRestCredentials(): { url: string; token: string } | null {
  for (const [urlKey, tokenKey] of CREDENTIAL_PAIRS) {
    const url = process.env[urlKey]
    const token = process.env[tokenKey]
    if (url && token) return { url, token }
  }
  return null
}

/**
 * Whether the Upstash credentials the limiter needs are present. Exposed so
 * health / version surfaces can report the limiter's state instead of every
 * caller re-reading the env.
 */
export function isRateLimiterConfigured(): boolean {
  return upstashRestCredentials() !== null
}

/** The shared Upstash client, or null without credentials. Also used by the provider limiter (providers/rate-limiter.ts) and for short-lived MCP session marks (mcp-server/unattended.ts). */
export function getRedis(): Redis | null {
  if (redis) return redis
  const credentials = upstashRestCredentials()
  if (!credentials) return null
  redis = new Redis(credentials)
  return redis
}

const limiters = new Map<string, Ratelimit>()

function getLimiter(prefix: string, maxRequests: number, windowMs: number): Ratelimit | null {
  const key = `${prefix}:${maxRequests}:${windowMs}`
  const cached = limiters.get(key)
  if (cached) return cached

  const client = getRedis()
  if (!client) return null

  const limiter = new Ratelimit({
    redis: client,
    limiter: Ratelimit.slidingWindow(maxRequests, `${windowMs} ms`),
    prefix,
    analytics: false,
  })
  limiters.set(key, limiter)
  return limiter
}

// Once per process: the first rate-limited request on a hosted deployment
// without Redis produces one error record. Repeating it per request would
// drown the logs the alert is meant to surface in.
let reportedNotConfigured = false

/**
 * Fail-open is deliberate for local dev and self-hosted installs (no Redis
 * required to run the product). On the hosted product it is a
 * misconfiguration: every limiter-protected surface (MCP OAuth registration,
 * sandbox seeding, client log ingestion, webshop connects) is unthrottled.
 * Say so loudly, exactly once, at error level with the alert flag so the
 * observability sink pages on it. Never fail closed here: that would turn a
 * missing env var into a 503 on every protected route.
 */
function reportNotConfiguredOnce(): void {
  if (reportedNotConfigured) return
  reportedNotConfigured = true
  if (isSelfHosted()) return
  if (process.env.NODE_ENV !== 'production') return
  log.error(
    'HTTP rate limiting is disabled: no Upstash REST credentials (UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN, or the Vercel Marketplace KV_REST_API_URL / KV_REST_API_TOKEN) are set on a hosted deployment; checkRateLimit() is failing open',
    { alert: true, operation: 'rate-limit.not-configured' },
  )
}

export interface RateLimitOptions {
  prefix: string
  identifier: string
  maxRequests: number
  windowMs: number
  /**
   * For a ceiling that ordinary traffic stays far below, on a path where the
   * Redis round trip is a large part of the wait: each process counts the
   * caller itself and tells Redis once per this many requests, all of them at
   * once. A caller that sends fewer in a window never waits for Redis.
   *
   * The price is precision: each process may let through up to `step - 1`
   * requests Redis never hears of, so the ceiling is maxRequests plus that much
   * per process. Use it only where that does not matter (a guard against a
   * client in a loop), never for a limit somebody is billed by or promised.
   */
  step?: number
}

export interface RateLimitResult {
  ok: boolean
  response?: NextResponse
}

/** What this process knows of a caller counted in steps (RateLimitOptions.step). */
interface StepCount {
  /** Requests let through here that Redis has not been told of. */
  unreported: number
  refused: boolean
  windowEnds: number
}

const stepCounts = new Map<string, StepCount>()

/** Callers remembered at once. Forgetting them only lets each start a new step. */
const MAX_STEP_COUNTS = 5000

/** Counts this request for its caller, in a window that opens with the first one. */
function countHere(opts: RateLimitOptions): StepCount {
  const now = Date.now()
  const key = `${opts.prefix}:${opts.identifier}`
  let seen = stepCounts.get(key)
  if (!seen || seen.windowEnds <= now) {
    if (stepCounts.size >= MAX_STEP_COUNTS) stepCounts.clear()
    seen = { unreported: 0, refused: false, windowEnds: now + opts.windowMs }
    stepCounts.set(key, seen)
  }
  seen.unreported += 1
  return seen
}

/**
 * HTTP rate limit check using Upstash Ratelimit (sliding window).
 *
 * Returns `{ ok: true }` when the request is allowed.
 * Returns `{ ok: false, response }` with a 429 NextResponse when blocked.
 *
 * No-ops (allows the request) when Upstash env vars are not configured:
 * intentional so local dev and self-hosted deployments without Redis still work.
 * Production hosted deployments must set one credential pair (see
 * CREDENTIAL_PAIRS) for the limit to be enforced; a hosted process without them logs one error-level
 * record (see reportNotConfiguredOnce) and `isRateLimiterConfigured()` reports
 * the state for health surfaces.
 */
export async function checkRateLimit(opts: RateLimitOptions): Promise<RateLimitResult> {
  const limiter = getLimiter(opts.prefix, opts.maxRequests, opts.windowMs)
  if (!limiter) {
    reportNotConfiguredOnce()
    return { ok: true }
  }

  const seen = opts.step === undefined ? null : countHere(opts)
  // Once refused, every request asks the limiter again: it answers from its own
  // memory until the window has passed, so a refused caller costs no round trip.
  if (seen && !seen.refused && seen.unreported < opts.step!) return { ok: true }
  const rate = seen?.unreported ?? 1
  // Before the await, so requests in flight are not reported twice.
  if (seen) seen.unreported = 0

  const { success, reset, limit, remaining } = await limiter.limit(opts.identifier, { rate })
  if (seen) seen.refused = !success
  if (success) return { ok: true }

  const retryAfterSec = Math.max(1, Math.ceil((reset - Date.now()) / 1000))
  const response = NextResponse.json(
    { error: 'För många förfrågningar. Försök igen om en stund.' },
    { status: 429 }
  )
  response.headers.set('Retry-After', String(retryAfterSec))
  response.headers.set('X-RateLimit-Limit', String(limit))
  response.headers.set('X-RateLimit-Remaining', String(remaining))
  response.headers.set('X-RateLimit-Reset', String(Math.ceil(reset / 1000)))
  return { ok: false, response }
}
