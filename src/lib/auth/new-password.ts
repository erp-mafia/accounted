/**
 * What a password a person chooses has to hold, and what counts as a special
 * character. Every form that takes a new password and both routes that save
 * one ask here, so none of them accepts what the auth server's character
 * policy then refuses. Signing in never asks: an older password that holds
 * less keeps working. What only the auth server can say of a new password
 * (it is on a list of leaked ones, say) is password-refusal.ts.
 *
 * No imports: the browser pages read this too.
 */

/**
 * The special characters, which are GoTrue's symbol class verbatim (the
 * `lower_upper_letters_digits_symbols` preset). A closed list, not "anything
 * but A-Z and 0-9": the auth server looks for one of exactly these, so å, ä,
 * ö, a space, € and § are refused as `weak_password` when nothing else in the
 * password is on the list.
 */
export const PASSWORD_SYMBOLS = '!@#$%^&*()_+-=[]{};\'\\:"|<>?,./`~'

/** The least number of characters, for the check below and the fields' own minLength. */
export const PASSWORD_MIN_LENGTH = 8

/**
 * Which of the requirements a password meets, for the list under a field.
 * The length is counted in characters, as the auth server counts it, not in
 * the UTF-16 units of `.length`, where one emoji is two.
 */
export function passwordRequirements(password: string) {
  return {
    length: [...password].length >= PASSWORD_MIN_LENGTH,
    letterCase: /[a-z]/.test(password) && /[A-Z]/.test(password),
    number: /[0-9]/.test(password),
    special: [...password].some((character) => PASSWORD_SYMBOLS.includes(character)),
  }
}

export function isStrongPassword(password: string): boolean {
  return Object.values(passwordRequirements(password)).every(Boolean)
}

/**
 * What is wrong with a new password and its confirmation, or null when both
 * are fine: every requirement met, typed the same twice. The forms that set a
 * password (/reset-password, /account/set-password and Säkerhet) check this
 * before they send it; each says it in its own words.
 */
export type NewPasswordProblem = 'weak' | 'mismatch'

export function newPasswordProblem(password: string, confirmPassword: string): NewPasswordProblem | null {
  if (!isStrongPassword(password)) return 'weak'
  if (password !== confirmPassword) return 'mismatch'
  return null
}
