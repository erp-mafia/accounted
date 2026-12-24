import { describe, expect, it } from 'vitest'
import { newPasswordProblem, passwordRequirements, PASSWORD_SYMBOLS } from '../new-password'

describe('newPasswordProblem', () => {
  it('accepts a strong password typed the same twice', () => {
    expect(newPasswordProblem('Abcdef1!', 'Abcdef1!')).toBeNull()
  })

  it.each([
    ['too short', 'Ab1!'],
    ['no upper-case letter', 'abcdef1!'],
    ['no lower-case letter', 'ABCDEF1!'],
    ['no digit', 'Abcdefg!'],
    ['no special character', 'Abcdefg1'],
    // What the auth server (GoTrue 2.198.0 with its symbols preset) refuses as
    // weak_password: none of these is one of its special characters.
    ['only å, ä or ö for a special character', 'Sommaräng1'],
    ['only a space for a special character', 'Sommar 2026'],
    ['only € for a special character', 'Sommar2026€'],
    ['only § for a special character', 'Sommar2026§'],
    // Seven characters, though JavaScript's .length says nine.
    ['two emoji that would make eight', 'Abc1!😀😀'],
  ])('calls a password weak when it has %s', (_why, password) => {
    expect(newPasswordProblem(password, password)).toBe('weak')
  })

  it('accepts å, ä and ö next to a special character', () => {
    expect(newPasswordProblem('Sommaräng1!', 'Sommaräng1!')).toBeNull()
  })

  it.each([...PASSWORD_SYMBOLS])('counts %s as a special character', (symbol) => {
    expect(passwordRequirements(`Sommar2026${symbol}`).special).toBe(true)
  })

  it('calls a strong password typed differently a mismatch', () => {
    expect(newPasswordProblem('Abcdef1!', 'Abcdef1?')).toBe('mismatch')
  })

  it('names the weakness before the mismatch', () => {
    expect(newPasswordProblem('abc', 'abd')).toBe('weak')
  })
})
