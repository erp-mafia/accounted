/**
 * The periodiseringsfond-avsattning-cap guard catches the 25 % taken by hand,
 * and leaves the rate that is shown, and moms, alone.
 */
import { describe, it, expect } from 'vitest'
import { findRuleLines } from '../one-definition.mjs'
import rule from '../one-definition/periodiseringsfond-avsattning-cap.mjs'

const hits = (line: string) => findRuleLines(line, rule).length > 0

describe('periodiseringsfond-avsattning-cap', () => {
  it.each([
    'const max = Math.floor(base * PFOND_AB_RATE)',
    'const max = PFOND_AB_RATE * base',
    'const cap = Math.floor(Math.max(0, taxableResult) * 0.25)',
    'const cap = overskottBeforeAvdrag * 0.25',
  ])('catches %s', (line) => {
    expect(hits(line)).toBe(true)
  })

  it.each([
    'rate: PFOND_AB_RATE,',
    'const max = maxAvsattning(overskott)',
    'const moms = base * 0.25',
  ])('leaves %s', (line) => {
    expect(hits(line)).toBe(false)
  })
})
