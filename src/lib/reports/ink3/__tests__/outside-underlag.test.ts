import { describe, expect, it } from 'vitest'
import type { TrialBalanceRow } from '@/types'
import { computeInk3FirstPage } from '../first-page'
import { outsideUnderlagWarnings } from '../outside-underlag'

/**
 * What the books show an INK3 needs and the underlag lacks, in the words of
 * Skatteverket's "Så fyller du i Inkomstdeklaration 3".
 */

function row(accountNumber: string, closing: number, opts?: { opening?: number; periodCredit?: number }): TrialBalanceRow {
  const opening = opts?.opening ?? 0
  return {
    account_number: accountNumber,
    account_name: accountNumber,
    account_class: Number(accountNumber[0]),
    opening_debit: opening > 0 ? opening : 0,
    opening_credit: opening < 0 ? -opening : 0,
    period_debit: 0,
    period_credit: opts?.periodCredit ?? 0,
    closing_debit: closing > 0 ? closing : 0,
    closing_credit: closing < 0 ? -closing : 0,
  }
}

function firstPage(entered: Record<string, number> = {}) {
  return computeInk3FirstPage({ edition: '2026P4', surplus: { profit: undefined, loss: undefined }, preClosingRows: [], entered }).fields
}

describe('outsideUnderlagWarnings', () => {
  it('says nothing for books without a trigger', () => {
    expect(outsideUnderlagWarnings([row('1930', 100_000)], [row('3010', 0, { periodCredit: 5_000 })], firstPage())).toEqual([])
  })

  it('asks for 1.7-1.14 when the books show a property and none of them is entered', () => {
    const books = [row('1110', 2_000_000), row('1130', 500_000)]
    const [warning, ...rest] = outsideUnderlagWarnings(books, [], firstPage())
    expect(rest).toEqual([])
    expect(warning).toMatch(/^Konto 1110, 1130 visar byggnader eller mark, men punkt 1\.7-1\.14 \(fastighetsavgift och fastighetsskatt\) är inte ifyllda\./)

    // Any of them is the answer, 0 included; 1.3 and 1.15 are not about the property.
    expect(outsideUnderlagWarnings(books, [], firstPage({ '1.7': 9_525 }))).toEqual([])
    expect(outsideUnderlagWarnings(books, [], firstPage({ '1.12': 0 }))).toEqual([])
    expect(outsideUnderlagWarnings(books, [], firstPage({ '1.3': 1_000, '1.15': 2_000 }))).toHaveLength(1)
  })

  it('names 1.5 a for tryggandelagen provisions, N3B for a handelsbolag and N12 for an ersättningsfond', () => {
    const warnings = outsideUnderlagWarnings(
      [row('1357', 50_000), row('2162', 0, { opening: -80_000 }), row('2210', -300_000)],
      [row('8030', 0, { periodCredit: 12_000 })],
      firstPage(),
    )
    expect(warnings).toEqual([
      expect.stringMatching(/^Konto 2210 visar avsättningar för pensioner .*punkt 1\.5 a.*ingår inte i underlaget\. Fyll i det i Skatteverkets e-tjänst/),
      expect.stringMatching(/^Konto 1357 visar andelar i handelsbolag\. .*N3B.*ingår inte i underlaget\. Fyll i det i Skatteverkets e-tjänst/),
      expect.stringMatching(/^Konto 8030 visar resultatandelar från handelsbolag\. .*N3B/),
      // The e-tjänst's list of bilagor has no N12 for INK3: the return goes on paper.
      expect.stringMatching(/^Konto 2162 visar en ersättningsfond\. Då kan blankett N12 .*på papper, med N12 \(SKV 2159\)\.$/),
    ])
  })

  it("never names INK2's points or the SRU file, which an INK3 does not have", () => {
    const all = outsideUnderlagWarnings(
      [row('1110', 1), row('1357', 1), row('2162', -1), row('2210', -1)],
      [row('8030', 0, { periodCredit: 1 })],
      firstPage(),
    )
    expect(all).toHaveLength(5)
    expect(all.join(' ')).not.toMatch(/SRU|SKV 294|1\.8-1\.15|1\.6a/)
  })
})
