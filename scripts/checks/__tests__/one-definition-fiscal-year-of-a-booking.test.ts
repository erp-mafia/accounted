/**
 * The fiscal-year-of-a-booking guard catches a door that only looks its
 * verifikat's year up, and leaves the lookups that open it or preview it, and
 * a builder's default.
 */
import { describe, it, expect } from 'vitest'
import { findRuleLines } from '../one-definition.mjs'
import rule from '../one-definition/fiscal-year-of-a-booking.mjs'

const hits = (line: string) => findRuleLines(line, rule).length > 0

describe('fiscal-year-of-a-booking', () => {
  it.each([
    'const fiscalPeriodId = await findFiscalPeriod(supabase, companyId, entryDate)',
    'if (!(await findFiscalPeriod(supabase, companyId, date))) return refused',
  ])('catches %s', (line) => {
    expect(hits(line)).toBe(true)
  })

  it.each([
    'const fiscalPeriodId = await fiscalPeriodForBooking(supabase, companyId, entryDate)',
    'const fiscalPeriodId = await fiscalPeriodForPreview(supabase, companyId, entryDate)',
    'lookupPeriod: FiscalPeriodLookup = findFiscalPeriod,',
  ])('leaves %s', (line) => {
    expect(hits(line)).toBe(false)
  })
})
