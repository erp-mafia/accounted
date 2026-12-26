import { createServerClient } from '@supabase/ssr'
import type { User } from '@supabase/supabase-js'
import { NextResponse, type NextRequest } from 'next/server'
import { createLogger } from '@/lib/logger'
import { shouldExposeTimingHeaders } from '@/lib/observability/timing-headers'
import {
  PROXY_TIMING_HEADER,
  classifyProxyRequest,
  createProxyTimings,
  formatProxyServerTiming,
  proxyRouteTemplate,
  shouldLogProxyCompletion,
  timed,
  type ProxyTimings,
} from '@/lib/supabase/proxy-timing'
import { mfaStepUpApplies, shouldEnforceMfa } from '@/lib/auth/mfa'
import { claimsPinned } from '@/lib/auth/claims'
import { isMultiUserEnforced } from '@/lib/entitlements/multi-user'
import { MULTI_USER_GRACE_DAYS } from '@/lib/entitlements/multi-user-state'
import { apiPathSkipsMfaGate } from '@/lib/auth/api-mfa-gate'
import { MFA_ASSURANCE_HEADER, signNoVerifiedFactor } from '@/lib/auth/mfa-assurance'
import { ACTIVE_COMPANY_HEADER, signActiveCompany } from '@/lib/auth/active-company-verdict'
import { DEFAULT_LOCALE, LOCALE_COOKIE, isLocale } from '@/i18n/config'
import { userHasPassword } from '@/lib/auth/has-password'
import { isEmailOnBrandAllowlist } from '@/lib/auth/brand-signup-gate'
import { safeReturnTo } from '@/lib/auth/safe-return-to'
import { isOpenCompanyPath } from '@/lib/company/open-link'
import { BOOKS_GATE_COOKIE, decideBooksGate } from '@/lib/onboarding/books-gate'
import {
  EMPLOYEE_HOME_PATH,
  isEmployeePortalPath,
  isFormationPath,
  isNoCompanyDashboardPath,
} from '@/lib/company/no-company-routes'
import { normalizeHost, resolveBrandByHost } from '@/lib/branding/resolve'
import { LEGAL_PATHS } from '@/lib/legal/documents'
import { ACCOUNT_MERGE_PAGE } from '@/lib/auth/account-merge-link'
import {
  apiRequestSkipsSessionTimeout,
  createSessionTimeoutState,
  evaluateSessionTimeout,
  fetchAutoLogoutPreference,
  getSessionTimeoutConfig,
  sessionStateMatchesUser,
  sessionStateNeedsRemint,
  sessionTimeoutClearCookieOptions,
  sessionTimeoutCookieOptions,
  signSessionTimeoutState,
  verifySessionTimeoutState,
} from '@/lib/auth/session-timeout'
import {
  expiredCookieOptions,
  httpOnlyCookieOptions,
  requestProtocolFromHeaders,
  supabaseAuthCookieOptions,
} from '@/lib/supabase/cookie-options'
import {
  authTokenCookieNames,
  supabaseAuthStorageKey,
  upgradeLegacyAuthCookies,
} from '@/lib/supabase/auth-cookies'
import { quietRejectedRefreshTokenErrors } from '@/lib/supabase/refresh-token-errors'
import { cookiesToClearOnSignOut } from '@/lib/auth/session-bound-cookies'
import { clientIpFromHeaders } from '@/lib/supabase/auth-forwarding'
import { createAuthServiceWatch, userSessionFetch } from '@/lib/supabase/auth-call-budget'
import { describeRepeatedRequest, reachesRepeatThreshold } from '@/lib/supabase/request-repeat-report'
import {
  apiPathAnswersWithoutSession,
  authUnavailableApiResponse,
  authUnavailablePageResponse,
} from '@/lib/auth/auth-unavailable'
import {
  isSessionAuthMethod,
  SESSION_AUTH_METHOD_HINT_COOKIE,
  SESSION_ENDED_REASON,
  SESSION_TIMEOUT_COOKIE,
  SESSION_TIMEOUT_REASON_HEADER,
  type SessionAuthMethod,
  type SessionTimeoutReason,
} from '@/lib/auth/session-timeout-shared'

const log = createLogger('proxy')

// An expired or rotated refresh token is a sign-out, not an error: auth-js
// logs the refused refresh with console.error (the INITIAL_SESSION event
// that createServerClient's own subscription triggers) while this proxy
// clears the cookies and bounces the request anyway
// (lib/supabase/refresh-token-errors.ts). One quiet line instead.
quietRejectedRefreshTokenErrors(console, (code) => {
  if (code === 'refresh_token_already_used') {
    log.warn('refresh token already used; session treated as signed out', { code })
  } else {
    log.info('refresh token not found; session treated as signed out', { code })
  }
})

/**
 * Marker that the signed-in user is on their home domain, so the affinity
 * check below costs zero queries on the hot path. Expiry re-runs the check,
 * which bounds staleness after team-membership changes.
 *
 * The value is scoped to BOTH the user and the host (`userId~host`): a
 * host-only value let anyone who signed in within the TTL window inherit the
 * previous user's "this is home" verdict in the same browser, skipping the
 * brand-host bounce entirely (found via an account-switch repro,
 * 2026-08-31). A stale host-only cookie from before this change simply never
 * matches, so the check re-runs and the format migrates itself. The `~`
 * separator is unreserved under encodeURIComponent AND a legal raw cookie
 * octet, so the value round-trips byte-identically whether or not the cookie
 * layer percent-encodes.
 */
const HOME_DOMAIN_OK_COOKIE = 'gnubok-home-ok'
const HOME_DOMAIN_OK_MAX_AGE = 15 * 60

/** The `userId~host` value a home-ok cookie must carry to skip the check. */
function homeDomainOkValue(userId: string, host: string): string {
  return `${userId}~${host}`
}

/**
 * Query parameter a home-domain correction adds to the address it sends the
 * browser to. A navigation gets at most one correction: a request that
 * carries it and would be corrected again ends its session here instead
 * (see the affinity check in updateSession).
 */
const HOME_HOP_PARAM = 'home_hop'

/**
 * Whether the request carries HOME_HOP_PARAM, taking it out of
 * `request.nextUrl` so nothing later in the proxy copies it into an address.
 */
function takeHomeHopMarker(request: NextRequest): boolean {
  if (!request.nextUrl.searchParams.has(HOME_HOP_PARAM)) return false
  request.nextUrl.searchParams.delete(HOME_HOP_PARAM)
  return true
}

/**
 * Public API endpoints that never read the session: the build-version probe
 * every open tab polls, the health probe and the anonymous client log sink.
 * They get no Supabase client at all: no getUser() round trip to Supabase
 * Auth, so no token refresh racing the tab's real requests either. Exact
 * paths only. Nothing on them depends on the session, so no session or MFA
 * check is weakened: every route that does read it keeps the full treatment
 * below, and the next one of those refreshes the token and enforces the
 * session timeout as before.
 */
const SESSIONLESS_API_PATHS: ReadonlySet<string> = new Set([
  '/api/version',
  '/api/health',
  '/api/log',
])

/**
 * Auth proxy entry point. Wraps the real work so every request emits one
 * structured log line with per-phase timings, mirroring what withRouteContext
 * does for API routes: without it the proxy's sequential network calls
 * (getUser, session state, company RPC, MFA lookups) were the one part of a
 * request nobody could measure. Outside production the same numbers also
 * travel as a response header (lib/observability/timing-headers.ts):
 * page/RSC/prefetch responses get `Server-Timing` (visible in the browser
 * Timing tab); /api responses get `X-Proxy-Timing` so the route wrapper's
 * own Server-Timing is left alone. Token-carrying paths are collapsed before
 * logging.
 */
export async function updateSession(request: NextRequest) {
  const start = Date.now()
  const timing = createProxyTimings()
  const response = await updateSessionInner(request, timing)
  const totalMs = Date.now() - start
  const pathname = request.nextUrl.pathname
  const kind = classifyProxyRequest(pathname, request.headers)
  if (shouldExposeTimingHeaders()) {
    response.headers.set(
      kind === 'api' ? PROXY_TIMING_HEADER : 'Server-Timing',
      formatProxyServerTiming(timing, totalMs),
    )
  }
  if (shouldLogProxyCompletion(kind, request.cookies.getAll().map((cookie) => cookie.name))) {
    log.info('proxy completed', {
      kind,
      route: proxyRouteTemplate(pathname),
      status: response.status,
      ...timing,
      totalMs,
    })
  }
  return response
}

