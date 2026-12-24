/**
 * The bulk-approval-eligibility guard catches the high-risk exception of the
 * bulk rule written again in a list, and leaves the rule's own calls and the
 * server's re-derivation of the group alone.
 */
import { describe, it, expect } from 'vitest'
import { findRuleLines } from '../one-definition.mjs'
import rule from '../one-definition/bulk-approval-eligibility.mjs'

const hits = (line: string) => findRuleLines(line, rule).length > 0

describe('bulk-approval-eligibility', () => {
  it.each([
    "  if (op.risk_level === 'high' && sharedAcknowledgmentGroup(op) == null) return false",
    "const ok = proposal.riskLevel === 'high' && sharedAcknowledgmentGroup(proposal) !== null",
  ])('catches %s', (line) => {
    expect(hits(line)).toBe(true)
  })

  it.each([
    'const eligible = ops.filter(isBulkSelectable)',
    '        const sharedGroup = sharedAcknowledgmentGroup(op)',
    "const groupOps = ops.filter((op) => op.risk_level === 'high')",
  ])('leaves %s', (line) => {
    expect(hits(line)).toBe(false)
  })
})
