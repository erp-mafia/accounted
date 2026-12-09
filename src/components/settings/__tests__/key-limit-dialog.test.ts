import { describe, expect, it } from 'vitest'
import { KEY_LIMIT_MAX, keyLimitFromInput, keyLimitOf } from '../KeyLimitDialog'

describe('keyLimitFromInput', () => {
  it('reads an empty field as removing the limit', () => {
    expect(keyLimitFromInput('')).toEqual({ valid: true, limit: null })
    expect(keyLimitFromInput('   ')).toEqual({ valid: true, limit: null })
  })

  it('reads what a Swedish user types: grouped thousands, a decimal comma, a trailing space', () => {
    expect(keyLimitFromInput('5000')).toEqual({ valid: true, limit: 5000 })
    expect(keyLimitFromInput('25 000')).toEqual({ valid: true, limit: 25000 })
    expect(keyLimitFromInput('1 234,50 ')).toEqual({ valid: true, limit: 1234.5 })
    expect(keyLimitFromInput('99.99')).toEqual({ valid: true, limit: 99.99 })
  })

  it('refuses zero, a negative amount and text that is not one amount', () => {
    expect(keyLimitFromInput('0')).toEqual({ valid: false })
    expect(keyLimitFromInput('-100')).toEqual({ valid: false })
    expect(keyLimitFromInput('tusen')).toEqual({ valid: false })
    expect(keyLimitFromInput('1.234.567')).toEqual({ valid: false })
  })

  it('takes the route maximum and refuses one öre more', () => {
    expect(keyLimitFromInput(String(KEY_LIMIT_MAX))).toEqual({ valid: true, limit: KEY_LIMIT_MAX })
    expect(keyLimitFromInput('1000000000,01')).toEqual({ valid: false })
  })

  it('refuses a number too large to round, which would otherwise be sent as null and remove the limit', () => {
    expect(keyLimitFromInput(`1${'0'.repeat(307)}`)).toEqual({ valid: false })
  })
})

describe('keyLimitOf', () => {
  it('is the stored positive limit, else none, as the commit check reads it', () => {
    expect(keyLimitOf({ unattended_commit_limit: 5000 })).toBe(5000)
    expect(keyLimitOf({ unattended_commit_limit: null })).toBeNull()
    expect(keyLimitOf({})).toBeNull()
    expect(keyLimitOf({ unattended_commit_limit: 0 })).toBeNull()
  })

  it('reads a numeric column that arrives as text', () => {
    expect(keyLimitOf({ unattended_commit_limit: '2500.50' as unknown as number })).toBe(2500.5)
  })
})
