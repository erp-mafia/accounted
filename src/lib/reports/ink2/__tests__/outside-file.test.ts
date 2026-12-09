import { describe, expect, it } from 'vitest'
import type { TrialBalanceRow } from '@/types'
import { INK2_OUTSIDE_FILE_ITEMS, outsideFileWarnings } from '../outside-file'

/**
 * What the books show an INK2 needs outside the SRU file: Skatteverket's
 * triggers ("Så här lämnar du in och fyller i inkomstdeklarationen", SKV 294)
 * that a BAS account can show.
 */

function row(accountNumber: string, closing: number, opts?: { opening?: number; periodDebit?: number; periodCredit?: number }): TrialBalanceRow {
  const opening = opts?.opening ?? 0
  return {
    account_number: accountNumber,
    account_name: accountNumber,
    account_class: Number(accountNumber[0]),
    opening_debit: opening > 0 ? opening : 0,
    opening_credit: opening < 0 ? -opening : 0,
    period_debit: opts?.periodDebit ?? 0,
    period_credit: opts?.periodCredit ?? 0,
    closing_debit: closing > 0 ? closing : 0,
    closing_credit: closing < 0 ? -closing : 0,
  }
}

const BANK = row('1930', 100_000)

describe('outsideFileWarnings', () => {
  it('says nothing for books without a trigger', () => {
    expect(outsideFileWarnings([BANK, row('2081', -25_000)], [row('3001', 0, { periodCredit: 500_000 })])).toEqual([])
  })

  it('points a company with buildings or land to the pre-filled property underlag (1.8-1.15)', () => {
    const [warning, ...rest] = outsideFileWarnings([BANK, row('1110', 2_000_000), row('1130', 500_000)], [])
    expect(rest).toEqual([])
    expect(warning).toContain('Konto 1110, 1130 visar byggnader eller mark.')
    expect(warning).toContain('punkt 1.8-1.15')
    expect(warning).toContain('e-tjänst Inkomstdeklaration 2, 3 och 4')
  })

  it('names the avkastningsskatt underlag (1.6a) for tryggandelagen provisions on 2210', () => {
    expect(outsideFileWarnings([row('2210', -300_000)], [])).toEqual([
      expect.stringContaining('punkt 1.6a ("Det gäller t.ex. arbetsgivare som med avdragsrätt gjort en avsättning enligt tryggandelagen", SKV 294)'),
    ])
  })

  it('names N3B for andelar i handelsbolag and for resultatandelar from one', () => {
    const warnings = outsideFileWarnings([row('1357', 50_000)], [row('8030', 0, { periodCredit: 12_000 })])
    expect(warnings).toHaveLength(2)
    expect(warnings[0]).toContain('Konto 1357 visar andelar i handelsbolag')
    expect(warnings[1]).toContain('Konto 8030 visar resultatandelar från handelsbolag')
    for (const warning of warnings) expect(warning).toContain('bilaga N3B')
  })

  it('names N12 for an ersättningsfond held at the start of the year, also one återförd during it', () => {
    expect(outsideFileWarnings([row('2162', 0, { opening: -80_000 })], [])).toEqual([
      expect.stringContaining('Konto 2162 visar en ersättningsfond. Bilaga N12'),
    ])
  })

  it('lists every item the notice shows', () => {
    expect(INK2_OUTSIDE_FILE_ITEMS).toEqual(['property', 'avkastningsskatt', 'n3b', 'n4', 'n7', 'n8', 'n9', 'n12', 'fri'])
  })
})
