/**
 * The secrets of a client connect link (public.client_connect_links,
 * migration 20261216224000), kept apart from everything that reads a
 * database so the browser-free parts can be tested on their own.
 *
 * - The link token: 32 random bytes, base64url in the URL /anslut/<token>,
 *   sha256 at rest. It opens the start screen of the link and nothing else.
 * - The sitting secret: 32 random bytes in an HttpOnly cookie, sha256 on the
 *   identity row. It binds what the person may do after BankID to the browser
 *   that identified, so a forwarded or leaked link still asks for a BankID.
 */
import { createHash, randomBytes } from 'crypto'

/** How long a link opens. A newer link to the company ends it sooner. */
export const CLIENT_LINK_TTL_DAYS = 30

/** How long a sitting lasts after the BankID identification. */
export const CLIENT_LINK_SITTING_HOURS = 4

/**
 * The cookie of a sitting on one link: the clear secret whose hash is on the
 * identity row. Named per link, so identifying on a second company's link in
 * the same browser leaves the first sitting as it is.
 */
export function sittingCookieName(linkId: string): string {
  return `accounted-anslut-${cookieSuffix(linkId)}`
}

/** The cookie that carries one link's BankID session id between start and poll, sealed. */
export function bankIdCookieName(linkId: string): string {
  return `accounted-anslut-bankid-${cookieSuffix(linkId)}`
}

function cookieSuffix(linkId: string): string {
  return linkId.replace(/[^0-9a-f]/gi, '').slice(0, 16).toLowerCase()
}

/** How long the BankID cookie lives: a BankID order lasts at most a few minutes. */
export const CLIENT_LINK_BANKID_COOKIE_SECONDS = 10 * 60

// 32 bytes base64url = 43 characters.
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

/** A new link token and its hash. The clear token goes into the URL and the mail only. */
export function generateClientLinkToken(): { token: string; hash: string } {
  const token = randomBytes(32).toString('base64url')
  return { token, hash: sha256Hex(token) }
}

/** A new sitting secret and its hash. The clear secret goes into the HttpOnly cookie only. */
export function generateSittingSecret(): { secret: string; hash: string } {
  const secret = randomBytes(32).toString('base64url')
  return { secret, hash: sha256Hex(secret) }
}

/** A token or a sitting secret has this shape; anything else never reaches the database. */
export function isClientLinkSecretFormat(value: unknown): value is string {
  return typeof value === 'string' && TOKEN_RE.test(value)
}

/** The URL the person opens: `<base>/anslut/<token>`. */
export function clientLinkUrl(baseUrl: string, token: string): string {
  return `${baseUrl.replace(/\/+$/, '')}/anslut/${token}`
}

export function clientLinkExpiresAt(now: number = Date.now()): string {
  return new Date(now + CLIENT_LINK_TTL_DAYS * 24 * 60 * 60 * 1000).toISOString()
}

export function sittingExpiresAt(now: number = Date.now()): string {
  return new Date(now + CLIENT_LINK_SITTING_HOURS * 60 * 60 * 1000).toISOString()
}
