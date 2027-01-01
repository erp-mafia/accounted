/** The skips-duplicate-check guard catches the two flags read by hand, and leaves a guard that reads its own input alone. */
import { describe, it, expect } from 'vitest'
import { findRuleLines } from '../one-definition.mjs'
import rule from '../one-definition/skips-duplicate-check.mjs'

const hits = (line: string) => findRuleLines(line, rule).length > 0

describe('skips-duplicate-check', () => {
  it.each([
    '  if (params.force === true || params.allow_duplicate === true) return null',
    "  const asked = params.allow_duplicate === true || params.force === true || typeof params.expected_journal_entry_id === 'string'",
    'const skips = op.params.allow_duplicate === true || op.params.force === true',
  ])('catches %s', (line) => {
    expect(hits(line)).toBe(true)
  })

  it.each([
    'if (skipsDuplicateCheck(op)) return false',
    '  const guardsRecord = input.force === true || input.allow_duplicate === true',
    '        allowDuplicate: params.allow_duplicate === true,',
  ])('leaves %s', (line) => {
    expect(hits(line)).toBe(false)
  })
})
