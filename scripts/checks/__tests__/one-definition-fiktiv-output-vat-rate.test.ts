/**
 * The fiktiv output rate guard catches an output account's rate written by
 * hand, and leaves calls of the definition, other accounts and labels.
 */
import { describe, it, expect } from 'vitest'
import { findRuleLines } from '../one-definition.mjs'
import rule from '../one-definition/fiktiv-output-vat-rate.mjs'

const hits = (line: string) => findRuleLines(line, rule).length > 0

describe('fiktiv-output-vat-rate', () => {
  it.each([
    "const OUTPUT_ACCOUNT_RATE: Record<RcOutputAccount, number> = { '2614': 0.25, '2624': 0.12, '2634': 0.06 }",
    "  '2624': 0.12,",
    '  "2635": .06,',
    "    case '2625': return 0.12",
  ])('catches %s', (line) => {
    expect(hits(line)).toBe(true)
  })

  it.each([
    'const rate = fiktivOutputVatRate(rcOutputAccount)',
    "  '2624': 'Utg. moms omvänd 12%',",
    "  '2611': 0.25,",
    "  '2645': 'reverse_charge',",
    "if (vat.some((v) => v.account === '2614' || v.account === '2624')) {",
  ])('leaves %s', (line) => {
    expect(hits(line)).toBe(false)
  })
})