async function updateSessionInner(
  request: NextRequest,
  timing: ProxyTimings,
): Promise<NextResponse> {
  // Only this proxy may hand a route an MFA verdict or a page render an
  // active-company verdict, and only below, for the request it checked: a
  // client-sent one never travels on.
  request.headers.delete(MFA_ASSURANCE_HEADER)
  request.headers.delete(ACTIVE_COMPANY_HEADER)

  if (SESSIONLESS_API_PATHS.has(request.nextUrl.pathname)) {
    return NextResponse.next({ request })
  }

  let supabaseResponse = NextResponse.next({
    request,
  })
  // Every cookie this proxy writes is HttpOnly (and Secure over TLS), the
  // session cookie included: see lib/supabase/cookie-options.ts.
  const requestProtocol =
    requestProtocolFromHeaders(request.headers) ?? request.nextUrl.protocol
  // GoTrue calls (getUser, refresh) carry the end user's IP when IP address
  // forwarding is configured, and a repeated request does not repeat them:
  // the /user check and the refresh are answered from memory within their
  // budget (lib/supabase/auth-call-budget.ts). `authService` learns when
  // GoTrue could not answer at all.
  const authService = createAuthServiceWatch()
  // Whether the browser brought a session, read from what it sent, before
  // getUser() runs: a request that brought one and leaves without a user had
  // it ended (signed out on another device, the session removed, the refresh
  // token refused), and /login says so.
  const storageKey = supabaseAuthStorageKey()
  const broughtSession =
    storageKey !== null && authTokenCookieNames(request.cookies.getAll(), storageKey).length > 0
  // True while getUser() runs. auth-js removes a session whose refresh it
  // could not complete after the access token expired, and that removal is
  // written through setAll as cookie deletions. When the refresh was only
  // rate limited or the auth service was down, the session is still valid
  // there: those deletions must not reach the browser.
  let checkingSession = true

  const supabase = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      global: {
        fetch: userSessionFetch(clientIpFromHeaders(request.headers), {
          watch: authService,
          replayUser: true,
        }),
      },
      cookieOptions: supabaseAuthCookieOptions(requestProtocol),
      cookies: {
        getAll() {
          return request.cookies.getAll()
        },
        setAll(cookiesToSet) {
          if (checkingSession && authService.unavailable) return
          cookiesToSet.forEach(({ name, value }) =>
            request.cookies.set(name, value)
          )
          supabaseResponse = NextResponse.next({
            request,
          })
          cookiesToSet.forEach(({ name, value, options }) =>
            supabaseResponse.cookies.set(name, value, options)
          )
        },
      },
    }
  )

  // IMPORTANT: Avoid writing any logic between createServerClient and
  // supabase.auth.getUser(). A simple mistake could make it very hard to debug
  // issues with users being randomly logged out.

  const {
    data: { user },
    error: authError,
  } = await timed(timing, 'authMs', () => supabase.auth.getUser())

  // Get the pathname
  const pathname = request.nextUrl.pathname
  // Whether this request arrived by a home-domain correction. The marker is
  // read once and taken out of the URL every later step reads, so no saved
  // destination (the /login `next`, the timeout bounce, the MFA `returnTo`)
  // carries it into a request after a sign-in.
  const arrivedByCorrection = takeHomeHopMarker(request)

  // A session that could not be checked (GoTrue rate limited the refresh,
  // answered 5xx or was unreachable) is not a missing session: its cookies
  // stay, and where a session is required the answer is "try again", never
  // the /login bounce (lib/auth/auth-unavailable.ts). With a user in hand
  // (a refresh that failed while the access token was still valid) the
  // request carries on as usual.
  const sessionUnchecked = !user && authService.unavailable
  checkingSession = sessionUnchecked

  // One line when a session keeps repeating a request, with what the logs
  // otherwise cannot tell (lib/supabase/request-repeat-report.ts).
  if (user) {
    const route = proxyRouteTemplate(pathname)
    if (reachesRepeatThreshold(`${user.id} ${request.method} ${route}`)) {
      log.warn('one session keeps repeating a request', {
        operation: 'request_repeated',
        userId: user.id,
        route,
        ...describeRepeatedRequest({ method: request.method, url: request.nextUrl, headers: request.headers }),
      })
    }
  }
  if (sessionUnchecked) {
    log.warn('session could not be checked: auth service unavailable', {
      operation: 'auth_service_unavailable',
      route: proxyRouteTemplate(pathname),
      retryAfterSeconds: authService.retryAfterSeconds,
    })
  }

  // If the refresh token is stale/invalid, clear the session cookies so the
  // browser stops sending them on every request, INCLUDING /api requests,
  // which previously returned before this cleanup and replayed the dead
  // token forever. Skip on auth routes, the callback needs PKCE cookies
  // intact. scope: 'local' only clears cookies: the refresh token is already
  // dead server-side, and the default global-revoke round-trip re-triggers
  // the failed refresh, the exact AuthApiError this cleans up after.
  if (authError && !user && !sessionUnchecked && !pathname.startsWith('/auth')) {
    try {
      await supabase.auth.signOut({ scope: 'local' })
    } catch (signOutError) {
      // Expected session expiry, not a runtime error.
      console.warn('[middleware] session cleanup after stale refresh token failed', signOutError)
    }
  }

  // A session cookie written before the server-held switch gets the new
  // attributes once, without a logout (lib/supabase/auth-cookies.ts).
  await upgradeLegacyAuthCookies(request, supabaseResponse, requestProtocol)

  const timeoutConfig = getSessionTimeoutConfig()
  const hasAuthorizationHeader = request.headers.get('authorization') !== null

  if (!user) {
    // An unchecked session keeps its timers too: clearing them would restart
    // the absolute window once the auth service answers again.
    if (!sessionUnchecked) clearSessionTimeoutCookies(request, supabaseResponse)
  } else if (
    timeoutConfig.enabled &&
    !apiRequestSkipsSessionTimeout(pathname, hasAuthorizationHeader)
  ) {
    const encodedState = request.cookies.get(SESSION_TIMEOUT_COOKIE)?.value
    const sessionId = await timed(timing, 'sessionMs', () =>
      getSupabaseSessionId(supabase),
    )
    const verifiedState = await timed(timing, 'sessionMs', () =>
      verifySessionTimeoutState(encodedState),
    )

    if (encodedState && !verifiedState) {
      await revokeSessionHere(supabase, 'timed-out')
      return sessionTimeoutResponse(
        request,
        supabaseResponse,
        'absolute',
        'password',
      )
    }

    const stateMatches =
      verifiedState !== null &&
      sessionStateMatchesUser(verifiedState, user.id, sessionId)

    if (
      !verifiedState ||
      !stateMatches ||
      sessionStateNeedsRemint(verifiedState)
    ) {
      const hintedMethod = request.cookies.get(
        SESSION_AUTH_METHOD_HINT_COOKIE,
      )?.value
      const method = isSessionAuthMethod(hintedMethod)
        ? hintedMethod
        : 'password'
      const autoLogout = await timed(timing, 'sessionMs', () =>
        fetchAutoLogoutPreference(supabase, user.id),
      )

      // Unknown preference (failed read): mint nothing, so no fail-open
      // snapshot gets persisted; the next request retries the read.
      if (autoLogout !== null) {
        // A matching pre-toggle cookie keeps its timers: upgrading the shape
        // must not restart the absolute window.
        const state = verifiedState && stateMatches
          ? { ...verifiedState, autoLogout }
          : createSessionTimeoutState({
              userId: user.id,
              sessionId,
              method,
              autoLogout,
            })
        const signedState = await signSessionTimeoutState(state)

        if (signedState) {
          request.cookies.set(SESSION_TIMEOUT_COOKIE, signedState)
          supabaseResponse.cookies.set(
            SESSION_TIMEOUT_COOKIE,
            signedState,
            sessionTimeoutCookieOptions(),
          )
          clearAuthMethodHint(request, supabaseResponse)
        }
      }
    } else {
      const timeoutReason = evaluateSessionTimeout(
        verifiedState,
        timeoutConfig,
      )
      if (timeoutReason) {
        await revokeSessionHere(supabase, 'timed-out')
        return sessionTimeoutResponse(
          request,
          supabaseResponse,
          timeoutReason,
          verifiedState.method,
        )
      }
    }
  }

  // ── API routes ──────────────────────────────────────────────────────────
  // API routes authenticate themselves (requireAuth, API-key Bearer, cron
  // secret, webhook signatures). Middleware runs on them for ONE reason: to
  // close the MFA gap. Many legacy routes hand-roll supabase.auth.getUser()
  // instead of requireAuth(), so without this an authenticated-but-not-MFA-
  // verified (AAL1) cookie session could reach them on the hosted product.
  // Gate ONLY cookie sessions. Bearer-auth SURFACES (/api/v1, the MCP
  // endpoint) and the AAL1 escape-hatch / OAuth routes pass straight through
  // (see apiPathSkipsMfaGate): header presence alone never skips the gate,
  // since the header is attacker-controlled and cookie-authenticated routes
  // ignore it. Pure Bearer callers (cron, webhooks) carry no cookie session,
  // so the `user` guard below already excludes them. Everything else about
  // /api auth stays the route's own responsibility.
  if (pathname.startsWith('/api')) {
    const skipMfaGate = apiPathSkipsMfaGate(
      pathname,
      hasAuthorizationHeader,
    )
    // A cookie session that could not be checked: a route would answer 401,
    // which the browser reads as "signed out" and follows to /login. Bearer
    // surfaces (their header is the credential) and the sign-in routes
    // answer for themselves.
    if (
      sessionUnchecked &&
      !apiPathAnswersWithoutSession(pathname) &&
      !(hasAuthorizationHeader && skipMfaGate)
    ) {
      // A refresh that succeeded before the check failed has its rotated
      // tokens on supabaseResponse: they travel with the 503.
      const response = authUnavailableApiResponse(authService.retryAfterSeconds)
      copyResponseCookies(supabaseResponse, response)
      return response
    }
    // `user` is the getUser() result above: server-authenticated, so its
    // factor list is trustworthy. Only a session with something to step up
    // TO is gated here, whatever NEXT_PUBLIC_REQUIRE_MFA says (see
    // mfaStepUpApplies); forcing enrolment stays the page branch's job, as
    // before. The assurance level itself comes from the signature-verified
    // claims and fails CLOSED (see resolveVerifiedAal), never from the
    // cookie's session object.
    if (
      !skipMfaGate &&
      user &&
      mfaStepUpApplies(user) &&
      userHasVerifiedFactor(user)
    ) {
      const aal = await timed(timing, 'mfaMs', () =>
        resolveVerifiedAal(supabase),
      )
      if (aal !== 'aal2') {
        const response = NextResponse.json(
          { error: 'MFA-verifiering krävs.' },
          { status: 403 },
        )
        copyResponseCookies(supabaseResponse, response)
        return response
      }
    }
    // A user without a verified factor: requireAuth would ask the auth
    // server that once more for an AAL1 session (listFactors(), a second
    // GoTrue round trip per request). getUser() above just answered it, so
    // the route gets the answer, signed for this user and session
    // (lib/auth/mfa-assurance.ts).
    if (!skipMfaGate && user && mfaStepUpApplies(user) && !userHasVerifiedFactor(user)) {
      const sessionId = await timed(timing, 'mfaMs', () => getSupabaseSessionId(supabase))
      const verdict = sessionId
        ? await timed(timing, 'mfaMs', () => signNoVerifiedFactor({ userId: user.id, sessionId }))
        : null
      if (verdict) {
        request.headers.set(MFA_ASSURANCE_HEADER, verdict)
        // The forwarded request headers are fixed when the response is made.
        const forwarded = NextResponse.next({ request })
        copyResponseCookies(supabaseResponse, forwarded)
        return forwarded
      }
    }
    return supabaseResponse
  }

  // Invite pages: accessible to everyone, signed in or not. A user who
  // already has an account and is signed in should still be able to land on
  // /invite/[token] to accept the invite with one click (see
  // app/invite/[token]/page.tsx). If we bounce them to '/', they never see
  // the invite at all.
  if (pathname.startsWith('/invite')) {
    return supabaseResponse
  }

  // The mailed account-merge link (/account/merge/<token>): the page only
  // moves the token into the tab's storage and goes on to /account/merge,
  // which requires a session as every page does. Letting the token page
  // through unbounced keeps the token out of the ?next= and ?returnTo= of a
  // sign-in or second step on the way (app/(auth)/account/merge).
  if (pathname.startsWith(`${ACCOUNT_MERGE_PAGE}/`)) {
    return supabaseResponse
  }

  // Public payslip pages, the token in the URL is the authentication
  // (resolved server-side against salary_payslip_links). Employees have no
  // account; bouncing them to /login would make every emailed payslip link
  // dead. See app/payslip/[token]/page.tsx.
  if (pathname.startsWith('/payslip')) {
    return supabaseResponse
  }

  // The signatory link: a firmatecknare opens /koppla/<token> to give the
  // bank consent for a company without an account (the token is resolved
  // server-side against bank_connect_invites). See app/koppla/[token]/page.tsx.
  if (pathname.startsWith('/koppla')) {
    return supabaseResponse
  }

  // The client connect link: a byrå's client opens /anslut/<token> to
  // identify with BankID and connect the company (bank, Skatteverket, Kivra)
  // without an account (the token is resolved server-side against
  // client_connect_links). See app/anslut/[token]/page.tsx.
  if (pathname.startsWith('/anslut/')) {
    return supabaseResponse
  }

  // The payment signing link: a firmatecknare opens /betala/<token> to sign a
  // basket of approved bank payments for a company without an account (the
  // token is resolved server-side against payment_signing_links). See
  // app/betala/[token]/page.tsx.
  if (pathname.startsWith('/betala')) {
    return supabaseResponse
  }

  // The attest mail's link: an attester opens /attest/<token> to approve or
  // reject a supplier invoice without signing in (the token is resolved
  // server-side against supplier_invoice_attest_links). See
  // app/attest/[token]/page.tsx.
  if (pathname.startsWith('/attest/')) {
    return supabaseResponse
  }

  // The signing link: a signer opens /signera/<token> to read a document and
  // sign it with BankID without an account (the token is resolved server-side
  // against signing_request_signers). See app/signera/[token]/page.tsx.
  if (pathname.startsWith('/signera/')) {
    return supabaseResponse
  }

  // A proposal's BankID link: a person who may approve it opens
  // /godkann/<token> to approve or reject it with BankID without signing in
  // (the token is checked server-side against pending_operation_bankid_links,
  // and the BankID must belong to someone who may approve it). See
  // app/godkann/[token]/page.tsx.
  if (pathname.startsWith('/godkann/')) {
    return supabaseResponse
  }

  // The reminder mail's answer link: a customer opens /invoice-action/<token>
  // to answer "Jag har betalat" or "Något stämmer inte" without an account
  // (the token is resolved server-side against invoice_reminders). See
  // app/(public)/invoice-action/[token]/page.tsx.
  if (pathname.startsWith('/invoice-action/')) {
    return supabaseResponse
  }

  // The public check of a signed copy: anyone holding a PDF signed through
  // Accounted can see whether it is the copy that was signed (the browser
  // hashes the file; only the SHA-256 is sent). See app/verifiera/page.tsx.
  if (pathname === '/verifiera') {
    return supabaseResponse
  }

  // Reset-password is reachable in both auth states. The recovery flow lands
  // here with a fresh session (created by the OTP exchange in /auth/callback)
  // precisely so the user can call supabase.auth.updateUser({ password }). If
  // we bounce authenticated users to '/', the recovery email link silently
  // fails. An already-logged-in user typing /reset-password directly just gets
  // the same "change password" experience as in settings: no security loss.
  if (pathname.startsWith('/reset-password')) {
    return supabaseResponse
  }

  // Email-change confirmations are reachable in both auth states, for the
  // same reason as /reset-password above. The change starts in settings, so
  // the confirmation links are usually clicked while still logged in, and the
  // completing verify mints a fresh session itself. Bouncing authenticated
  // requests off these paths (a) dropped the confirmation click before
  // verifyOtp could consume the token, so the change never completed, and
  // (b) hid the /auth/email-change status page in exactly the success case.
  // Hook-built links carry type=email_change; stock GoTrue links verify on
  // the GoTrue host and return through redirect_to with only the
  // flow=email_change marker that /api/account/email stamps on it, so both
  // shapes must pass. A hook-built link waits on /auth/confirm for its click
  // (lib/auth/confirm-link.ts), so that page passes with the same markers.
  if (
    pathname.startsWith('/auth/email-change') ||
    ((pathname.startsWith('/auth/callback') || pathname.startsWith('/auth/confirm')) &&
      (request.nextUrl.searchParams.get('type') === 'email_change' ||
        request.nextUrl.searchParams.get('flow') === 'email_change'))
  ) {
    return supabaseResponse
  }

  // Public agent-discovery + API docs surfaces. /llms.txt and /llms-full.txt
  // exist FOR anonymous consumers (the llms.txt convention targets logged-out
  // crawlers and IDE agents), and /docs is the public API documentation the
  // OpenAPI spec and the installable accounted-api skill link to. None of it
  // reads the session. Without this branch every anonymous hit 307-bounced to
  // /login, which silently broke agent discovery on the hosted product
  // (openapi.json only escaped because the proxy matcher skips .json paths).
  // Logged-in users fall through to the same content: no redirect either way.
  if (
    pathname === '/llms.txt' ||
    pathname === '/llms-full.txt' ||
    pathname === '/docs' ||
    pathname.startsWith('/docs/')
  ) {
    return supabaseResponse
  }

  // The legal documents (terms, privacy policy, DPA, sub-processor list) are
  // read before an account exists: the register page links them, and a
  // prospect's lawyer opens them cold. Bouncing them to /login, as every
  // unlisted path is, made the published privacy policy unreachable.
  if (LEGAL_PATHS.includes(pathname)) {
    return supabaseResponse
  }

  // Public auth routes: allow access
  if (
    pathname.startsWith('/login') ||
    pathname.startsWith('/register') ||
    pathname.startsWith('/auth') ||
    pathname.startsWith('/sandbox')
  ) {
    // If user is logged in and trying to access auth pages, redirect to the
    // destination the auth page would have sent them to, dashboard otherwise.
    // /login?next=… is set by callers like the MCP OAuth authorize endpoint
    // and by the bounce below; discarding the whole query string here
    // stranded an already-signed-in user on the dashboard instead of the
    // deep link they clicked. Only /login and /register carry `next`;
    // /auth (the PKCE callback) and /sandbox bounce to '/' exactly as before.
    if (user) {
      const carriesDestination =
        pathname.startsWith('/login') || pathname.startsWith('/register')
      const destination = carriesDestination
        ? safeReturnTo(request.nextUrl.searchParams.get('next'), '/')
        : '/'
      return redirectWithAuthCookies(
        supabaseResponse,
        new URL(destination, request.url),
      )
    }
    return supabaseResponse
  }

  // Protected routes - require authentication
  if (!user) {
    if (sessionUnchecked) {
      const response = authUnavailablePageResponse(
        authService.retryAfterSeconds,
        request.cookies.get(LOCALE_COOKIE)?.value === 'en' ? 'en' : 'sv',
      )
      copyResponseCookies(supabaseResponse, response)
      return response
    }
    return bounceToAuth(request, supabaseResponse, '/login', broughtSession ? SESSION_ENDED_REASON : null)
  }

  // ── Home-domain affinity (WL, product call 2026-08-05) ──────────────────
  // Every signed-in user has a home domain: byrå team members home on their
  // brand's domain, everyone else on the platform app URL, except a byrå's
  // client users, whose home is the byrå domain their companies live under.
  // On a mismatch the request is redirected to the home domain's root:
  // sessions are per domain, so the user lands on the RIGHT branded login
  // and signs in there ("the domain corrects itself"). This complements the
  // WL-01 signpost, which handles per-company homing INSIDE a domain and
  // stays the answer for multi-domain company rosters. Exemption: byrå
  // staff who also have canonical-homed companies stay put on the canonical
  // host; the signpost handles per-company homing.
  const homeOutcome = await resolveHomeDomainOutcome(
    supabase,
    user.id,
    user.email ?? null,
    request,
  )
  if (homeOutcome.redirectTo) {
    // At most one correction per navigation. A request that arrived by one
    // and would be sent on again means two accounts in one browser: this
    // host holds a session homed elsewhere, and the host it came from holds
    // one homed here (a byrå member signed out on the brand host only, then
    // another account signed in there). Each host would send the browser to
    // the other without end. The session here is no use on this host, where
    // every page sends it away, so it ends and the person signs in here.
    if (arrivedByCorrection) {
      const present = [
        ...request.cookies.getAll(),
        ...supabaseResponse.cookies.getAll(),
      ].map((cookie) => cookie.name)
      const revoked = await revokeSessionHere(supabase, 'foreign-host')
      const expired = expiredCookieOptions(requestProtocol)
      for (const name of cookiesToClearOnSignOut(present, revoked)) {
        supabaseResponse.cookies.set(name, '', expired)
      }
      return bounceToAuth(request, supabaseResponse, '/login', SESSION_ENDED_REASON)
    }
    homeOutcome.redirectTo.searchParams.set(HOME_HOP_PARAM, '1')
    return redirectWithAuthCookies(supabaseResponse, homeOutcome.redirectTo)
  }
  if (homeOutcome.cacheOk) {
    supabaseResponse.cookies.set(
      HOME_DOMAIN_OK_COOKIE,
      homeDomainOkValue(user.id, normalizeHost(request.nextUrl.hostname)),
      httpOnlyCookieOptions(HOME_DOMAIN_OK_MAX_AGE, requestProtocol),
    )
  }
  // The correction brought the person home: one more hop to the same address
  // without the marker, so a reload, a bookmark or the page's own requests
  // never carry it into a later navigation (or another account's session).
  if (arrivedByCorrection) {
    return redirectWithAuthCookies(
      supabaseResponse,
      new URL(request.nextUrl.pathname + request.nextUrl.search, request.url),
    )
  }

  // /mfa/enroll: gate behind has-password. BankID-only users who reach this
  // page can lock themselves out: Supabase requires AAL2 to change password
  // or unenroll MFA, and AAL2 needs a prior password sign-in. Force them to
  // set a password first. The /account/set-password page does that and routes
  // back here via ?returnTo. Thread the inner returnTo through so the user
  // ends up on their original destination after the full chain completes.
  if (pathname.startsWith('/mfa/enroll')) {
    if (!userHasPassword(user)) {
      const innerReturnTo = request.nextUrl.searchParams.get('returnTo')
      const mfaTarget = `/mfa/enroll${
        innerReturnTo ? `?returnTo=${encodeURIComponent(innerReturnTo)}` : ''
      }`
      return redirectWithAuthCookies(
        supabaseResponse,
        new URL(
          `/account/set-password?returnTo=${encodeURIComponent(mfaTarget)}`,
          request.url,
        ),
      )
    }
    return supabaseResponse
  }

  // Other MFA pages: accessible to authenticated users (AAL1+), skip MFA enforcement
  if (pathname.startsWith('/mfa/')) {
    return supabaseResponse
  }

  // /account/set-password is the escape hatch from the BankID/MFA lockout
  // and must be reachable even when the user has no company yet (e.g. mid-
  // onboarding) and is at AAL1.
  if (pathname.startsWith('/account/set-password')) {
    return supabaseResponse
  }

  // Resolve the active company at most once per request: both the MFA
  // enrollment gate and the company-context block below need it, and the
  // resolution costs DB round trips.
  let resolvedCompany: {
    companyId: string | null
    locale: string | null
    degraded: boolean
  } | null = null
  const resolveCompanyOnce = async () =>
    (resolvedCompany ??= await timed(timing, 'companyMs', () =>
      resolveCompanyForMiddleware(supabase, user.id, request),
    ))

  // MFA enforcement (application-side only, not RLS). Two obligations: a
  // user with a verified factor is stepped up to AAL2 whatever
  // NEXT_PUBLIC_REQUIRE_MFA says (mfaStepUpApplies), and a user without one
  // is sent to enrol only while the flag requires MFA (shouldEnforceMfa).
  // The factor list is read off the server-authenticated getUser() result
  // above, never off the cookie session.
  const hasVerifiedFactor = userHasVerifiedFactor(user)
  const stepUpOwed = hasVerifiedFactor && mfaStepUpApplies(user)
  const enrolmentOwed = !hasVerifiedFactor && shouldEnforceMfa(user)
  if (stepUpOwed || enrolmentOwed) {
    const aal = await timed(timing, 'mfaMs', () => resolveVerifiedAal(supabase))

    // Nothing below applies at AAL2: reaching it requires having verified a
    // challenge on a verified factor. Deliberately also skipped for a user
    // who unenrols their last factor mid-session: the JWT keeps aal2 until
    // the next token refresh, so the enrolment bounce lands on the refresh
    // instead of the next click (unchanged from the listFactors-era gate,
    // PR #1922).
    if (aal !== 'aal2') {
      // A cookie edited to hide the factor used to sail past this bounce, and
      // because the enrolment check below then found the factor server-side,
      // straight onto the page at AAL1: hence the server-side factor list.
      // Reading it off getUser() also drops the listFactors() round trip
      // that check used to pay: auth-js implements listFactors() as that very
      // getUser() call.
      if (stepUpOwed) {
        return bounceToAuth(request, supabaseResponse, '/mfa/verify')
      }

      // MFA required but no factor enrolled yet: force enrolment. Skipped
      // for users with no companies (still setting up).
      const { companyId: companyIdForMfa } = await resolveCompanyOnce()
      if (companyIdForMfa) {
        return bounceToAuth(request, supabaseResponse, '/mfa/enroll')
      }
    }
  }

  // Company context resolution
  const cookieCompanyId = request.cookies.get('gnubok-company-id')?.value
  const { companyId, locale: dbLocale, degraded } = await resolveCompanyOnce()

  // Hand the render the company resolved here, so the dashboard does not
  // resolve it a second time for the same request (lib/auth/
  // active-company-verdict.ts). GET only: a Server Action (POST) can switch
  // the company before its own render, so it keeps resolving for itself. A
  // degraded resolution vouches for nothing.
  if (!degraded && companyId && request.method === 'GET') {
    const verdict = await timed(timing, 'companyMs', async () => {
      const sessionId = await getSupabaseSessionId(supabase)
      return sessionId ? signActiveCompany({ userId: user.id, sessionId, companyId }) : null
    })
    if (verdict) {
      request.headers.set(ACTIVE_COMPANY_HEADER, verdict)
      // The forwarded request headers are fixed when the response is made.
      const forwarded = NextResponse.next({ request })
      copyResponseCookies(supabaseResponse, forwarded)
      supabaseResponse = forwarded
    }
  }

  // Forward the pathname so server layouts can branch on it (e.g. render a
  // no-company shell for /settings/account).
  supabaseResponse.headers.set('x-pathname', pathname)

  // If the cookie pointed at a company we can no longer resolve (e.g.
  // archived), clear it so the browser stops sending it. Never on degraded
  // resolution: a transient query failure must not wipe a valid cookie.
  if (!degraded && cookieCompanyId && cookieCompanyId !== companyId) {
    supabaseResponse.cookies.set('gnubok-company-id', '', expiredCookieOptions(requestProtocol))
  }

  // Sync the locale cookie from user_preferences. This keeps next-intl's
  // request config (which reads the cookie) consistent with the DB value
  // without forcing every RSC render to query the database itself.
  const cookieLocale = request.cookies.get(LOCALE_COOKIE)?.value
  const effectiveLocale = isLocale(dbLocale) ? dbLocale : DEFAULT_LOCALE
  if (!degraded && cookieLocale !== effectiveLocale) {
    // HttpOnly: only the server reads it (i18n/request.ts).
    supabaseResponse.cookies.set(
      LOCALE_COOKIE,
      effectiveLocale,
      httpOnlyCookieOptions(60 * 60 * 24 * 365, requestProtocol),
    )
  }

  // Routes that stay accessible when the user has no active company.
  // Needed so a user who archived their last company can still delete
  // their account without being trapped on /onboarding forever. The
  // dashboard pages (Profil and the delete-account page) come from one list
  // shared with the dashboard layout (lib/company/no-company-routes.ts).
  const isNoCompanyAllowed =
    pathname.startsWith('/onboarding') ||
    pathname.startsWith('/select-company') ||
    isFormationPath(pathname) ||
    isNoCompanyDashboardPath(pathname) ||
    isEmployeePortalPath(pathname) ||
    isOpenCompanyPath(pathname) ||
    // Merging another login in may be what brings this one its companies.
    pathname.startsWith(ACCOUNT_MERGE_PAGE) ||
    pathname.startsWith('/api/account/') ||
    pathname.startsWith('/api/company')

  // No companies: redirect to the picker if we have BankID enrichment for
  // this user, otherwise the manual wizard. Either way, allow the escape-hatch
  // routes to pass through.
  if (!companyId) {
    if (isNoCompanyAllowed) {
      return supabaseResponse
    }

    // Degraded resolution (a query FAILED, as opposed to returning no rows)
    // means the user's companies are unknown, not absent. Fail open: pass
    // the request through and let the layout's own resolution retry or
    // surface an error. Redirecting here showed fully onboarded users the
    // onboarding wizard again on a transient failure (issue #1053).
    if (degraded) {
      return supabaseResponse
    }

    // Byrå team members (any role: deliberately NOT gated by
    // isCockpitLandingRole even after the 2026-08-27 owner/admin landing
    // gate, because a plain member with zero companies has nowhere else to
    // land) with zero client companies (a fresh byrå) home to the
    // EMPTY cockpit, never to the company onboarding wizard: clients are
    // created from the cockpit, and forcing the wizard here would make a
    // byrå user create a personal company just to get in. Cockpit-shaped
    // paths pass through (the dashboard layout renders its no-company shell);
    // everything else is steered to /byra. API requests pass through so the
    // routes' own guards answer with JSON instead of an HTML redirect.
    // The query runs only in the rare no-company state: zero hot-path cost.
    const { data: byraRows } = await supabase
      .from('team_members')
      .select('role, teams:team_id!inner(kind)')
      .eq('user_id', user.id)
      .eq('teams.kind', 'byra')
    const isByraMember = (byraRows ?? []).length > 0
    if (isByraMember) {
      const isByraNoCompanyAllowed =
        pathname.startsWith('/byra') ||
        pathname.startsWith('/clients') ||
        pathname.startsWith('/companies/new') ||
        pathname.startsWith('/settings') ||
        pathname.startsWith('/api/')
      if (isByraNoCompanyAllowed) {
        return supabaseResponse
      }
      return redirectWithAuthCookies(supabaseResponse, new URL('/byra', request.url))
    }

    // An employee with their own login for reporting absence is never a
    // company member: their home is the absence page, never the company
    // onboarding wizard. caller_has_employee_login() answers one boolean
    // about the caller (a live, accepted login of an active employee in a
    // company that is not archived). The query runs only in the no-company
    // state. A failed read falls through to the redirect below, as before.
    const { data: hasEmployeeLogin } = await supabase.rpc('caller_has_employee_login')
    if (hasEmployeeLogin === true) {
      return redirectWithAuthCookies(supabaseResponse, new URL(EMPLOYEE_HOME_PATH, request.url))
    }

    // Enrichment lives in the user-keyed `bankid_enrichment` table (migration
    // 20260506160000), it cannot live in extension_data, which is
    // company-scoped, and the user has no company yet on this path.
    const { data: enrichmentRow } = await supabase
      .from('bankid_enrichment')
      .select('user_id')
      .eq('user_id', user.id)
      .maybeSingle()

    const destination = enrichmentRow ? '/select-company' : '/onboarding'
    return redirectWithAuthCookies(
      supabaseResponse,
      new URL(destination, request.url),
    )
  }

  // Set company cookie on the response so downstream requests have it
  supabaseResponse.cookies.set(
    'gnubok-company-id',
    companyId,
    httpOnlyCookieOptions(60 * 60 * 24 * 365, requestProtocol),
  )

  // Allow access to onboarding (for adding new companies), select-company, and companies/new
  if (pathname.startsWith('/select-company') || pathname.startsWith('/companies/new') || pathname.startsWith('/onboarding')) {
    return supabaseResponse
  }

  // First-session books gate (issue #2438): a company the journey just
  // created keeps the dashboard closed until act two (import, bank,
  // Skatteverket) has run or been skipped. Cookie-scoped and self-expiring:
  // no database read on the hot path, and a stale cookie for another
  // company is simply ignored.
  const booksGate = decideBooksGate({
    pathname,
    search: request.nextUrl.search,
    cookieCompanyId: request.cookies.get(BOOKS_GATE_COOKIE)?.value,
    activeCompanyId: companyId,
  })
  if (booksGate.action === 'redirect') {
    return redirectWithAuthCookies(supabaseResponse, new URL(booksGate.to, request.url))
  }

  return supabaseResponse
}

