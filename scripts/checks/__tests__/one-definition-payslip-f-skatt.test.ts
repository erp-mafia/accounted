/**
 * The guard of a payslip's F-skatt catches the ways it was, or could be, read
 * by hand, and leaves the card's own questions.
 */
import { describe, it, expect } from 'vitest'
import { findRuleLines } from '../one-definition.mjs'
import rule from '../one-definition/payslip-f-skatt.mjs'

const hits = (line: string) => findRuleLines(line, rule).length > 0

describe('payslip-f-skatt', () => {
  it.each([
    "const fSkatt = sre.employee?.f_skatt_status === 'f_skatt'",
    "if (person?.f_skatt_status === 'f_skatt') continue",
    "const fSkatt = sre.avgifter_category === 'exempt' && sre.avgifter_basis === 0",
    "const carriesAvgift = row.avgifter_category !== 'exempt'",
  ])('catches %s', (line) => {
    expect(hits(line)).toBe(true)
  })

  it.each([
    'const fSkatt = isFSkattPayslip(sre)',
    "if (emp.f_skatt_status === 'not_verified') {",
    "return employee.f_skatt_status === 'a_skatt' && !employee.is_sidoinkomst",
    "if (input.fSkattStatus === 'f_skatt') {",
  ])('leaves %s', (line) => {
    expect(hits(line)).toBe(false)
  })
})
