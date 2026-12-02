import { describe, it, expect } from 'vitest'
import { isStrongMatch, STRONG_MATCH_CONFIDENCE } from '../match-strength'

describe('isStrongMatch: the bar a verifikat proposal clears to be picked for the person', () => {
  it('takes an exact amount a few days off (auto_date_range) and anything above', () => {
    expect(STRONG_MATCH_CONFIDENCE).toBe(0.85)
    expect(isStrongMatch(0.85)).toBe(true)
    expect(isStrongMatch(0.9)).toBe(true)
    expect(isStrongMatch(0.95)).toBe(true)
  })

  it('leaves a fuzzy amount (auto_fuzzy) to the person', () => {
    expect(isStrongMatch(0.75)).toBe(false)
    expect(isStrongMatch(0.849)).toBe(false)
  })

  it('reads a numeric column that arrives as text, and takes nothing without a number', () => {
    expect(isStrongMatch('0.85')).toBe(true)
    expect(isStrongMatch('0.75')).toBe(false)
    expect(isStrongMatch(null)).toBe(false)
    expect(isStrongMatch(undefined)).toBe(false)
    expect(isStrongMatch('')).toBe(false)
    expect(isStrongMatch('high')).toBe(false)
  })
})
