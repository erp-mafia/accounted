import { createServerClient } from '@supabase/ssr'
import {
  requestProtocolFromHeaders,
  supabaseAuthCookieOptions,
} from '@/lib/supabase/cookie-options'
import { clientIpFromHeaders } from '@/lib/supabase/auth-forwarding'
import { userSessionFetch } from '@/lib/supabase/auth-call-budget'
import { withActorHeader } from '@/lib/supabase/actor-header'
import { withTraceHeader } from '@/lib/supabase/trace-header'
import { withCompanyHeader } from '@/lib/supabase/company-pin'
import { withEmptyPagePastEnd } from '@/lib/supabase/page-past-end'
import { withShortGatewayErrorPage } from '@/lib/supabase/gateway-error-page'
import { withStorageAnswerLimit } from '@/lib/supabase/storage-answer-limit'

// During Docker builds, NEXT_PUBLIC_* vars are placeholder sentinels
// replaced at runtime by docker-entrypoint.sh.
const url = process.env.NEXT_PUBLIC_SUPABASE_URL!
const key = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!
const isBuildPlaceholder = url?.startsWith('__')
const safeUrl = isBuildPlaceholder ? 'https://placeholder.supabase.co' : url
const safeKey = isBuildPlaceholder ? 'placeholder' : key

/**
 * Cookie-session client for server components, server actions and routes.
 *
 * Cookie encoding stays the default `user-and-tokens` on purpose.
 * @supabase/ssr 0.12 offers an experimental `cookies.encode: 'tokens-only'`
 * that keeps the user object out of the cookie, but auth-js then substitutes a
 * THROWING proxy for `session.user` wherever no user store holds it: every
 * fresh server request (app/api/mcp-oauth/authorize/route.ts calls
 * `mfa.getAuthenticatorAssuranceLevel()`, which reads `session.user.factors`)
 * and, in the browser, every `getSession().user` read after a session minted
 * by the server-side PKCE callback (reset-password, SendInvoiceDialog) until
 * the next token refresh. The trust problem is solved at the consumers
 * instead: lib/supabase/middleware.ts and lib/auth/require-auth.ts never read
 * MFA state off the cookie's user object (factors come from getUser() or
 * listFactors(), the level from signature-verified claims). Switch the
 * encoding only together with those call sites, and identically here, in
 * client.ts and in middleware.ts: @supabase/ssr requires the two sides to
 * match.
 *
 * The session cookie is server-held: HttpOnly, and Secure over TLS
 * (lib/supabase/cookie-options.ts). Only server code reads it; the browser
 * client gets a short-lived access token from /api/auth/session-token.
 *
 * Its GoTrue calls carry the end user's IP when IP address forwarding is
 * configured (lib/supabase/auth-forwarding.ts), and a refresh for the same
 * refresh token is asked once, not once per request
 * (lib/supabase/auth-call-budget.ts). A counted page past the last row reads
 * as an empty page, not a 416 (lib/supabase/page-past-end.ts), and a
 * gateway's HTML error page as one short message
 * (lib/supabase/gateway-error-page.ts). A file read that storage never answers
 * is given up (lib/supabase/storage-answer-limit.ts). Its PostgREST requests
 * carry the request's trace id, which the audit log keeps
 * (lib/supabase/trace-header.ts).
 *
 * `actsInCompany` keeps the client's writes in that company when the person
 * switches company in another tab (lib/supabase/company-pin.ts). Pass only a
 * company the door has resolved and checked.
 */
export async function createClient(options: { actsInCompany?: string } = {}) {
  // Loaded here, not with the module: next/headers brings React's page
  // runtime (700 kB), and a request with an API key never reads a cookie.
  const { cookies } = await import('next/headers')
  const cookieStore = await cookies()
  const requestHeaders = await currentRequestHeaders()
  const requestProtocol = requestProtocolFromHeaders(requestHeaders)
  const sessionFetch = userSessionFetch(clientIpFromHeaders(requestHeaders))
  const requestFetch = options.actsInCompany ? withCompanyHeader(options.actsInCompany, sessionFetch) : sessionFetch

  return createServerClient(
    safeUrl,
    safeKey,
    {
      global: { fetch: withShortGatewayErrorPage(withEmptyPagePastEnd(withTraceHeader(withStorageAnswerLimit(requestFetch)))) },
      cookieOptions: supabaseAuthCookieOptions(requestProtocol),
      cookies: {
        getAll() {
          return cookieStore.getAll()
        },
        setAll(cookiesToSet) {
          try {
            cookiesToSet.forEach(({ name, value, options }) =>
              cookieStore.set(name, value, options)
            )
          } catch {
            // The `setAll` method was called from a Server Component.
            // This can be ignored if you have middleware refreshing
            // user sessions.
          }
        },
      },
    }
  )
}

/**
 * The headers of the request being served, when there is one. Outside a
 * request scope (scripts, tests without a request) headers() throws: the
 * cookie attributes then follow the deployment alone, and GoTrue calls go
 * out without a forwarded IP.
 */
async function currentRequestHeaders(): Promise<Pick<Headers, 'get'> | null> {
  try {
    const { headers } = await import('next/headers')
    return await headers()
  } catch {
    // Outside a request scope, as the docstring says: no request headers.
    return null
  }
}

export function createServiceClient() {
  // Stateless service-role client: no cookies.
  // Passing user session cookies causes @supabase/ssr to send the
  // user's JWT as the Authorization header, which overrides the
  // service role key and re-enables RLS. A cookie-less client
  // ensures the service role key is used for authorization,
  // properly bypassing RLS on every query.
  // Without a session the audit log reads who acts from the request's
  // actor header (lib/supabase/actor-header.ts); with or without one, it
  // keeps the request's trace id (lib/supabase/trace-header.ts).
  return createServerClient(
    safeUrl,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
    { cookies: { getAll: () => [], setAll: () => {} }, global: { fetch: withShortGatewayErrorPage(withEmptyPagePastEnd(withActorHeader(withTraceHeader(withStorageAnswerLimit())))) } }
  )
}
