/**
 * Who may announce new mail: the OIDC token Google Pub/Sub signs for a push
 * subscription with authentication on, sent as `Authorization: Bearer <jwt>`
 * on every push (docs.cloud.google.com/pubsub/docs/authenticate-push-subscriptions).
 *
 * The token is a Google-signed ID token (RS256). It is accepted only when
 *
 *   - its signature verifies against one of Google's public keys
 *     (GOOGLE_CERTS_URL, the JWKS Google signs ID tokens with), chosen by
 *     the token's `kid`;
 *   - `iss` is Google's (accounts.google.com, with or without https://);
 *   - `aud` is the audience set on the subscription (GMAIL_PUSH_AUDIENCE);
 *   - `email` is the subscription's service account
 *     (GMAIL_PUSH_SERVICE_ACCOUNT) and `email_verified` is true;
 *   - it is within its time (`exp`, `iat`, CLOCK_SKEW_S either way) and no
 *     longer-lived than an ID token is (MAX_LIFETIME_S).
 *
 * node:crypto only, no library: the keys are JWKs, which createPublicKey
 * reads. They are kept for as long as Google's Cache-Control says, and read
 * again at most once a minute for a `kid` they do not hold (Google rotates
 * its keys). Callers share one read under way; a read that failed is
 * remembered for FAILED_READ_MEMORY_MS, so requests without a valid token
 * cannot each make one; and while a new read fails, the keys held are used
 * up to STALE_KEYS_MAX_MS past their time. A refusal names its reason,
 * never the token.
 */
import { createPublicKey, verify, type KeyObject } from 'node:crypto'

export const GOOGLE_CERTS_URL = 'https://www.googleapis.com/oauth2/v3/certs'
const ISSUERS = new Set(['accounts.google.com', 'https://accounts.google.com'])
/** Clock difference allowed either way. */
export const CLOCK_SKEW_S = 60
/** An ID token lives an hour; Google's own client refuses one meant to live longer than a day. */
export const MAX_LIFETIME_S = 24 * 60 * 60
/** Keys are read again for an unknown `kid` no more often than this. */
const REFETCH_MIN_INTERVAL_MS = 60_000
/** A failed read of the keys is not tried again sooner than this. */
export const FAILED_READ_MEMORY_MS = 30_000
/** While a new read fails, the keys held are used this long past their time. */
export const STALE_KEYS_MAX_MS = 24 * 60 * 60 * 1000
/** When Google names no max-age; at most a day either way. */
const DEFAULT_KEYS_TTL_MS = 60 * 60 * 1000
const MAX_KEYS_TTL_MS = 24 * 60 * 60 * 1000
const CERTS_TIMEOUT_MS = 5_000

const SEGMENT_RE = /^[A-Za-z0-9_-]+$/

export interface PushAuthConfig {
  /** The audience set on the push subscription. */
  audience: string
  /** The service account the subscription signs its tokens as. */
  serviceAccount: string
}

export type PushAuthRefusal =
  | 'missing'
  | 'malformed'
  | 'algorithm'
  | 'keys_unavailable'
  | 'unknown_key'
  | 'signature'
  | 'issuer'
  | 'audience'
  | 'email'
  | 'email_unverified'
  | 'expired'
  | 'not_yet_valid'
  | 'lifetime'

export type PushAuthResult = { ok: true } | { ok: false; reason: PushAuthRefusal }

export interface PushAuthDeps {
  fetch?: typeof fetch
  now?: () => number
}

interface KeyCache {
  keys: Map<string, KeyObject>
  expiresAt: number
  fetchedAt: number
}

let cache: KeyCache | null = null
/** The read under way, shared by every caller that needs it. */
let inflight: Promise<KeyCache | null> | null = null
/** When the last read failed; 0 after one that succeeded. */
let failedAt = 0

/** For tests: forget the keys and any failed read. */
export function resetPushKeyCache(): void {
  cache = null
  inflight = null
  failedAt = 0
}

function decodeJson(segment: string): Record<string, unknown> | null {
  try {
    const value = JSON.parse(Buffer.from(segment, 'base64url').toString('utf8')) as unknown
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null
  } catch {
    // Not JSON: the token is malformed.
    return null
  }
}

function ttlOf(cacheControl: string | null): number {
  const m = /max-age=(\d+)/i.exec(cacheControl ?? '')
  if (!m) return DEFAULT_KEYS_TTL_MS
  return Math.min(Math.max(Number(m[1]) * 1000, REFETCH_MIN_INTERVAL_MS), MAX_KEYS_TTL_MS)
}

