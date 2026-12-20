/**
 * The live-company guard catches the filter written by hand in a job, and
 * leaves a job that asks the home, the opposite question and a company's own row.
 */
import { describe, it, expect } from 'vitest'
import { findRuleLines } from '../one-definition.mjs'
import rule from '../one-definition/sweep-live-companies.mjs'

const hits = (line: string) => findRuleLines(line, rule).length > 0

describe('sweep-live-companies', () => {
  it.each(["      .is('companies.archived_at', null)", 'query.is("companies.archived_at", null)', "rows.is( 'companies.archived_at' , null )"])(
    'catches %s',
    (line) => {
      expect(hits(line)).toBe(true)
    },
  )

  it.each([
    "ofLiveCompanies(supabase.from('pos_connections').select('id, companies!inner(archived_at)'))",
    'const live = await liveCompanyIds(supabase, listed)',
    ".not('companies.archived_at', 'is', null)",
    ".from('companies').select('id').is('archived_at', null)",
  ])('leaves %s', (line) => {
    expect(hits(line)).toBe(false)
  })
})
