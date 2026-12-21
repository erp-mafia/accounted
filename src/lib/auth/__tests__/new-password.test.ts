import { describe, expect, it } from 'vitest'
import { newPasswordProblem } from '../new-password'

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
  ])('calls a password weak when it has %s', (_why, password) => {
    expect(newPasswordProblem(password, password)).toBe('weak')
  })

  it('calls a strong password typed differently a mismatch', () => {
    expect(newPasswordProblem('Abcdef1!', 'Abcdef1?')).toBe('mismatch')
  })

  it('names the weakness before the mismatch', () => {
    expect(newPasswordProblem('abc', 'abd')).toBe('weak')
  })
})
