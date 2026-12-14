/**
 * The priced-pay-type guard catches a door that picks a draft payslip's pay
 * type by hand, the employee's first and the payslip's after, and leaves the
 * calls to the home and a paid payslip's own pay type as they are.
 */
import { describe, it, expect } from 'vitest'
import { findRuleLines } from '../one-definition.mjs'
import rule from '../one-definition/priced-pay-type.mjs'

const hits = (line: string) => findRuleLines(line, rule).length > 0

describe('priced-pay-type', () => {
  it.each([
    // The per-run salary command's own copy before the rule had a home.
    '  const salaryType = row.employee?.salary_type || row.salary_type',
    // The late-day check's own copy.
    '  const payType = payslip.employee?.salary_type ?? payslip.salary_type ?? null',
    // The run table's own copy.
    '  const salaryType = live?.salary_type || sre.salary_type',
  ])('catches %s', (line) => {
    expect(hits(line)).toBe(true)
  })

  it.each([
    '  const salaryType = pricedPayType(gate.data, row.salary_type, row.employee?.salary_type) ?? row.salary_type',
    '  const salaryType = pricedPayType(run, sre.salary_type, live?.salary_type) || sre.salary_type',
    // A paid payslip's own pay type first: the one it was priced on.
    '  return slip ? (slip.salary_type ?? slip.employee?.salary_type ?? null) : null',
  ])('leaves %s', (line) => {
    expect(hits(line)).toBe(false)
  })
})
