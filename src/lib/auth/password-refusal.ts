import { GOTRUE_MAX_PASSWORD_BYTES } from './generated-password'
import { isStrongPassword } from './new-password'

/*
 * What a refused new password is answered with, at both routes that save a
 * password a person chose: /api/auth/signup and /api/account/password. The
 * general text sent the person back with the same password, and /register
 * pointed at a list of requirements that were all met.
 */

/**
 * What is wrong with a new password before the auth server is asked, or null:
 * longer than it takes, or short of our requirements. The length goes first,
 * so a password of any size is answered as too long. It is counted in bytes,
 * as the auth server counts it: å takes two.
 */
export function unfitPasswordCode(password: string): 'AUTH_PASSWORD_TOO_LONG' | 'AUTH_PASSWORD_WEAK' | null {
  if (Buffer.byteLength(password, 'utf8') > GOTRUE_MAX_PASSWORD_BYTES) return 'AUTH_PASSWORD_TOO_LONG'
  return isStrongPassword(password) ? null : 'AUTH_PASSWORD_WEAK'
}

/**
 * What the auth server found wrong with a password we took, or null when its
 * error is about something else. This is what only the server can say: the
 * password is on a list of leaked ones, it is the one already in use, or the
 * server's policy is stricter than ours.
 *
 * Read in GoTrue v2.198.0: internal/api/password.go and user.go.
 */
export function passwordRefusalCode(error: {
  code?: string
  reasons?: string[]
}): 'AUTH_PASSWORD_LEAKED' | 'AUTH_PASSWORD_WEAK' | 'AUTH_PASSWORD_UNCHANGED' | null {
  if (error.code === 'weak_password') {
    return error.reasons?.includes('pwned') ? 'AUTH_PASSWORD_LEAKED' : 'AUTH_PASSWORD_WEAK'
  }
  return error.code === 'same_password' ? 'AUTH_PASSWORD_UNCHANGED' : null
}
