/**
 * The rd-deduction guard catches FoU-avdraget worked out by hand and an answer
 * read without the month it is about, and leaves the callers alone.
 */
import { describe, it, expect } from 'vitest'
import { findRuleLines } from '../one-definition.mjs'
import rule from '../one-definition/rd-deduction.mjs'

const hits = (line: string) => findRuleLines(line, rule).length > 0

describe('rd-deduction', () => {
  it.each([
    "const ids = run.calculation_params?.['salary_rd_deduction']?.employee_ids",
    "const counts = sre.rd_month === 'hours_met' || sre.rd_month === 'four_months_before'",
    "if (sre.rd_month && sre.rd_month !== 'not_met') total += sre.avgifter_basis",
    "runEmployees.filter((sre) => sre.rd_month === 'four_months_before')",
    'const unanswered = asked.filter((sre) => sre.rd_month == null)',
    'const deduction = Math.floor(rdBasis * 0.2)',
    'const deduction = fouUnderlag * 0.20',
  ])('catches %s', (line) => {
    expect(hits(line)).toBe(true)
  })

  it.each([
    'const counts = rdMonthCounts(rdMonthAnswer(sre, payoutMonth))',
    'const deduction = rdDeductionForRun(rows, run.calculation_params)',
    '  rd_month_period?: string | null',
    "rd_month?: 'hours_met' | 'four_months_before' | 'not_met' | null",
    'const net = gross * 0.2',
  ])('leaves %s', (line) => {
    expect(hits(line)).toBe(false)
  })
})
