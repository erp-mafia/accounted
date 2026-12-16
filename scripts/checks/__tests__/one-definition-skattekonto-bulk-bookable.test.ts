/**
 * The skattekonto-bulk-bookable guard catches the eligibility rule written
 * again in a list, and leaves the rule's own calls alone.
 */
import { describe, it, expect } from 'vitest'
import { findRuleLines } from '../one-definition.mjs'
import rule from '../one-definition/skattekonto-bulk-bookable.mjs'

const hits = (line: string) => findRuleLines(line, rule).length > 0

describe('skattekonto-bulk-bookable', () => {
  it.each([
    '(r) => r.booking_suggestion != null && r.match_suggestion == null,',
    '    row.booking_suggestion !== null &&',
    '    row.match_suggestion === null &&',
  ])('catches %s', (line) => {
    expect(hits(line)).toBe(true)
  })

  it.each([
    'const rows = splitSkattekontoBulk(selected, openingDate).bookable',
    "row?.booking_suggestion != null ? 'book' : 'draft'",
    '{!row.match_suggestion && onBokfor && (',
  ])('leaves %s', (line) => {
    expect(hits(line)).toBe(false)
  })
})
