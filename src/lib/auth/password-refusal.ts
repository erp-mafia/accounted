import { GOTRUE_MAX_PASSWORD_BYTES } from './generated-password'

/**
 * What a new password is answered with when the auth server refuses the
 * password itself, or null when its error is about something else.
 *
 * The forms check lib/auth/new-password.ts first. What is left is what only
 * the server knows (a list of leaked passwords, the password already in use),
 * a password longer than it takes, and a server with a stricter policy. Both
 * routes that save a password a person chose, /api/auth/signup and
 * /api/account/password, answer with this: the general text sent the person
 * back with the same password, and /register pointed at a list of
 * requirements that were all met.
 *
 * Read in GoTrue v2.198.0: internal/api/password.go and user.go.
 */
export function passwordRefusalCode(
  error: { code?: string; reasons?: string[] },
  password: string,
): 'AUTH_PASSWORD_LEAKED' | 'AUTH_PASSWORD_WEAK' | 'AUTH_PASSWORD_UNCHANGED' | 'AUTH_PASSWORD_TOO_LONG' | null {
  if (error.code === 'weak_password') {
    return error.reasons?.includes('pwned') ? 'AUTH_PASSWORD_LEAKED' : 'AUTH_PASSWORD_WEAK'
  }
  if (error.code === 'same_password') return 'AUTH_PASSWORD_UNCHANGED'
  // validation_failed is GoTrue's code for other faults too, so the length decides.
  if (error.code === 'validation_failed' && Buffer.byteLength(password, 'utf8') > GOTRUE_MAX_PASSWORD_BYTES) {
    return 'AUTH_PASSWORD_TOO_LONG'
  }
  return null
}
