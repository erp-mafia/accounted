/**
 * The personbil-hire-vat-share guard catches the personbil half written by
 * hand, and leaves the lines that read the home or only name the rule.
 */
import { describe, it, expect } from 'vitest'
import { findRuleLines } from '../one-definition.mjs'
import rule from '../one-definition/personbil-hire-vat-share.mjs'

const hits = (line: string) => findRuleLines(line, rule).length > 0

describe('personbil-hire-vat-share', () => {
  it.each([
    'const ceiling = roundOre(netVat(personbilBase, MAX_VAT_RATE) / 2 + Math.max(netVat(otherCostBase, MAX_VAT_RATE), 0))',
    'const deductible = roundOre(personbilVat * 0.5)',
    '    input_vat_share: 0.5,',
    'const half = personbilVat * 0.50',
    '    const next = item.vat_deduction_share != null ? undefined : 0.5',
  ])('catches %s', (line) => {
    expect(hits(line)).toBe(true)
  })

  it.each([
    'const ceiling = roundOre(netVat(personbilBase, MAX_VAT_RATE) * PERSONBIL_HIRE_VAT_SHARE + Math.max(netVat(otherCostBase, MAX_VAT_RATE), 0))',
    '    input_vat_share: PERSONBIL_HIRE_VAT_SHARE,',
    'const personbilBase = sum(lines, isPersonbilAccount, \'net_debit\')',
    '    const next = item.vat_deduction_share != null ? undefined : PERSONBIL_HIRE_VAT_SHARE',
  ])('leaves %s', (line) => {
    expect(hits(line)).toBe(false)
  })
})
