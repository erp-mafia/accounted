/**
 * The arets-resultat-accounts guard catches the forms' årets resultat
 * accounts picked out by hand, and leaves a form's own carry check and the
 * home's reads as they are.
 */
import { describe, it, expect } from 'vitest'
import { findRuleLines } from '../one-definition.mjs'
import rule from '../one-definition/arets-resultat-accounts.mjs'

const hits = (line: string) => findRuleLines(line, rule).length > 0

describe('arets-resultat-accounts', () => {
  it.each([
    // The year-end readiness check's own copy before the set had a home.
    '        .filter((a) => a.priorYearCarry)',
    'const closingOnly = forms.filter((profile) => profile.priorYearCarry).map((profile) => profile.closing)',
    "const RESULT_ACCOUNTS = new Set(['2099', '2069'])",
  ])('catches %s', (line) => {
    expect(hits(line)).toBe(true)
  })

  it.each([
    'if (!accounts.priorYearCarry) return null',
    'const resultAccountCandidates = [...ARETS_RESULTAT_ACCOUNTS]',
    "const row = rows.find((r) => r.account_number === '2099')",
  ])('leaves %s', (line) => {
    expect(hits(line)).toBe(false)
  })
})