async function getSupabaseSessionId(
  supabase: ReturnType<typeof createServerClient>,
): Promise<string | null> {
  if (typeof supabase.auth.getClaims !== 'function') return null

  try {
    const { data } = await supabase.auth.getClaims()
    return typeof data?.claims?.session_id === 'string'
      ? data.claims.session_id
      : null
  } catch (error) {
    console.warn('[middleware] could not resolve Supabase session id', error)
    return null
  }
}

/**
 * Whether the SERVER-authenticated user carries a verified MFA factor.
 *
 * Only ever call this with the getUser() result: GoTrue returns `factors` on
 * /user (auth-js's listFactors() is that same call, filtered), so reading it
 * off the round trip the proxy has already paid costs nothing extra. The
 * server omits an empty list, so a missing array means "no factor", exactly
 * the reading listFactors() would give.
 *
 * Never call it with a user deserialised from the session cookie: the
 * sb-*-auth-token cookie is unsigned base64 JSON, so whoever holds the
 * password can strip `factors` from it and make an enrolled account look
 * like one with nothing to step up to.
 */
function userHasVerifiedFactor(user: Pick<User, 'factors'>): boolean {
  return user.factors?.some((factor) => factor.status === 'verified') ?? false
}

/**
 * Assurance level of the current session, read from the signature-verified
 * JWT claims: getClaims() checks the token locally against the cached JWKS
 * (server-side for HS256 projects) and the iss/aud pinning is the same one
 * require-auth applies. Returns null on ANY failure so both MFA gates fail
 * closed; each failure is logged because a spike means MFA users are being
 * refused, which must be visible in production.
 *
 * Deliberately not `mfa.getAuthenticatorAssuranceLevel()`: called without a
 * JWT it computes `nextLevel` from `session.user.factors`, and that session
 * is the editable cookie described on userHasVerifiedFactor. Its
 * `currentLevel` happens to be sound (the JWT the preceding getUser() was
 * accepted with), but the two halves come as one answer, so neither gate
 * consumes it any more (security audit 2026-09).
 */
