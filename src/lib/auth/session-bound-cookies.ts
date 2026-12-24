import {
  AUTH_COOKIE_FLAGS_MARKER,
  isAuthTokenCookieName,
  supabaseAuthStorageKey,
} from '@/lib/supabase/auth-cookies'
import {
  SESSION_AUTH_METHOD_HINT_COOKIE,
  SESSION_TIMEOUT_COOKIE,
} from '@/lib/auth/session-timeout-shared'
import { BOOKS_GATE_COOKIE } from '@/lib/onboarding/books-gate'

/**
 * Session marker for an EXPLICIT company choice (WL byrå landing). Set only
 * by setActiveCompany, which every deliberate switch funnels through
 * (company switcher, cockpit client entry, onboarding). The middleware's
 * first-membership fallback write-back upserts user_preferences directly and
 * never sets this, so "/" can tell a picked company from an auto-resolved
 * one. Session-scoped on purpose: a new browser session starts unpicked.
 *
 * Defined here, without `next/headers`, so the proxy can clear it when it
 * ends a session; lib/company/context.ts re-exports it.
 */
export const COMPANY_PICKED_COOKIE = 'gnubok-company-picked'

/**
 * Cookies that only mean something while a session exists, cleared with it
 * so nothing identifying stays behind (CASA 6.6.1): the company hint, the
 * per-user home-domain marker, the explicit company choice, the books gate,
 * the timeout state and method hint, and the session-cookie marker. The
 * language cookie stays (a display preference).
 */
const SESSION_BOUND_COOKIES: readonly string[] = [
  'gnubok-company-id',
  'gnubok-home-ok',
  COMPANY_PICKED_COOKIE,
  BOOKS_GATE_COOKIE,
  SESSION_TIMEOUT_COOKIE,
  SESSION_AUTH_METHOD_HINT_COOKIE,
  AUTH_COOKIE_FLAGS_MARKER,
]

/**
 * The cookies a sign-out removes, out of the names the browser holds: every
 * session-bound cookie, and, when the auth server did not confirm the
 * revocation, every chunk of the session cookie and a PKCE verifier too
 * (auth-js leaves them when the call throws or the session could not be
 * read). Both sign-out paths use it: the logout route and the proxy ending a
 * session that belongs on another host.
 */
export function cookiesToClearOnSignOut(
  present: readonly string[],
  revoked: boolean,
): string[] {
  const names = new Set<string>()
  const key = supabaseAuthStorageKey()
  if (!revoked && key) {
    for (const name of present) {
      if (isAuthTokenCookieName(name, key) || name === `${key}-code-verifier`) {
        names.add(name)
      }
    }
  }
  for (const name of SESSION_BOUND_COOKIES) {
    if (present.includes(name)) names.add(name)
  }
  return [...names]
}
