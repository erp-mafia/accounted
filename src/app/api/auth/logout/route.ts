import { z } from 'zod'
import { cookies } from 'next/headers'
import { createClient } from '@/lib/supabase/server'
import { createLogger } from '@/lib/logger'
import {
  authError,
  authOk,
  rejectCrossSiteAuthRequest,
} from '@/lib/auth/auth-route-helpers'
import {
  expiredCookieOptions,
  requestProtocolFromHeaders,
} from '@/lib/supabase/cookie-options'
import { cookiesToClearOnSignOut } from '@/lib/auth/session-bound-cookies'

const log = createLogger('auth-logout')

const LogoutSchema = z.object({
  // 'local' ends this browser's session: every sign-out button. 'global' ends
  // every session of the user, on every device: Säkerhet's "Logga ut från
  // alla enheter". The default was supabase-js's global until 2026-11-13,
  // which signed users out on their other devices too.
  scope: z.enum(['global', 'local']).default('local'),
})

/**
 * POST /api/auth/logout
 *
 * Revokes the session at GoTrue (scope local or global) and deletes the
 * HttpOnly session cookie, which page scripts cannot do any more. Replaces
 * every browser supabase.auth.signOut() call.
 *
 * Needs no valid session: a dead or expired one is cleaned up all the same,
 * and an AAL1 session (the MFA verify page's "log out") is allowed through
 * the proxy's MFA gate for exactly this (apiPathSkipsMfaGate). If GoTrue
 * refuses the revocation the cookies are still removed, so the browser is
 * signed out either way; `revoked` says whether the server side ended too.
 */
export async function POST(request: Request) {
  const rejected = rejectCrossSiteAuthRequest(request)
  if (rejected) return rejected

  let body: unknown = {}
  try {
    body = await request.json()
  } catch {
    body = {}
  }
  const parsed = LogoutSchema.safeParse(body ?? {})
  if (!parsed.success) {
    return authError(400, 'validation_error', 'Ogiltig utloggning.', 'Invalid sign-out request.')
  }
  const { scope } = parsed.data

  const supabase = await createClient()
  let revoked = true
  try {
    const { error } = await supabase.auth.signOut({ scope })
    if (error) {
      revoked = false
      log.warn('signOut was refused by the auth server; clearing cookies anyway', {
        status: error.status,
        code: error.code,
      })
    }
  } catch (err) {
    revoked = false
    log.warn('signOut threw; clearing cookies anyway', {
      error: err instanceof Error ? err.message : String(err),
    })
  }

  const response = authOk({ revoked })
  const expired = expiredCookieOptions(requestProtocolFromHeaders(request.headers))
  const cookieStore = await cookies()
  const present = cookieStore.getAll().map((cookie) => cookie.name)
  for (const name of cookiesToClearOnSignOut(present, revoked)) {
    response.cookies.set(name, '', expired)
  }
  return response
}