async function resolveVerifiedAal(
  supabase: ReturnType<typeof createServerClient>,
): Promise<string | null> {
  if (typeof supabase.auth.getClaims !== 'function') {
    console.error('[middleware] getClaims unavailable; treating session as not MFA-assured')
    return null
  }

  try {
    const { data, error } = await supabase.auth.getClaims()
    const claims = data?.claims
    if (error || !claims) {
      console.error('[middleware] getClaims failed; treating session as not MFA-assured', error)
      return null
    }
    if (!claimsPinned(claims)) {
      console.error('[middleware] getClaims iss/aud pinning failed; treating session as not MFA-assured', {
        iss: claims.iss,
        aud: claims.aud,
      })
      return null
    }
    return typeof claims.aal === 'string' ? claims.aal : null
  } catch (error) {
    console.error('[middleware] getClaims threw; treating session as not MFA-assured', error)
    return null
  }
}

/**
 * Revoke this browser's session at GoTrue (scope local). The result says
 * whether GoTrue confirmed it. auth-js removes the session cookie through
 * setAll either way, except when the call throws or the session could not
 * be read; callers that must not leave it behind clear it themselves when
 * the result is false.
 */
async function revokeSessionHere(
  supabase: ReturnType<typeof createServerClient>,
  what: 'timed-out' | 'foreign-host',
): Promise<boolean> {
  try {
    const { error } = await supabase.auth.signOut({ scope: 'local' })
    return !error
  } catch (error) {
    console.warn(`[middleware] ${what} session revocation failed`, error)
    return false
  }
}

