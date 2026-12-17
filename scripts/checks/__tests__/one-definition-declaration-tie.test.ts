/**
 * The declaration-tie guard catches the comparisons INK2, INK3 and the bokslut
 * summary each made on whole kronor, and leaves the other tolerances alone.
 */
import { describe, it, expect } from 'vitest'
import { findRuleLines } from '../one-definition.mjs'
import rule from '../one-definition/declaration-tie.mjs'

const hits = (line: string) => findRuleLines(line, rule).length > 0

describe('declaration-tie', () => {
  it.each([
    'const ROUNDING_TOLERANCE_KR = 2',
    'const TOLERANCE_KR = 2',
    '    if (Math.abs(bookedResult - declaredResult) > ROUNDING_TOLERANCE_KR) {',
    '    if (Math.abs(booked - booksResult) > ROUNDING_TOLERANCE_KR) {',
    '    && Math.abs(statutory.aretsResultat - booked) > TOLERANCE_KR',
    '    if (Math.abs(totalAssets - adjustedEquityLiabilities) > 2) {',
    '        declaredWithOre = ne.rutor.R11',
    "    resultWithOre: ink2r['7450'] - ink2r['7550'],",
    "    if (!agreesInBooks(ink2.ink2r['7450'] - ink2.ink2r['7550'], booked)) {",
    '      `Balansräkningen är inte i balans. Tillgångar: ${totalAssets} kr`,',
    '      `Årets resultat (${result} kr) stämmer inte med det bokförda resultatet på konto 2099.`,',
  ])('catches %s', (line) => {
    expect(hits(line)).toBe(true)
  })

  it.each([
    "    const mismatch = checkResultWarning(withOre.aretsResultat, bookedResult, '2099')",
    '        declaredWithOre = ne.resultWithOre',
    '    resultWithOre: roundOre(withOre.aretsResultat),',
    '    Math.abs(unclosedResult) <= ROUNDING_TOLERANCE_KR',
    'const BOOKED_TAX_TOLERANCE_KR = 3',
    '    if (Math.abs(bookedYearTax - taxOnDeclared) > BOOKED_TAX_TOLERANCE_KR) {',
  ])('leaves %s', (line) => {
    expect(hits(line)).toBe(false)
  })
})
