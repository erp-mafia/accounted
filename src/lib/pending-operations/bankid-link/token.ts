/**
 * The BankID link's token: `<proposal id>.<expiry>.<HMAC>`, in the URL
 * /godkann/<token>.
 *
 * Making one writes nothing: the HMAC covers the proposal and the expiry
 * (milliseconds, base 36) under a purpose-scoped key derived from the
 * server-only service-role secret, so without that secret no token can be
 * made or altered, and the expiry is set by day (bankIdLinkExpiry), so a
 * proposal has at most one token a day. The staging answer and the agent's
 * list of pending proposals stay free of writes (a staging tool writes
 * pending_operations only, a list tool nothing); the link's row in
 * pending_operation_bankid_links is made the first time its token is opened
 * (./links.ts), one row per token, and holds that link's BankID signing and
 * its one decision.
 *
 * The token reads one proposal's page and drives its BankID decision, nothing
 * else; the decision itself still needs the BankID of someone who may approve
 * the proposal in Accounted (./decide.ts). Never log a token.
 */
import { createHmac, timingSafeEqual } from 'node:crypto'
import { sha256Key } from '@/lib/crypto/aes-gcm'

/** How long a link works at least once handed out: the payment signing link's 72 hours. */
export const BANKID_LINK_TTL_HOURS = 72

const DAY_MS = 86_400_000

/**
 * When a link handed out at `now` stops working: BANKID_LINK_TTL_HOURS after
 * the end of the current UTC day, so it works at least 72 hours and at most a
 * day more. Every link handed out for a proposal on one day is the same link:
 * however often the agent lists, a proposal gets at most one new token a day.
 */
export function bankIdLinkExpiry(now: number): string {
  return new Date((Math.floor(now / DAY_MS) + 1) * DAY_MS + BANKID_LINK_TTL_HOURS * 3_600_000).toISOString()
}

const TOKEN_SHAPE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.([0-9a-z]{1,11})\.([A-Za-z0-9_-]{43})$/

/** What a token is made from: the proposal and when the link stops working. */
export interface BankIdLinkTokenSubject {
  pending_operation_id: string
  expires_at: string
}

let derived: { secret: string; key: Buffer } | null = null

function signingKey(): Buffer {
  const secret = process.env.SUPABASE_SERVICE_ROLE_KEY
  if (!secret) throw new Error('SUPABASE_SERVICE_ROLE_KEY is required for BankID links')
  if (derived?.secret !== secret) derived = { secret, key: sha256Key('pending-operation-bankid-link:v1:' + secret) }
  return derived.key
}

function mac(operationId: string, expiresMs: number): string {
  return createHmac('sha256', signingKey()).update(`bankid-link|${operationId.toLowerCase()}|${expiresMs}`).digest('base64url')
}

/** The token of a link to this proposal that works until `expires_at`. */
export function bankIdLinkToken(subject: BankIdLinkTokenSubject): string {
  const expires = new Date(subject.expires_at).getTime()
  if (!Number.isSafeInteger(expires) || expires <= 0) throw new Error('A BankID link needs a valid expiry')
  const operationId = subject.pending_operation_id.toLowerCase()
  return `${operationId}.${expires.toString(36)}.${mac(operationId, expires)}`
}

export type ReadBankIdLinkTokenResult =
  | { ok: true; operationId: string; expiresAt: string }
  | { ok: false; reason: 'invalid_format' | 'mismatch' }

/**
 * The proposal and expiry a token names, once its HMAC verifies (constant
 * time). Whether it has expired is the caller's to judge.
 */
export function readBankIdLinkToken(token: string): ReadBankIdLinkTokenResult {
  const match = TOKEN_SHAPE.exec(token)
  if (!match) return { ok: false, reason: 'invalid_format' }
  const expires = parseInt(match[2]!, 36)
  if (!Number.isSafeInteger(expires) || expires <= 0) return { ok: false, reason: 'invalid_format' }
  const expected = Buffer.from(mac(match[1]!, expires))
  const given = Buffer.from(match[3]!)
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return { ok: false, reason: 'mismatch' }
  return { ok: true, operationId: match[1]!, expiresAt: new Date(expires).toISOString() }
}

/** The person's page. */
export function bankIdLinkPath(token: string): string {
  return `/godkann/${encodeURIComponent(token)}`
}

export function bankIdLinkUrl(baseUrl: string, token: string): string {
  return `${baseUrl.replace(/\/+$/, '')}${bankIdLinkPath(token)}`
}
