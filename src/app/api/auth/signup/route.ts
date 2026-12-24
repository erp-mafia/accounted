import { NextResponse } from 'next/server'
import { z } from 'zod'
import { createClient, createServiceClient } from '@/lib/supabase/server'
import { validateBody } from '@/lib/api/validate'
import {
  evaluateBrandSignupGate,
  readInviteTokenFromCookieHeader,
} from '@/lib/auth/brand-signup-gate'
import { isStrongPassword } from '@/lib/auth/new-password'
import { passwordRefusalCode } from '@/lib/auth/password-refusal'
import { safeReturnTo } from '@/lib/auth/safe-return-to'
import { resolveTrustedAppOrigin } from '@/lib/domains/trusted-app-origin'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { createLogger } from '@/lib/logger'
import { recordSignupAcceptances } from '@/lib/legal/acceptance'

const log = createLogger('auth-signup')

/**
 * POST /api/auth/signup: email+password signup, moved server-side so the
 * invite-only brand-domain gate (lib/auth/brand-signup-gate.ts) cannot be
 * bypassed. The register page used to call supabase.auth.signUp straight
 * from the browser; that call never touched Next.js, so any host-based
 * gating there would have been cosmetic. This route is now the only
 * email-signup path on every host: on canonical and open-brand hosts the
 * behavior is byte-identical to the old direct call (same GoTrue request,
 * same captcha, same emailRedirectTo shape), on invite-only brand hosts it
 * refuses with signup_not_allowed unless the email is allowlisted or a
 * valid invite cookie rides along.
 *
 * Anonymous by design: there is no session to authenticate at signup time,
 * so no withRouteContext / requireAuth. Abuse is bounded the same way the
 * direct GoTrue call was: the forwarded Turnstile token (verified by
 * GoTrue) plus GoTrue's own signup rate limits.
 */

const SignupSchema = z.object({
  email: z.string().trim().toLowerCase().max(320).pipe(z.string().email()),
  // A cap on the request only. Which passwords are accepted is asked below,
  // so that a refusal names the password.
  password: z.string().max(256),
  captchaToken: z.string().max(4096).nullish(),
  /** Post-signup resume path (MCP OAuth consent); same-origin enforced. */
  next: z.string().max(2048).nullish(),
})

export async function POST(request: Request) {
  const validation = await validateBody(request, SignupSchema)
  if (!validation.success) return validation.response
  const { email, password, captchaToken } = validation.data
  if (!isStrongPassword(password)) return errorResponseFromCode('AUTH_PASSWORD_WEAK', log)

  const host =
    request.headers.get('x-forwarded-host') ?? request.headers.get('host') ?? ''

  // The invite cookie is set by /invite/[token] before it redirects to
  // /register, so an invitee's signup carries it automatically.
  const inviteToken = readInviteTokenFromCookieHeader(request.headers.get('cookie'))

  const gate = await evaluateBrandSignupGate({ host, email, inviteToken })
  if (!gate.allowed && 'lookupFailed' in gate) {
    // Transient brands-table error: fail safe, do not create the account.
    // 503 tells the client to retry rather than the misleading "not allowed".
    return NextResponse.json(
      {
        error: {
          code: 'brand_lookup_failed',
          message: 'Tillfälligt fel. Försök igen om en stund.',
          message_en: 'Temporary error. Please try again shortly.',
        },
      },
      { status: 503 },
    )
  }
  if (!gate.allowed) {
    return NextResponse.json(
      {
        error: {
          code: 'signup_not_allowed',
          // Brand-neutral copy: the interstitial on the register page owns
          // the user-facing story; this message is the API-level fallback.
          message: 'Registrering på den här domänen kräver inbjudan.',
          message_en: 'Signing up on this domain requires an invitation.',
        },
      },
      { status: 403 },
    )
  }

  // Confirmation links must land back on the ORIGINATING host (WL-05 brand
  // mail resolves its brand from this URL). The host is resolved through the
  // same registry as every other auth link (canonical, this deployment's
  // own Vercel hosts, or a registered brand domain); anything else falls
  // back to the canonical origin rather than following the raw header.
  const confirmationCallback = new URL(
    '/auth/callback',
    await resolveTrustedAppOrigin(host),
  )
  const nextPath = safeReturnTo(validation.data.next ?? null, '/')
  if (nextPath !== '/') confirmationCallback.searchParams.set('next', nextPath)

  const supabase = await createClient()
  const { data, error } = await supabase.auth.signUp({
    email,
    password,
    options: {
      emailRedirectTo: confirmationCallback.toString(),
      ...(captchaToken ? { captchaToken } : {}),
    },
  })

  if (error) {
    // The auth server refused the password itself: the page says why under
    // the field, where every requirement in its list may be met.
    const refusal = passwordRefusalCode(error, password)
    log.warn('signUp rejected', { status: error.status, code: error.code, ...(refusal ? { refusal } : {}) })
    if (refusal) return errorResponseFromCode(refusal, log)
    // The register page feeds this envelope to classifyAuthError, which
    // keys on the GoTrue code (and the HTTP status); the display message is
    // localized through getErrorMessage like every other auth surface.
    return NextResponse.json(
      {
        error: {
          code: error.code ?? 'auth_error',
          message: getErrorMessage(error, { context: 'auth', locale: 'sv' }),
          message_en: getErrorMessage(error, { context: 'auth', locale: 'en' }),
        },
      },
      { status: error.status && error.status >= 400 ? error.status : 400 },
    )
  }

  // Supabase obfuscates duplicate signups (anti-enumeration): a confirmed
  // existing email returns a user with identities: [] and sends no mail.
  // Surface that as a distinct status so the page can skip the misleading
  // "check your email" screen; the information is the same the browser call
  // exposed, so nothing new leaks.
  const status = data.session
    ? 'session'
    : data.user && (data.user.identities?.length ?? 0) === 0
      ? 'duplicate'
      : 'confirmation_sent'

  // The register page says creating an account accepts the terms and the
  // DPA: record it for a new account (a duplicate created nothing). Service
  // client, as there is no session before the mail is clicked. Never fails
  // the signup; a failed write is logged with the user id.
  if (status !== 'duplicate' && data.user?.id) {
    await recordSignupAcceptances(createServiceClient(), data.user.id)
  }

  return NextResponse.json({ data: { status } })
}
