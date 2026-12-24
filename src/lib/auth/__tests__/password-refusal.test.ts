import { describe, expect, it } from 'vitest'
import { passwordRefusalCode, unfitPasswordCode } from '../password-refusal'

describe('unfitPasswordCode', () => {
  it('takes a password that meets every requirement', () => {
    expect(unfitPasswordCode('Sommar2026!')).toBeNull()
  })

  it('names one that falls short of them', () => {
    expect(unfitPasswordCode('Sommaräng1')).toBe('AUTH_PASSWORD_WEAK')
    expect(unfitPasswordCode('')).toBe('AUTH_PASSWORD_WEAK')
  })

  it('names one over 72 bytes, å counted as two', () => {
    expect(unfitPasswordCode(`Aa1!${'x'.repeat(68)}`)).toBeNull()
    expect(unfitPasswordCode(`Aa1!${'x'.repeat(69)}`)).toBe('AUTH_PASSWORD_TOO_LONG')
    expect(unfitPasswordCode(`Aa1!${'å'.repeat(34)}`)).toBeNull()
    expect(unfitPasswordCode(`Aa1!${'å'.repeat(35)}`)).toBe('AUTH_PASSWORD_TOO_LONG')
  })

  it('calls a long password too long, whatever else it lacks', () => {
    expect(unfitPasswordCode('x'.repeat(300))).toBe('AUTH_PASSWORD_TOO_LONG')
  })
})

describe('passwordRefusalCode', () => {
  it.each([
    ['characters', { code: 'weak_password', reasons: ['characters'] }, 'AUTH_PASSWORD_WEAK'],
    ['no reason (an older auth server)', { code: 'weak_password' }, 'AUTH_PASSWORD_WEAK'],
    ['pwned', { code: 'weak_password', reasons: ['pwned'] }, 'AUTH_PASSWORD_LEAKED'],
    ['characters and pwned', { code: 'weak_password', reasons: ['characters', 'pwned'] }, 'AUTH_PASSWORD_LEAKED'],
    ['the password already in use', { code: 'same_password' }, 'AUTH_PASSWORD_UNCHANGED'],
  ])('names what is wrong with the password: %s', (_why, error, code) => {
    expect(passwordRefusalCode(error)).toBe(code)
  })

  it.each([
    [{ code: 'over_request_rate_limit' }],
    [{ code: 'insufficient_aal' }],
    [{ code: 'validation_failed' }],
    [{ code: 'unexpected_failure' }],
    [{}],
  ])('leaves an error that is not about the password: %o', (error) => {
    expect(passwordRefusalCode(error)).toBeNull()
  })
})
