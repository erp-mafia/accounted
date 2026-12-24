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
    "const fSkatt = sre.employee?.['f_skatt_status'] === 'f_skatt'",
    // The helper every caller asked before.
    "return status === 'f_skatt'",
    "const fSkatt = employee.fSkattStatus !== 'f_skatt'",
    "if ('f_skatt' === employee.f_skatt_status) continue",
    "if (['f_skatt', 'fa_skatt'].includes(employee.f_skatt_status)) continue",
    ".neq('employee.f_skatt_status', 'f_skatt')",
    ".in('f_skatt_status', ['f_skatt', 'fa_skatt'])",
    "const fSkatt = sre.avgifter_category === 'exempt' && sre.avgifter_basis === 0",
    "const carriesAvgift = row.avgifter_category !== 'exempt'",
    "const fSkatt = result.avgifterCategory === 'exempt'",
    ".neq('avgifter_category', 'exempt')",
  ])('catches %s', (line) => {
    expect(hits(line)).toBe(true)
  })

  it.each([
    'const fSkatt = isFSkattPayslip(sre)',
    "if (emp.f_skatt_status === 'not_verified') {",
    "return employee.f_skatt_status === 'a_skatt' && !employee.is_sidoinkomst",
    "const [fSkatt, setFSkatt] = useState(initial?.f_skatt_status ?? 'a_skatt')",
    "f_skatt_status: z.enum(['a_skatt', 'f_skatt', 'fa_skatt', 'not_verified']),",
    // The company's own F-skatt, and the deadline named after it.
    "if (key === 'f_skatt') {",
    "if (['vat', 'f_skatt'].includes(deadline.type)) return",
    "if (tier === 'exempt') {",
    "return treatment !== undefined && treatment !== 'exempt'",
  ])('leaves %s', (line) => {
    expect(hits(line)).toBe(false)
  })
})