function clearAuthMethodHint(
  request: NextRequest,
  response: NextResponse,
): void {
  if (!request.cookies.has(SESSION_AUTH_METHOD_HINT_COOKIE)) return
  request.cookies.delete(SESSION_AUTH_METHOD_HINT_COOKIE)
  response.cookies.set(SESSION_AUTH_METHOD_HINT_COOKIE, '', expiredCookieOptions())
}

function clearSessionTimeoutCookies(
  request: NextRequest,
  response: NextResponse,
): void {
  if (request.cookies.has(SESSION_TIMEOUT_COOKIE)) {
    request.cookies.delete(SESSION_TIMEOUT_COOKIE)
    response.cookies.set(
      SESSION_TIMEOUT_COOKIE,
      '',
      sessionTimeoutClearCookieOptions(),
    )
  }
  clearAuthMethodHint(request, response)
}

function copyResponseCookies(from: NextResponse, to: NextResponse): void {
  for (const cookie of from.cookies.getAll()) {
    to.cookies.set(cookie)
  }
}

/**
 * Redirect that carries the auth cookies queued on `authResponse`.
 *
 * auth-js writes through the `setAll` callback while `getUser()` runs: a
 * successful refresh puts the ROTATED tokens on the response, a dead session
 * puts the cookie DELETIONS there. A bare `NextResponse.redirect()` throws
 * both away, so the browser replays the old cookie on the very next request:
 * a consumed refresh token on the happy path, and a dead one on the expiry
 * path, where production showed the bounce and the following /login each
 * spending their own GoTrue 400 about 100 ms apart. Every response that
 * replaces `supabaseResponse` has to go through here (or through
 * `copyResponseCookies`, for the non-redirect ones).
 */
