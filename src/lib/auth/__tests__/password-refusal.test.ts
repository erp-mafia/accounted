import { describe, expect, it } from 'vitest'
import { passwordRefusalCode } from '../password-refusal'

describe('passwordRefusalCode', () => {
  it.each([
    ['characters', { code: 'weak_password', reasons: ['characters'] }, 'AUTH_PASSWORD_WEAK'],
    ['no reason (an older auth server)', { code: 'weak_password' }, 'AUTH_PASSWORD_WEAK'],
    ['pwned', { code: 'weak_password', reasons: ['pwned'] }, 'AUTH_PASSWORD_LEAKED'],
    ['characters and pwned', { code: 'weak_password', reasons: ['characters', 'pwned'] }, 'AUTH_PASSWORD_LEAKED'],
    ['the password already in use', { code: 'same_password' }, 'AUTH_PASSWORD_UNCHANGED'],
  ])('names what is wrong with the password: %s', (_why, error, code) => {
    expect(passwordRefusalCode(error, 'Sommar2026!')).toBe(code)
  })

  it('names a password over 72 bytes, å counted as two', () => {
    const error = { code: 'validation_failed' }
    expect(passwordRefusalCode(error, `Aa1!${'x'.repeat(69)}`)).toBe('AUTH_PASSWORD_TOO_LONG')
    expect(passwordRefusalCode(error, `Aa1!${'å'.repeat(35)}`)).toBe('AUTH_PASSWORD_TOO_LONG')
    // At 72 bytes the length is not what the auth server minded.
    expect(passwordRefusalCode(error, `Aa1!${'x'.repeat(68)}`)).toBeNull()
    expect(passwordRefusalCode(error, `Aa1!${'å'.repeat(34)}`)).toBeNull()
  })

  it.each([
    [{ code: 'over_request_rate_limit' }],
    [{ code: 'insufficient_aal' }],
    [{ code: 'unexpected_failure' }],
    [{}],
  ])('leaves an error that is not about the password: %o', (error) => {
    expect(passwordRefusalCode(error, 'Sommar2026!')).toBeNull()
  })
})
