import { createServerClient } from '@supabase/ssr'
import { type NextRequest, NextResponse } from 'next/server'
import { DEFAULT_LOCALE, LOCALE_COOKIE, isLocale } from '@/i18n/config'
import { authGaveNoAnswer, authUnavailablePageResponse } from '@/lib/auth/auth-unavailable'
import {
  CONFIRM_LINK_COOKIE,
  CONFIRM_LINK_COOKIE_PATH,
  CONFIRM_LINK_MAX_AGE_SECONDS,
  confirmPagePath,
} from '@/lib/auth/confirm-link'
import { hashInviteToken } from '@/lib/auth/invite-tokens'
import { BANKID_SIGNUP_PROOF_PARAM, settlePendingBankIdLink } from '@/lib/auth/pending-bankid'
import { INVITE_COOKIE_NAME, invitePagePath } from '@/lib/auth/consume-invite-cookie'
import { INVITE_TTL_SECONDS } from '@/lib/auth/invite-ttl'
import { safeReturnTo } from '@/lib/auth/safe-return-to'
import { resolveRequestAppOrigin } from '@/lib/domains/trusted-app-origin'
import { resolveLandingDestination } from '@/lib/company/landing-server'
import {
  acceptPendingTeamInviteByToken,
  redeemCompanyInvitation,
} from '@/lib/company/pending-invites'
import {
  expiredCookieOptions,
  httpOnlyCookieOptions,
  requestProtocolFromHeaders,
  shouldUseSecureCookies,
  supabaseAuthCookieOptions,
} from '@/lib/supabase/cookie-options'
import { clientIpFromHeaders } from '@/lib/supabase/auth-forwarding'
import { userSessionFetch } from '@/lib/supabase/auth-call-budget'

/**
 * The one `next` destination this callback honours for a fresh session: the
 * MCP OAuth consent page. A signup that started from an MCP client's Connect
 * popup (issue #1814) confirms its e-mail or completes Google OAuth here, and
 * has to land back on consent instead of the dashboard. Consent handles the
 * zero-company state itself, which is why this is safe where an arbitrary
 * deep link would not be (a brand-new account has no membership to spend a
 * deep link on). Same-origin only, via safeReturnTo.
 */
function oauthResumePath(next: string): string | null {
  const safe = safeReturnTo(next, '/')
  return safe.startsWith('/api/mcp-oauth/authorize?') ? safe : null
}

/** Service-role client for the pending BankID link (lib/auth/pending-bankid.ts). */
function serviceRoleClient() {
  return createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
    { cookies: { getAll: () => [], setAll: () => {} } }
  )
}

type EmailChangeStatus = 'partial' | 'done' | 'failed'

/**
 * Status of a stock (GoTrue-hosted) email-change link that came back through
 * redirect_to. GoTrue puts the outcome in the query for PKCE links: a
 * half-completed secure change carries ?message=, a dead link ?error= /
 * ?error_code=, and the completing click ?code=. Implicit-flow links put the
 * same outcome in the URL fragment, which never reaches the server; the
 * fallback reads the user's pending state instead of guessing. Null when
 * Supabase Auth gave no answer to that.
 */
async function resolveStockEmailChangeStatus(
  supabase: ReturnType<typeof createServerClient>,
  searchParams: URLSearchParams,
  code: string | null,
): Promise<EmailChangeStatus | null> {
  if (searchParams.get('error') || searchParams.get('error_code')) return 'failed'
  if (searchParams.get('message')) return 'partial'
  if (code) {
    // GoTrue mints the code only after the completing verify has flipped the
    // address, so the change is done whatever happens to the exchange. It
    // fails when the link is opened in a browser without the PKCE verifier
    // cookie (a phone mail app); the status page then just has no session
    // to land, which must not be reported as a failed change.
    await supabase.auth.exchangeCodeForSession(code)
    return 'done'
  }
  const {
    data: { user },
    error,
  } = await supabase.auth.getUser()
  if (authGaveNoAnswer(error)) return null
  if (!user) return 'failed'
  return user.new_email ? 'partial' : 'done'
}

