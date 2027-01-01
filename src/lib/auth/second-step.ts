/**
 * "Confirm your second step first": one definition, read by the routes and by
 * the pages.
 *
 * The auth server refuses to change the sign-in e-mail, the password or a
 * second factor when the user has a verified second factor and this session
 * has not passed it. A BankID sign-in is such a session: BankID is exempt
 * from the app's own step-up (lib/auth/mfa.ts), so the person is asked for
 * the code first when they change one of those. The way on is always the
 * same: /mfa/verify, back to the page they came from, and the change again.
 *
 * The database asks the same of a change to an API key (the policies named
 * *_requires_mfa, migration 20261102200822).
 *
 * Nothing here decides anything. The auth server or the database makes the
 * check, on the user's own session, on every attempt; this module only reads
 * the refusal.
 *
 * No imports: the browser pages read this too.
 */

/**
 * What our own routes answer (POST /api/account/email and
 * /api/account/password, PATCH /api/settings/api-keys/:id). Registered in
 * lib/errors/structured-errors.ts, which holds its sentences.
 */
export const SECOND_STEP_REQUIRED = 'AUTH_SECOND_STEP_REQUIRED'

/** The auth server's own code. The /api/auth/* routes pass it on as it is. */
const AUTH_SERVER_CODE = 'insufficient_aal'

/** A row policy refused the write: Postgres names the policy in its sentence. */
const POLICY_REFUSAL_CODE = '42501'
const SECOND_STEP_POLICY = /"\w+_requires_mfa"/

/**
 * Whether a refusal says that the second step is owed. Takes what the caller
 * holds: the auth server's error, the database's, a route's answer
 * ({ error: { code } }), or the error the session client made of one.
 */
export function needsSecondStep(refusal: unknown): boolean {
  if (!refusal || typeof refusal !== 'object') return false
  const inner = (refusal as { error?: unknown }).error
  const { code, message, message_en } = (inner && typeof inner === 'object' ? inner : refusal) as {
    code?: unknown
    message?: unknown
    message_en?: unknown
  }
  if (code === SECOND_STEP_REQUIRED || code === AUTH_SERVER_CODE) return true
  if (code === POLICY_REFUSAL_CODE) return typeof message === 'string' && SECOND_STEP_POLICY.test(message)
  // An auth server too old to send a code (a self-hosted one) says it only
  // in words: "AAL2 session is required to update email or password ...".
  return [message, message_en].some((text) => typeof text === 'string' && /\baal2\b/i.test(text))
}

/**
 * Where the person takes the second step. They come back to the page they are
 * on, whatever page the form lives on today, unless the caller names another.
 */
export function secondStepUrl(returnTo: string = window.location.pathname + window.location.search): string {
  return `/mfa/verify?returnTo=${encodeURIComponent(returnTo)}`
}