function redirectWithAuthCookies(
  authResponse: NextResponse,
  url: URL | string,
): NextResponse {
  const response = NextResponse.redirect(url)
  copyResponseCookies(authResponse, response)
  return response
}

function sessionTimeoutResponse(
  request: NextRequest,
  authResponse: NextResponse,
  reason: SessionTimeoutReason,
  method: SessionAuthMethod,
): NextResponse {
  clearSessionTimeoutCookies(request, authResponse)

  if (request.nextUrl.pathname.startsWith('/api')) {
    const response = NextResponse.json(
      {
        error: {
          code: 'SESSION_EXPIRED',
          message: reason === 'idle'
            ? 'Sessionen har upphört på grund av inaktivitet.'
            : 'Sessionen har upphört av säkerhetsskäl.',
          message_en: reason === 'idle'
            ? 'The session expired due to inactivity.'
            : 'The session expired for security reasons.',
          reason,
        },
      },
      { status: 401 },
    )
    response.headers.set(SESSION_TIMEOUT_REASON_HEADER, reason)
    response.headers.set('Cache-Control', 'no-store')
    copyResponseCookies(authResponse, response)
    return response
  }

  const url = new URL('/login', request.url)
  url.searchParams.set('reason', reason)
  url.searchParams.set('method', method)
  const destination = safeReturnTo(
    request.nextUrl.pathname + request.nextUrl.search,
    '/',
  )
  if (destination !== '/') url.searchParams.set('next', destination)

  const response = NextResponse.redirect(url)
  response.headers.set('Cache-Control', 'no-store')
  copyResponseCookies(authResponse, response)
  return response
}

/**
 * Which query parameter each auth page reads its post-auth destination from.
 * /login reads `next` (app/(auth)/login/page.tsx), the MFA pages read
 * `returnTo` (app/(auth)/mfa/verify/page.tsx, app/(auth)/mfa/enroll/page.tsx).
 * Sending the wrong name is a silent no-op, so the mapping is explicit
 * rather than guessed per call site.
 */
const AUTH_DESTINATION_PARAM = {
  '/login': 'next',
  '/mfa/verify': 'returnTo',
  '/mfa/enroll': 'returnTo',
} as const