/** verifyOtp's answer for a confirm click whose held token is gone. */
const NO_HELD_TOKEN = {
  data: { user: null, session: null },
  error: { message: 'No held token for this link' },
} as const

/**
 * Emailed links, OAuth providers and GoTrue's own redirects land here. An
 * emailed link carrying a one-time token is only held and handed to
 * /auth/confirm (lib/auth/confirm-link.ts): nothing on GET spends it, so a
 * mail scanner's fetch, or a link checker's HEAD (Next.js serves HEAD with
 * this handler), leaves the link working for the user. Verifying here let
 * the first automated fetch burn the link before the user's own click.
 */
export async function GET(request: NextRequest) {
  const { searchParams } = new URL(request.url)
  const tokenHash = searchParams.get('token_hash')
  if (tokenHash) {
    // Same origin rule as completeCallback: never request.url, which behind a
    // reverse proxy is the bind address. The held token stays in a cookie on
    // the host the browser addressed and is never put in this URL, so the
    // canonical fallback cannot carry it anywhere.
    const origin = await resolveRequestAppOrigin(request, { onLookupFailure: 'canonical' })
    const response = NextResponse.redirect(new URL(confirmPagePath(searchParams), origin))
    response.cookies.set(CONFIRM_LINK_COOKIE, tokenHash, {
      path: CONFIRM_LINK_COOKIE_PATH,
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'lax',
      maxAge: CONFIRM_LINK_MAX_AGE_SECONDS,
    })
    return response
  }
  const landed = await completeCallback(request, null)
  if (landed) return landed
  // A code that was not checked can be exchanged a moment later, on the same
  // address: the page reloads itself.
  const locale = request.cookies.get(LOCALE_COOKIE)?.value
  return authUnavailablePageResponse(null, isLocale(locale) ? locale : DEFAULT_LOCALE, 'sign-in')
}

/**
 * The confirm click from /auth/confirm: verifies the token GET held. Answered
 * with 303 so the browser follows with a GET; completeCallback's redirects
 * are 307 (NextResponse.redirect's default), which would replay this POST
 * against the destination page. The held token is cleared on every answer, so
 * a second click never retries a spent one. Without an answer it stays held,
 * and the browser goes back to the same button.
 */
export async function POST(request: NextRequest) {
  const tokenHash = request.cookies.get(CONFIRM_LINK_COOKIE)?.value || null
  const landed = await completeCallback(request, { tokenHash })
  if (!landed) {
    // Relative: the token is held on the host the browser is on. A brand that
    // could not be looked up in the same outage would send it to another one.
    const confirmPage = confirmPagePath(new URL(request.url).searchParams, true)
    return new NextResponse(null, { status: 303, headers: { Location: confirmPage } })
  }
  const response = new NextResponse(null, { status: 303, headers: landed.headers })
  response.cookies.delete({ name: CONFIRM_LINK_COOKIE, path: CONFIRM_LINK_COOKIE_PATH })
  return response
}

/**
 * `click` is set only for the confirm POST and carries the held token: null
 * when the cookie is gone (another browser, more than an hour later, or the
 * back button after the token was spent), which is a dead link.
 *
 * Answers null when Supabase Auth gave no answer (authGaveNoAnswer). The token
 * or the code was not checked then, which is not that it no longer works, and
 * no session was made.
 */
