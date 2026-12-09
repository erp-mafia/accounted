/**
 * The agm-held guard catches a held-stämma check written by hand from the
 * date checks, and leaves the home's callers and the date checks shown as
 * they are typed.
 */
import { describe, it, expect } from 'vitest'
import { findRuleLines } from '../one-definition.mjs'
import rule from '../one-definition/agm-held.mjs'

const hits = (line: string) => findRuleLines(line, rule).length > 0

describe('agm-held', () => {
  it.each([
    "const savedAgmDateStops = agmDateIssues({ ...agmFacts, agmDate: savedAgmDate }).some((issue) => issue.severity === 'error')",
    "const held = recorded && !agmDateIssues(facts).some((issue) => issue.severity === 'error')",
  ])('catches %s', (line) => {
    expect(hits(line)).toBe(true)
  })

  it.each([
    'const agmDone = isAgmHeld(fb, agmFacts)',
    'const agmInputIssues = agmDateIssues({ ...agmFacts, agmDate })',
    "const agmLate = savedAgmIssues.some((issue) => issue.severity === 'warning')",
    'for (const agmIssue of agmDateIssues({',
  ])('leaves %s', (line) => {
    expect(hits(line)).toBe(false)
  })
})