/**
 * Bounce to an auth page, remembering where the user was heading.
 *
 * Fixes two things the hand-rolled redirects did wrong. (1) Cloning
 * `request.nextUrl` and overwriting only `pathname` carried the ORIGINAL
 * query string onto the auth page: /settings/billing?success=1 arrived as
 * /login?success=1, a stray parameter the login page never asked for. The
 * URL here is built fresh from the request origin, so it holds nothing but
 * the one parameter we set. (2) The destination itself was dropped, so
 * emailed deep links and payment returns landed on the dashboard after
 * sign-in instead of where the user was going.
 *
 * Open-redirect guard: the destination is the CURRENT request's path plus
 * query, run through `safeReturnTo`, which admits same-origin relative paths
 * only. Absolute URLs, protocol-relative `//evil.com`, and the encoded forms
 * that normalise into one are rejected, and a rejected (or absent, or
 * root) destination degrades to a bare bounce with no parameter at all.
 * Nothing attacker-supplied is reflected unvalidated.
 *
 * MFA semantics are untouched: this only decorates the URL of a redirect
 * that was going to happen anyway, on exactly the same conditions. The auth
 * pages navigate to the destination only after the step-up succeeds, and the
 * next request re-runs this same gate regardless.
 *
 * The bounce also has to carry the cookies auth-js queued on the response
 * while `getUser()` ran, hence `authResponse`: see
 * `redirectWithAuthCookies`.
 *
 * `reason` (SESSION_ENDED_REASON) tells /login the browser had a session
 * that is gone, so the page says why the user is there instead of a bare
 * sign-in form. A fixed word, never anything from the request.
 */
function bounceToAuth(
  request: NextRequest,
  authResponse: NextResponse,
  target: keyof typeof AUTH_DESTINATION_PARAM,
  reason: typeof SESSION_ENDED_REASON | null = null,
) {
  // Absolute-path reference: replaces path AND clears query/fragment.
  const url = new URL(target, request.url)
  const destination = safeReturnTo(
    request.nextUrl.pathname + request.nextUrl.search,
    '/',
  )
  const query: string[] = []
  if (destination !== '/') {
    query.push(`${AUTH_DESTINATION_PARAM[target]}=${encodeURIComponent(destination)}`)
  }
  if (reason) query.push(`reason=${reason}`)
  if (query.length > 0) url.search = query.join('&')
  return redirectWithAuthCookies(authResponse, url)
}

/**
 * Hosts that carry no brand affinity: local dev and direct Vercel
 * deployment URLs must never bounce a signed-in user to a product domain.
 */
function isAffinityExemptHost(host: string): boolean {
  return (
    !host ||
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.vercel.app') ||
    /^\d{1,3}(\.\d{1,3}){3}$/.test(host)
  )
}

/**
 * Decide whether this signed-in request sits on the user's home domain.
 *
 * Rules (product call 2026-08-05):
 *   1. A byrå team member's home is their brand's domain: any other product
 *      host (a foreign byrå domain OR the platform domain) redirects there,
 *      EXCEPT on the canonical platform host when the member also has a
 *      company homed there (a company whose team has no brand): they stay,
 *      and the WL-01 signpost handles per-company homing.
 *   2. A non-member on a brand domain redirects to the platform app URL,
 *      UNLESS one of their companies is homed under that brand's team (the
 *      byrå's own client users log in on the byrå domain).
 *   3. Everyone else stays put.
 *
 * `cacheOk` marks a positive "this is home" verdict, cached by the caller in
 * a cookie scoped to this user and host. Query failures fail open with no
 * caching, so a transient error neither locks anyone out nor sticks for a
 * TTL window.
 */
async function resolveHomeDomainOutcome(
  supabase: ReturnType<typeof createServerClient>,
  userId: string,
  userEmail: string | null,
  request: NextRequest,
): Promise<{ redirectTo: URL | null; cacheOk: boolean }> {
  const stay = { redirectTo: null, cacheOk: false }
  const host = normalizeHost(request.nextUrl.hostname)
  if (isAffinityExemptHost(host)) return stay
  // The cached verdict must belong to THIS user: a host-only match let a
  // second account signed in within the TTL window ride the first account's
  // verdict and skip the brand-host bounce.
  if (request.cookies.get(HOME_DOMAIN_OK_COOKIE)?.value === homeDomainOkValue(userId, host)) {
    return stay
  }

  // Rule 1: the user's own byrå brand domains (RLS: members read their brand).
  const { data: byraRows, error: byraError } = await supabase
    .from('team_members')
    .select('teams:team_id!inner(kind, brands(domain))')
    .eq('user_id', userId)
    .eq('teams.kind', 'byra')
  if (byraError) {
    console.error('[middleware] home-domain byrå lookup failed', byraError)
    return stay
  }

  const byraDomains: string[] = []
  for (const row of byraRows ?? []) {
    const teams = (row as { teams?: { brands?: unknown } | null }).teams
    const brands = teams?.brands
    // One brand per team (brands.team_id unique): PostgREST returns an
    // object, but tolerate the array shape too.
    const list = Array.isArray(brands) ? brands : brands ? [brands] : []
    for (const entry of list) {
      const domain = (entry as { domain?: unknown }).domain
      if (typeof domain === 'string' && domain) byraDomains.push(normalizeHost(domain))
    }
  }
  if (byraDomains.length > 0) {
    if (byraDomains.includes(host)) return { redirectTo: null, cacheOk: true }

    // Exemption: a byrå member who ALSO belongs to a company homed on the
    // canonical domain (its team has no brand, or no team at all) must be
    // able to reach that company somewhere, and the canonical host is its
    // only home. Redirecting them off canonical made their own company
    // deterministically unreachable: on the brand host it renders as a
    // non-clickable signpost pointing right back at canonical. So on the
    // canonical host, stay when such a company exists (host-stable verdict,
    // so it is cacheable); a foreign brand host still redirects, since
    // nothing of the user's is homed there. Cost: one extra query, only for
    // byrå members on the canonical host without a fresh home-ok cookie.
    const canonicalHost = normalizeHost(
      new URL(process.env.NEXT_PUBLIC_APP_URL || 'https://app.gnubok.se').hostname,
    )
    if (host === canonicalHost) {
      const { data: companyRows, error: companyError } = await supabase
        .from('company_members')
        .select('companies!inner(team_id, teams(brands(id)))')
        .eq('user_id', userId)
      if (companyError) {
        console.error(
          '[middleware] home-domain canonical-company lookup failed',
          companyError,
        )
        return stay
      }
      if ((companyRows ?? []).some(rowHasCanonicalHomedCompany)) {
        return { redirectTo: null, cacheOk: true }
      }
    }
    // Carry the original path and query across the hop so deep links (invite
    // accepts, direct object URLs) survive the domain correction.
    return {
      redirectTo: new URL(
        `${request.nextUrl.pathname}${request.nextUrl.search}`,
        `https://${byraDomains[0]}`,
      ),
      cacheOk: false,
    }
  }

  // Rule 2: not a byrå member, so only a brand host can be foreign.
  const hostBrand = await resolveBrandByHost(host)
  if (!hostBrand) return { redirectTo: null, cacheOk: true }

  const { data: clientRows, error: clientError } = await supabase
    .from('company_members')
    .select('company_id, companies!inner(team_id)')
    .eq('user_id', userId)
    .eq('companies.team_id', hostBrand.teamId)
    .limit(1)
  if (clientError) {
    console.error('[middleware] home-domain client lookup failed', clientError)
    return stay
  }
  if ((clientRows ?? []).length > 0) return { redirectTo: null, cacheOk: true }

  // A signup-allowlisted email stays on the brand host even before any
  // membership exists: the partner owner between allowlisted signup and team
  // provisioning. Without this the layout-level exemption in
  // resolveBrandDomainBounce (lib/auth/brand-signup-gate.ts) is unreachable,
  // because this redirect runs first. A list that could not be read sends
  // nobody away, like the failed reads above.
  if (userEmail) {
    try {
      if (await isEmailOnBrandAllowlist(hostBrand.id, userEmail)) return { redirectTo: null, cacheOk: true }
    } catch (error) {
      console.error('[middleware] home-domain allowlist lookup failed', error)
      return stay
    }
  }

  const platformUrl = new URL(process.env.NEXT_PUBLIC_APP_URL || 'https://app.gnubok.se')
  if (normalizeHost(platformUrl.hostname) === host) return { redirectTo: null, cacheOk: true }
  // Preserve path + query for the same deep-link reason as the byrå hop.
  return {
    redirectTo: new URL(
      `${request.nextUrl.pathname}${request.nextUrl.search}`,
      platformUrl.origin,
    ),
    cacheOk: false,
  }
}

