import { describe, expect, it } from 'vitest'
import type { TrialBalanceRow } from '@/types'
import { confirmedFigureWarnings, ink2ConfirmedFigures, pensionskostnaderProposal } from '../confirmed-figures'

/**
 * INK2S 4.21 Pensionskostnader (8022): "Vid punkt 4.21 ska du ange företagets
 * samtliga pensionskostnader. Du ska dock inte ta med den särskilda
 * löneskatten." (SKV 294). The FACTORY AB example there: a 10 000 kr transfer
 * to a pensionsstiftelse with 2 460 kr särskild löneskatt gives 10 000 kr.
 */

function row(accountNumber: string, netDebit: number): TrialBalanceRow {
  return {
    account_number: accountNumber,
    account_name: accountNumber,
    account_class: Number(accountNumber[0]),
    opening_debit: 0,
    opening_credit: 0,
    period_debit: netDebit > 0 ? netDebit : 0,
    period_credit: netDebit < 0 ? -netDebit : 0,
    closing_debit: netDebit > 0 ? netDebit : 0,
    closing_credit: netDebit < 0 ? -netDebit : 0,
  }
}

describe('pensionskostnaderProposal', () => {
  it('takes every pension cost account and leaves the särskild löneskatt out (SKV 294, FACTORY AB)', () => {
    const rows = [row('7010', 210_000), row('7440', 10_000), row('7533', 2_460), row('1930', 50_000)]
    expect(pensionskostnaderProposal(rows)).toEqual({ amount: 10_000, accounts: ['7440'] })
  })

  it('nets premiums, payments and a credited räntedel, in whole kronor', () => {
    const rows = [row('7412', 36_000.6), row('7460', 4_000), row('7430', -1_500)]
    expect(pensionskostnaderProposal(rows)).toEqual({ amount: 38_500, accounts: ['7412', '7430', '7460'] })
  })

  it('is 0 without pension costs', () => {
    expect(pensionskostnaderProposal([row('7010', 100_000)])).toEqual({ amount: 0, accounts: [] })
  })
})

describe('ink2ConfirmedFigures and their warnings', () => {
  const rows = [row('7411', 24_000)]

  it('proposes 4.21 from the books and files nothing until it is confirmed', () => {
    const [figure] = ink2ConfirmedFigures(rows, {})
    expect(figure).toMatchObject({ code: '8022', ruta: '4.21', proposal: 24_000, accounts: ['7411'], confirmed: null })
    expect(figure.guidance).toContain('Du ska dock inte ta med den särskilda löneskatten')
    expect(confirmedFigureWarnings([figure])).toEqual([
      'Punkt 4.21 Pensionskostnader (som ingår i p. 3.8) är inte bekräftad. Bokföringen ger 24000 kr (konto 7411). Bekräfta eller ändra beloppet under Uppgifter att bekräfta; SRU-filen lämnar punkten tom tills dess.',
    ])
  })

  it('carries a confirmed or changed amount, also 0, and then warns no more', () => {
    for (const confirmed of [24_000, 20_000, 0]) {
      const figures = ink2ConfirmedFigures(rows, { '8022': confirmed })
      expect(figures[0].confirmed).toBe(confirmed)
      expect(confirmedFigureWarnings(figures)).toEqual([])
    }
  })

  it('does not warn when the books give nothing to confirm', () => {
    expect(confirmedFigureWarnings(ink2ConfirmedFigures([], {}))).toEqual([])
  })
})
