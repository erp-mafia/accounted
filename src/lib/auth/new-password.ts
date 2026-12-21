/**
 * What is wrong with a new password and its confirmation, or null when both
 * are fine: at least 8 characters with a lower-case letter, an upper-case
 * letter, a digit and a special character, typed the same twice. The pages
 * that set a password (/reset-password and /account/set-password) check this
 * before they send it; each says it in its own words (reset_password).
 */
export type NewPasswordProblem = 'weak' | 'mismatch'

export function newPasswordProblem(password: string, confirmPassword: string): NewPasswordProblem | null {
  const strong =
    password.length >= 8 &&
    /[a-z]/.test(password) &&
    /[A-Z]/.test(password) &&
    /[0-9]/.test(password) &&
    /[^a-zA-Z0-9]/.test(password)
  if (!strong) return 'weak'
  if (password !== confirmPassword) return 'mismatch'
  return null
}