/**
 * Whether a company_members row (carrying the companies → teams → brands
 * embed) points at a company homed on the canonical domain: no team at all,
 * or a team without a brands row. The brand null-check happens HERE in JS on
 * purpose: a PostgREST `.is()` filter on an embedded resource does not
 * filter the parent rows, so filtering server-side would silently match
 * every membership. Embeds arrive as object or array depending on the
 * relationship shape, so both are tolerated (same as the byraRows parsing).
 */
function rowHasCanonicalHomedCompany(row: unknown): boolean {
  const companies = (row as { companies?: unknown }).companies
  const companyList = Array.isArray(companies) ? companies : companies ? [companies] : []
  for (const company of companyList) {
    const teams = (company as { teams?: unknown }).teams
    if (!teams) return true
    const teamList = Array.isArray(teams) ? teams : [teams]
    for (const team of teamList) {
      const brands = (team as { brands?: unknown }).brands
      const brandList = Array.isArray(brands) ? brands : brands ? [brands] : []
      if (brandList.length === 0) return true
    }
  }
  return false
}

/**
 * Resolve the active company for the authenticated user.
 *
 * Resolution: user_preferences → first non-archived membership.
 *
 * `user_preferences.active_company_id` is the authoritative source for
 * the active company on both the Next.js and Postgres RLS side. The
 * `gnubok-company-id` cookie is still refreshed for legacy read paths
 * but it is no longer READ here, because RLS (via
 * `current_active_company_id()`) cannot see cookies: so letting the
 * cookie override the database would re-introduce the divergence this
 * entire migration exists to fix.
 *
 * When we fall back to "first membership" (no user_preferences row yet),
 * we also upsert user_preferences so subsequent RLS lookups agree with
 * us without needing the fallback scan.
 *
 * RPC-first: `resolve_active_company()` collapses the whole resolution into
 * one round trip and is semantically identical to both the query path below
 * and `current_active_company_id()` (what RLS reads). `used_fallback` is
 * true exactly when the preference was missing, null, or stale, which is
 * exactly the condition under which the query path writes the resolved
 * company back to user_preferences: the write-back behavior is preserved.
 * Falls back to the query path on PGRST202 (self-hosted instance not
 * migrated yet, or a deploy racing the branch merge).
 *
 * Cannot use lib/company/context.ts because middleware runs on Edge.
 */
async function resolveCompanyForMiddleware(
  supabase: ReturnType<typeof createServerClient>,
  userId: string,
  _request: NextRequest
): Promise<{ companyId: string | null; locale: string | null; degraded: boolean }> {
  // Multi-user seat gate (off by default, see isMultiUserEnforced): when
  // armed, the gated RPC skips memberships frozen for this user (non-owner,
  // multi_user lapsed past its 20-day grace). A user whose every membership
  // is frozen then resolves to no company and lands in onboarding like any
  // other company-less user. Otherwise the ungated function runs.
  const enforced = isMultiUserEnforced()
  const { data, error } = enforced
    ? await supabase.rpc('resolve_active_company_gated', {
        p_grace_days: MULTI_USER_GRACE_DAYS,
      })
    : await supabase.rpc('resolve_active_company')

  if (error) {
    if (error.code === 'PGRST202') {
      // Function not deployed here (self-host not migrated yet, or a deploy
      // racing the branch merge): use the ungated query path. The race
      // window fails OPEN for the seat gate on purpose: never lock people
      // out because a deploy is mid-flight.
      return resolveCompanyForMiddlewareViaQueries(supabase, userId, _request)
    }
    // Issue #1053: a FAILED call degrades (fail open), never reads as "no
    // companies". locale null is fine because the degraded flag already
    // suppresses the locale-cookie sync at the call site.
    console.error('[middleware] resolve_active_company rpc failed', error)
    return { companyId: null, locale: null, degraded: true }
  }

  const row = Array.isArray(data) ? data[0] : data
  if (!row) {
    // Zero rows = NULL auth.uid(); impossible for the cookie-auth middleware
    // client, so treat as degraded rather than redirecting to onboarding.
    console.error('[middleware] resolve_active_company returned no row for authenticated user')
    return { companyId: null, locale: null, degraded: true }
  }

  if (row.company_id && row.used_fallback) {
    // Write the fallback back to user_preferences so future RLS lookups see
    // the same active company without needing the fallback scan. Non-fatal
    // on failure: resolution already succeeded, but log it so silent
    // persistence failures (#701) are observable.
    const { error: writeBackError } = await supabase
      .from('user_preferences')
      .upsert(
        { user_id: userId, active_company_id: row.company_id },
        { onConflict: 'user_id' }
      )
    if (writeBackError) {
      console.error('[middleware] active company write-back failed', writeBackError)
    }
  }

  return {
    companyId: row.company_id ?? null,
    locale: row.locale ?? null,
    degraded: false,
  }
}

/**
 * Query-path resolution: the pre-RPC implementation, kept verbatim as the
 * fallback for resolveCompanyForMiddleware (see the fallback conditions
 * there).
 */
async function resolveCompanyForMiddlewareViaQueries(
  supabase: ReturnType<typeof createServerClient>,
  userId: string,
  _request: NextRequest
): Promise<{ companyId: string | null; locale: string | null; degraded: boolean }> {
  // 1. user_preferences (authoritative) + first membership, fetched in
  // parallel: the fallback query result doubles as validation when the
  // preferred company happens to be the first membership, which is the
  // common single-company case, so most requests pay one round trip
  // instead of two sequential ones.
  const [prefsRes, firstRes] = await Promise.all([
    supabase
      .from('user_preferences')
      .select('active_company_id, locale')
      .eq('user_id', userId)
      .maybeSingle(),
    supabase
      .from('company_members')
      .select('company_id, companies!inner(archived_at)')
      .eq('user_id', userId)
      .is('companies.archived_at', null)
      .order('created_at', { ascending: true })
      .limit(1)
      .maybeSingle(),
  ])

  const prefs = prefsRes.data
  const firstCompany = firstRes.data
  const locale = (prefs?.locale as string | undefined) ?? null

  // A FAILED query (as opposed to one returning no rows) means the user's
  // companies are unknown right now, not absent: flag it so the caller
  // fails open instead of redirecting to onboarding or clearing cookies
  // (issue #1053). Middleware cannot throw usefully, hence a flag.
  if (prefsRes.error || firstRes.error) {
    console.error(
      '[middleware] company resolution query failed',
      prefsRes.error ?? firstRes.error
    )
    return { companyId: null, locale, degraded: true }
  }

  if (prefs?.active_company_id) {
    if (prefs.active_company_id === firstCompany?.company_id) {
      return { companyId: firstCompany.company_id, locale, degraded: false }
    }

    const { data: membership, error: membershipError } = await supabase
      .from('company_members')
      .select('company_id, companies!inner(archived_at)')
      .eq('company_id', prefs.active_company_id)
      .eq('user_id', userId)
      .is('companies.archived_at', null)
      .maybeSingle()

    // A failed validation must not silently switch the user onto their
    // first membership (wrong company for consultants): degrade instead.
    if (membershipError) {
      console.error('[middleware] company preference validation failed', membershipError)
      return { companyId: null, locale, degraded: true }
    }

    if (membership) return { companyId: membership.company_id, locale, degraded: false }
  }

  // 2. Fallback: first non-archived membership (already fetched above)
  if (!firstCompany) return { companyId: null, locale, degraded: false }

  // Write the fallback back to user_preferences so future RLS lookups
  // see the same active company without needing this fallback scan.
  // Non-fatal on failure: resolution for this request already succeeded,
  // the write-back is an optimization, but log it so silent persistence
  // failures (#701) are observable.
  const { error: writeBackError } = await supabase
    .from('user_preferences')
    .upsert(
      { user_id: userId, active_company_id: firstCompany.company_id },
      { onConflict: 'user_id' }
    )

  if (writeBackError) {
    console.error('[middleware] active company write-back failed', writeBackError)
  }

  return { companyId: firstCompany.company_id, locale, degraded: false }
}
