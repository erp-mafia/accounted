/**
 * The income-tax-xbrl-taxonomy guard catches an INK2-INK4 taxonomy URI or
 * report prefix written by hand, and leaves the call to the home and the
 * årsredovisning taxonomies.
 */
import { describe, it, expect } from 'vitest'
import { findRuleLines } from '../one-definition.mjs'
import rule from '../one-definition/income-tax-xbrl-taxonomy.mjs'

const hits = (line: string) => findRuleLines(line, rule).length > 0

describe('income-tax-xbrl-taxonomy', () => {
  it.each([
    "const href = 'http://xbrl.taxonomier.se/se/fr/tax/ink2/rink2/2026-08-31/se-ink2-rink2-2026-08-31.xsd'",
    "xmlns: { 'se-ink2-rink2': 'http://www.skatteverket.se/se/fr/tax/ink2/rink2/2026-08-31' },",
    'const ns = `http://www.skatteverket.se/se/fr/tax/ink3/rink3/${version}`',
  ])('catches %s', (line) => {
    expect(hits(line)).toBe(true)
  })

  it.each([
    "const usage = taxonomyFor('INK2', declaration.fiscalYear.end)",
    "const href = 'http://xbrl.taxonomier.se/se/fr/gaap/k2-all/ab/risbs/2024-09-12/se-k2-ab-risbs-2024-09-12.xsd'",
    "'se-gen-base': 'http://www.taxonomier.se/se/fr/gen-base/2021-10-31',",
  ])('leaves %s', (line) => {
    expect(hits(line)).toBe(false)
  })
})
