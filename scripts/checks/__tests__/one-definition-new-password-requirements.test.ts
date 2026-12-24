/**
 * The password rule guard catches the requirements written out again, however
 * the character class is spelled, and leaves the sign-in route, which must
 * take every password that already works.
 */
import { describe, it, expect } from 'vitest'
import { findRuleLines } from '../one-definition.mjs'
import rule from '../one-definition/new-password-requirements.mjs'

const hits = (line: string) => findRuleLines(line, rule).length > 0

describe('new-password-requirements', () => {
  it.each([
    // The four copies this rule replaced.
    "    { key: 'password_req_special', met: /[^a-zA-Z0-9]/.test(password) },",
    '      && /[^a-zA-Z0-9]/.test(pw)',
    '        /[^a-zA-Z0-9]/.test(v),',
    '      && /[^a-zA-Z0-9]/.test(newPassword)',
    // The next one, written differently.
    'const special = /[^A-Za-z0-9]/.test(password)',
    'const special = /\\W/.test(form.password)',
    'const strong = /[A-Z]/.test(passwordValue)',
    'const special = /[!@#$%^&*]/.test(value)',
    "const SYMBOLS = '!@#$%^&*()_+-='",
    'if (!password.match(/[0-9]/)) return',
    'const long = newPassword.length >= 8',
    'if (password.length < 10) return',
    'const long = [...password].length >= 8',
    '  password: z.string().min(8).max(256),',
    '  newPassword: z.string().trim().min(12),',
    "    .refine((value) => /[^a-zA-Z0-9]/.test(value), 'special')",
    "    .regex(/[^a-zA-Z0-9]/, 'special')",
    'const MIN_PASSWORD_LENGTH = 8',
    'if (password.trim().length < 8) return',
    'const STRONG = /^(?=.*[a-z])(?=.*[A-Z])(?=.*[0-9]).{8,}$/',
    '              minLength={8}',
  ])('catches %s', (line) => {
    expect(hits(line)).toBe(true)
  })

  it.each([
    // The sign-in route.
    '  password: z.string().min(1).max(256),',
    '  password: z.string().max(256),',
    '  disabled={password.length === 0}',
    'const typed = password.length > 0',
    'if (!isStrongPassword(password)) return',
    '  .refine((v) => !/[^a-zA-Z0-9]/.test(v), "letters and digits only")',
    "if (/[^a-zA-Z0-9]/.test(reference)) return 'letters and digits only'",
    'const id = name.replace(/[^a-zA-Z0-9]/g, "-")',
    // The one-time code, and a field that reads the rule.
    '                  minLength={6}',
    '              minLength={PASSWORD_MIN_LENGTH}',
    'const known = /weak/.test(passwordError)',
  ])('leaves %s', (line) => {
    expect(hits(line)).toBe(false)
  })
})
