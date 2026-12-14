/**
 * The priced-rate-and-degree guard catches a door that reads a payslip's
 * saved hourly rate or employment degree by hand, and leaves the calculation's
 * write of them and the employee's own fields as they are.
 */
import { describe, it, expect } from 'vitest'
import { findRuleLines } from '../one-definition.mjs'
import rule from '../one-definition/priced-rate-and-degree.mjs'

const hits = (line: string) => findRuleLines(line, rule).length > 0

describe('priced-rate-and-degree', () => {
  it.each([
    '  const rate = sre.priced_hourly_rate ?? employee.hourly_rate',
    '  const degree = row?.priced_employment_degree ?? live.employment_degree',
  ])('catches %s', (line) => {
    expect(hits(line)).toBe(true)
  })

  it.each([
    "  const priced = pricedRateAndDegree(run, sre, sre.employee)",
    '      : { priced_hourly_rate: emp.hourly_rate ?? null, priced_employment_degree: emp.employment_degree }),',
    '  hourlyRate: live?.hourly_rate ?? null,',
  ])('leaves %s', (line) => {
    expect(hits(line)).toBe(false)
  })
})