/** Google's signing keys by kid; null when they could not be read. */
async function readKeys(fetchImpl: typeof fetch, now: number): Promise<KeyCache | null> {
  try {
    const response = await fetchImpl(GOOGLE_CERTS_URL, {
      method: 'GET',
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(CERTS_TIMEOUT_MS),
    })
    if (!response.ok) return null
    const body = (await response.json()) as { keys?: unknown }
    if (!Array.isArray(body.keys)) return null
    const keys = new Map<string, KeyObject>()
    for (const raw of body.keys as Array<Record<string, unknown>>) {
      if (typeof raw?.kid !== 'string' || raw.kty !== 'RSA' || typeof raw.n !== 'string' || typeof raw.e !== 'string') continue
      try {
        keys.set(raw.kid, createPublicKey({ key: { kty: 'RSA', n: raw.n, e: raw.e }, format: 'jwk' }))
      } catch {
        // A key that does not parse verifies nothing; the others still do.
      }
    }
    if (keys.size === 0) return null
    return { keys, expiresAt: now + ttlOf(response.headers.get('cache-control')), fetchedAt: now }
  } catch {
    // Google could not be reached: no token verifies until it can.
    return null
  }
}

/** A new read of the keys: the one under way if there is one, none within FAILED_READ_MEMORY_MS of a failed one. */
function refreshKeys(fetchImpl: typeof fetch, now: number): Promise<KeyCache | null> {
  if (inflight) return inflight
  if (failedAt && now - failedAt < FAILED_READ_MEMORY_MS) return Promise.resolve(null)
  inflight = readKeys(fetchImpl, now)
    .then((read) => {
      if (read) {
        cache = read
        failedAt = 0
      } else {
        failedAt = now
      }
      return read
    })
    .finally(() => {
      inflight = null
    })
  return inflight
}

/**
 * The key for `kid`: from the cache while it is fresh, else read again (at
 * most once a minute for an unknown one). When the read fails, the keys held
 * answer up to STALE_KEYS_MAX_MS past their time.
 */
async function keyFor(kid: string, fetchImpl: typeof fetch, now: number): Promise<KeyObject | 'unavailable' | 'unknown'> {
  const fresh = cache && cache.expiresAt > now ? cache : null
  const held = fresh?.keys.get(kid)
  if (held) return held
  if (fresh && now - fresh.fetchedAt < REFETCH_MIN_INTERVAL_MS) return 'unknown'
  const read = await refreshKeys(fetchImpl, now)
  if (read) return read.keys.get(kid) ?? 'unknown'
  const stale = cache && now < cache.expiresAt + STALE_KEYS_MAX_MS ? cache : null
  if (!stale) return 'unavailable'
  return stale.keys.get(kid) ?? 'unknown'
}

/** Whether `authorization` carries a token Pub/Sub signed for this subscription. */
export async function verifyPushToken(
  authorization: string | null,
  config: PushAuthConfig,
  deps: PushAuthDeps = {},
): Promise<PushAuthResult> {
  const now = (deps.now ?? Date.now)()
  const m = /^Bearer ([^\s]+)$/.exec((authorization ?? '').trim())
  if (!m) return { ok: false, reason: 'missing' }
  const parts = m[1].split('.')
  if (parts.length !== 3 || !parts.every((part) => SEGMENT_RE.test(part))) return { ok: false, reason: 'malformed' }
  const [headerPart, payloadPart, signaturePart] = parts
  const header = decodeJson(headerPart)
  const claims = decodeJson(payloadPart)
  if (!header || !claims) return { ok: false, reason: 'malformed' }
  if (header.alg !== 'RS256' || typeof header.kid !== 'string' || !header.kid) return { ok: false, reason: 'algorithm' }

  // The signature first: nothing in the claims is believed before it holds.
  const key = await keyFor(header.kid, deps.fetch ?? globalThis.fetch, now)
  if (key === 'unavailable') return { ok: false, reason: 'keys_unavailable' }
  if (key === 'unknown') return { ok: false, reason: 'unknown_key' }
  const signed = Buffer.from(`${headerPart}.${payloadPart}`, 'utf8')
  if (!verify('RSA-SHA256', signed, key, Buffer.from(signaturePart, 'base64url'))) return { ok: false, reason: 'signature' }

  if (typeof claims.iss !== 'string' || !ISSUERS.has(claims.iss)) return { ok: false, reason: 'issuer' }
  const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud]
  if (!audiences.some((aud) => typeof aud === 'string' && aud === config.audience)) return { ok: false, reason: 'audience' }
  if (typeof claims.email !== 'string' || claims.email.toLowerCase() !== config.serviceAccount.toLowerCase()) {
    return { ok: false, reason: 'email' }
  }
  if (claims.email_verified !== true && claims.email_verified !== 'true') return { ok: false, reason: 'email_unverified' }
  const nowS = Math.floor(now / 1000)
  const exp = claims.exp
  const iat = claims.iat
  if (typeof exp !== 'number' || typeof iat !== 'number' || !Number.isFinite(exp) || !Number.isFinite(iat)) {
    return { ok: false, reason: 'malformed' }
  }
  if (exp + CLOCK_SKEW_S < nowS) return { ok: false, reason: 'expired' }
  if (iat - CLOCK_SKEW_S > nowS) return { ok: false, reason: 'not_yet_valid' }
  if (exp - iat > MAX_LIFETIME_S) return { ok: false, reason: 'lifetime' }
  return { ok: true }
}
