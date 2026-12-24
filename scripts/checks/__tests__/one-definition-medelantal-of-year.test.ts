/**
 * The medelantal-of-year guard catches a reader that works the figure out for
 * itself, or takes a missing one as 0, and leaves the readers of the report's.
 */
import { describe, it, expect } from 'vitest'
import { findRuleLines } from '../one-definition.mjs'
import rule from '../one-definition/medelantal-of-year.mjs'

const hits = (line: string) => findRuleLines(line, rule).length > 0

describe('medelantal-of-year', () => {
  it.each([
    'const employeeCount = computeMedelantalAnstallda(employees ?? [], period.period_start, period.period_end)',
    'const override = await getMedelantalOverride(supabase, companyId, previousPeriodId)',
    'employees: narrative.medelantal_anstallda_override ?? 0,',
  ])('catches %s', (line) => {
    expect(hits(line)).toBe(true)
  })

  it.each([
    'const { current, previous } = built.statements.medelantal',
    'medelantal_anstallda_override: narrative?.medelantal_anstallda_override ?? null,',
    '// computeMedelantalAnstallda() counts days, not hours',
  ])('leaves %s', (line) => {
    expect(hits(line)).toBe(false)
  })
})