async function completeCallback(
  request: NextRequest,
  click: { tokenHash: string | null } | null,
): Promise<NextResponse | null> {
  const { searchParams } = new URL(request.url)
  // Redirect targets come from the host the browser addressed (forwarded
  // host, checked against the canonical app URL and registered brand
  // domains), never from request.url: in a standalone Next.js server behind
  // a reverse proxy, request.url carries the bind address (for example
  // http://0.0.0.0:3000), so every post-login redirect left the site.
  // 'canonical' because this hop only picks a browser destination; a 500
  // here would strand the user mid-login.
  const origin = await resolveRequestAppOrigin(request, { onLookupFailure: 'canonical' })
  const code = searchParams.get('code')
  const type = searchParams.get('type')
  const next = searchParams.get('next') ?? '/'
  const resumeOAuth = oauthResumePath(next)

  // Collect cookies that Supabase sets during auth so we can
  // explicitly forward them on the redirect response.
  const pendingCookies: { name: string; value: string; options: Record<string, unknown> }[] = []
  const requestProtocol =
    requestProtocolFromHeaders(request.headers) ?? new URL(request.url).protocol
  // The code exchange and OTP verify carry the end user's IP when IP address
  // forwarding is configured (lib/supabase/auth-forwarding.ts).
  const sessionFetch = userSessionFetch(clientIpFromHeaders(request.headers))

  const supabase = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      global: { fetch: sessionFetch },
      // HttpOnly, Secure over TLS: lib/supabase/cookie-options.ts.
      cookieOptions: supabaseAuthCookieOptions(requestProtocol),
      cookies: {
        getAll() {
          return request.cookies.getAll()
        },
        setAll(cookiesToSet) {
          pendingCookies.length = 0
          cookiesToSet.forEach((cookie) => {
            // Mirror the cookie into request.cookies so subsequent getAll()
            // calls within this request lifecycle return the updated values
            // (matches the pattern used in proxy.ts).
            request.cookies.set(cookie.name, cookie.value)
            pendingCookies.push(cookie)
          })
        },
      },
    }
  )

  // Stock GoTrue email-change links (no Send Email hook) verify on the GoTrue
  // host and come back here through redirect_to instead of carrying a
  // token_hash: with secure email change the first of the two confirmations
  // arrives as ?message=..., a dead link as ?error=..., and the completing
  // click as ?code= (PKCE). /api/account/email stamps flow=email_change on
  // emailRedirectTo so all three land on the status page like the token_hash
  // branch below. Before this they fell through to the login bounce with no
  // message, which reads as "det funkar inte" and invites a retry that voids
  // the mails just sent.
  if (!click && searchParams.get('flow') === 'email_change') {
    const status = await resolveStockEmailChangeStatus(supabase, searchParams, code)
    if (!status) return null
    const response = NextResponse.redirect(
      new URL(`/auth/email-change?status=${status}`, origin),
    )
    for (const { name, value, options } of pendingCookies) {
      response.cookies.set({ name, value, ...options })
    }
    return response
  }

  let authenticated = false

  // Handle PKCE flow (code exchange)
  if (code) {
    const { data, error } = await supabase.auth.exchangeCodeForSession(code)
    if (authGaveNoAnswer(error)) return null
    if (!error && data?.user) {
      await settlePendingBankIdLink(serviceRoleClient, data.user, null)
    }
    authenticated = !error
  }
  // Handle token hash flow (email verification / magic link): the confirm
  // click, with the token GET held for it. A click whose token is gone is
  // answered as a rejected token, without asking GoTrue.
  else if (click && type) {
    const { data, error } = click.tokenHash
      ? await supabase.auth.verifyOtp({
          token_hash: click.tokenHash,
          type: type as 'signup' | 'invite' | 'magiclink' | 'recovery' | 'email_change' | 'email',
        })
      : NO_HELD_TOKEN
    if (authGaveNoAnswer(error)) return null

    // Email change never lands silently: with secure email change enabled the
    // user must confirm from BOTH addresses, and dropping them on the
    // dashboard (or login) with no message is exactly how a half-completed
    // change reads as "det funkar inte". The status page tells them whether
    // one click remains, the change is complete, or the link was dead.
    // Completing the second confirmation returns a session; the first (or a
    // click from a logged-out mailbox) does not, which is what separates
    // 'done' from 'partial'. Cookies are forwarded so a minted session
    // survives the redirect.
    if (type === 'email_change') {
      const status = error ? 'failed' : data?.session ? 'done' : 'partial'
      const response = NextResponse.redirect(
        new URL(`/auth/email-change?status=${status}`, origin),
      )
      for (const { name, value, options } of pendingCookies) {
        response.cookies.set({ name, value, ...options })
      }
      return response
    }

    // A BankID signup proves its address through the link in its own mail;
    // any other link drops the pending BankID link. Runs before the recovery
    // early-return below so every type is handled here.
    if (!error && data?.user && click.tokenHash) {
      await settlePendingBankIdLink(serviceRoleClient, data.user, {
        tokenHash: click.tokenHash,
        type,
        proof: searchParams.get(BANKID_SIGNUP_PROOF_PARAM),
      })
    }

    authenticated = !error
  }

  if (authenticated) {
    // Same-origin from the start: every branch below may leave redirectPath
    // untouched (getUser() can come back empty right after an exchange), and
    // the raw `next` then reaches NextResponse.redirect, where `//evil.com`
    // resolves off-origin.
    let redirectPath = safeReturnTo(next, '/')
    // Set once a byrå-team invite is accepted below, so the final response
    // clears the invite cookie instead of leaving it for a redundant retry.
    let inviteConsumed = false

    // Password recovery flow: the user just exchanged a recovery token, so they
    // have a fresh session whose only purpose is to call updateUser({ password })
    // on /reset-password. Skip onboarding / team setup / dashboard redirect.
    // The token-hash flow signals this via type=recovery; PKCE has no type, so
    // also gate on next === '/reset-password' (only the reset request sets it).
    if (type === 'recovery' || next === '/reset-password') {
      const response = NextResponse.redirect(new URL('/reset-password', origin))
      for (const { name, value, options } of pendingCookies) {
        response.cookies.set({ name, value, ...options })
      }
      return response
    }

    // Admin-provisioned invite (auth.admin.inviteUserByEmail, used when the
    // installation runs with signups disabled): the invited user now has a
    // verified session but no password. Reuse the recovery surface so they
    // set one before anything else. The company invite token travels in
    // `next` (/invite/<token>); persist it as the pre-auth invite cookie so
    // the reset-password invite handoff accepts the membership right after
    // the password is saved.
    if (type === 'invite') {
      const response = NextResponse.redirect(new URL('/reset-password', origin))
      for (const { name, value, options } of pendingCookies) {
        response.cookies.set({ name, value, ...options })
      }
      const inviteTokenMatch = next.match(/^\/invite\/([A-Za-z0-9_-]+)$/)
      if (inviteTokenMatch) {
        // Mirrors buildInviteCookie in app/invite/[token]/page.tsx: readable
        // by the client auth surfaces (not httpOnly: consumeInviteCookie
        // reads it and posts it to /api/team/accept), lifetime matching the
        // invitation lifetime (INVITE_TTL_SECONDS) that the server re-checks
        // on every acceptance. An invitation token bound to the invitee's
        // address, not a session.
        response.cookies.set(INVITE_COOKIE_NAME, inviteTokenMatch[1], {
          path: '/',
          httpOnly: false,
          secure: shouldUseSecureCookies(requestProtocol),
          sameSite: 'lax',
          maxAge: INVITE_TTL_SECONDS,
        })
      }
      return response
    }

    const { data: { user } } = await supabase.auth.getUser()
    if (user) {
      // Check MFA status: redirect to verify if factor is enrolled but session is AAL1
      const { data: aal } = await supabase.auth.mfa.getAuthenticatorAssuranceLevel()
      if (aal?.nextLevel === 'aal2' && aal?.currentLevel === 'aal1') {
        const verifyUrl = new URL('/mfa/verify', origin)
        if (resumeOAuth) verifyUrl.searchParams.set('returnTo', resumeOAuth)
        const response = NextResponse.redirect(verifyUrl)
        for (const { name, value, options } of pendingCookies) {
          response.cookies.set({ name, value, ...options })
        }
        return response
      }

      // Check for pending invite token (set by invite page before redirecting to register)
      const inviteToken = request.cookies.get('gnubok-invite-token')?.value
      // The invitation could not be read, which is not that there is none.
      let inviteUnread = false
      if (inviteToken) {
        try {
          const tokenHash = hashInviteToken(inviteToken)

          // Use the service role client to bypass RLS for invite acceptance
          const serviceClient = createServerClient(
            process.env.NEXT_PUBLIC_SUPABASE_URL!,
            process.env.SUPABASE_SERVICE_ROLE_KEY!,
            { cookies: { getAll: () => [], setAll: () => {} } }
          )

          // Look up company invitation
          const { data: invite, error: inviteError } = await serviceClient
            .from('company_invitations')
            .select('id, company_id, email, role, status, expires_at, invited_by')
            .eq('token_hash', tokenHash)
            .single()
          // PGRST116: no such company invitation, so it may be a byrå-team one below.
          if (inviteError && inviteError.code !== 'PGRST116') {
            console.error('[auth/callback] company invitation not read:', inviteError.message)
            inviteUnread = true
          }

          // Claim the invitation and add the user to the company: the same
          // single-use claim as POST /api/team/accept. A membership that
          // already existed fulfils the invitation too. A lost claim or a
          // failed insert created nothing: the flow continues below, and the
          // cookie survives for the /onboarding retry when the invitation is
          // still pending.
          const redeemed =
            invite &&
            invite.status === 'pending' &&
            new Date(invite.expires_at) > new Date() &&
            user.email?.toLowerCase() === invite.email.toLowerCase()
              ? await redeemCompanyInvitation(serviceClient, user.id, invite)
              : null

          if (invite && (redeemed === 'accepted' || redeemed === 'already_member')) {
            // Set active company. Non-fatal on failure (middleware falls
            // back to the membership created above) but log so silent
            // persistence failures (#701) are observable.
            const { error: prefError } = await serviceClient.from('user_preferences').upsert({
              user_id: user.id,
              active_company_id: invite.company_id,
            }, { onConflict: 'user_id' })

            if (prefError) {
              console.error('[auth/callback] failed to set active company', prefError)
            }

            // Invited user goes straight to dashboard: no onboarding needed
            redirectPath = '/'

            // Clear invite cookie and set company cookie on response
            const response = NextResponse.redirect(new URL(redirectPath, origin))
            for (const { name, value, options } of pendingCookies) {
              response.cookies.set({ name, value, ...options })
            }
            response.cookies.set(
              'gnubok-company-id',
              invite.company_id,
              httpOnlyCookieOptions(60 * 60 * 24 * 365, requestProtocol),
            )
            response.cookies.set(INVITE_COOKIE_NAME, '', expiredCookieOptions(requestProtocol))
            return response
          }
        } catch (err) {
          console.error('[auth/callback] invite acceptance failed:', err)
          // Fall through to normal onboarding check
        }
      }

      // Byrå-TEAM invite: the company-invite block above only knows
      // company_invitations, so a byrå staffer's invite was accepted by no
      // server path before landing resolved, and they were funneled to
      // /onboarding as a first-timer. Accept it here, BEFORE the silent-team
      // check (so no stray "Personal" team is minted) and BEFORE landing
      // resolves, so resolveLandingDestination sees the byrå membership and
      // sends an owner/admin to /clients. Company-invite and non-invite flows
      // are untouched. On success the cookie is cleared on the final response;
      // otherwise it survives for the /onboarding + /select-company retry.
      if (inviteToken && !inviteConsumed && !inviteUnread) {
        try {
          const outcome = await acceptPendingTeamInviteByToken(
            { id: user.id, email: user.email },
            inviteToken,
          )
          if (outcome.status === 'accepted' || outcome.status === 'already_member') {
            inviteConsumed = true
          }
          inviteUnread = outcome.status === 'unread'
        } catch (err) {
          console.error('[auth/callback] team invite acceptance failed:', err)
        }
      }

      // To the invitation's own page, before a team of their own is made for
      // somebody who was invited to another. The cookie is kept.
      if (inviteToken && inviteUnread) {
        const response = NextResponse.redirect(new URL(invitePagePath(inviteToken), origin))
        for (const { name, value, options } of pendingCookies) {
          response.cookies.set({ name, value, ...options })
        }
        return response
      }

      // Ensure user has a silent team (for new signups and existing users without one)
      const { data: teamMembership } = await supabase
        .from('team_members')
        .select('team_id')
        .eq('user_id', user.id)
        .limit(1)
        .maybeSingle()

      if (!teamMembership) {
        // Create team via service client (RPC requires auth.uid() which isn't available here).
        // Non-fatal: a failure here must not turn a successfully confirmed session into a
        // 500 that reads as "signup verification failed". The dashboard / onboarding path
        // recreates the silent team when it is missing, so log and continue.
        try {
          const serviceClient = createServerClient(
            process.env.NEXT_PUBLIC_SUPABASE_URL!,
            process.env.SUPABASE_SERVICE_ROLE_KEY!,
            { cookies: { getAll: () => [], setAll: () => {} } }
          )

          const teamId = crypto.randomUUID()
          await serviceClient.from('teams').insert({
            id: teamId,
            name: 'Personal',
            created_by: user.id,
          })
          await serviceClient.from('team_members').insert({
            team_id: teamId,
            user_id: user.id,
            role: 'owner',
          })
        } catch (err) {
          console.error('[auth/callback] silent team creation failed:', err)
        }
      }

      // Redirect to the dashboard (it handles zero-company and incomplete
      // states), unless the session was created to resume an MCP OAuth
      // consent flow: that page handles the zero-company state too. With no
      // explicit destination, byrå staff on their byrå's home domain land in
      // the cockpit instead (WL-14): this callback is the OAuth/magic-link
      // twin of the login page's resolvePostLoginDestination call, covering
      // only AAL1 sessions (MFA-enrolled users exited to /mfa/verify above,
      // which applies the same rule). Any failure degrades to '/'.
      if (resumeOAuth) {
        redirectPath = resumeOAuth
      } else {
        try {
          const host =
            request.headers.get('x-forwarded-host') ?? request.headers.get('host') ?? ''
          redirectPath = await resolveLandingDestination(supabase, user.id, host)
        } catch (err) {
          console.error('[auth/callback] landing resolution failed:', err)
          redirectPath = '/'
        }
      }
    }

    // Create redirect and explicitly set auth cookies on the response
    const response = NextResponse.redirect(new URL(redirectPath, origin))
    for (const { name, value, options } of pendingCookies) {
      response.cookies.set({ name, value, ...options })
    }
    // Keep the invite cookie alive so the /onboarding and /select-company
    // pages can retry acceptance via acceptPendingInviteByToken, UNLESS a team
    // invite was just accepted above (then the membership exists and a retry
    // would only 409). The company-invite success path returns earlier and
    // clears the cookie itself.
    if (inviteConsumed) {
      response.cookies.set(INVITE_COOKIE_NAME, '', expiredCookieOptions(requestProtocol))
    }
    return response
  }

  // Authentication failed: redirect to login with error. Forward a coarse
  // flow hint so the login page can show the right copy: a failed signup
  // confirmation must not be framed as a failed password reset. On the PKCE
  // (?code=) path there is no `type`, so recovery is identified by the
  // next=/reset-password marker that resetPasswordForEmail sets, and OAuth
  // by the flow=oauth marker that OAuthButton puts in redirectTo 
  // (provider denials arrive here with ?error and no code); everything else 
  // defaults to the signup/confirmation framing.
  const failedFlow =
    searchParams.get('flow') === 'oauth'
      ? 'oauth'
      : type === 'recovery' || next === '/reset-password'
        ? 'recovery'
        : 'signup'
  const loginUrl = new URL('/login', origin)
  loginUrl.searchParams.set('error', 'auth_error')
  loginUrl.searchParams.set('flow', failedFlow)
  return NextResponse.redirect(loginUrl)
}
