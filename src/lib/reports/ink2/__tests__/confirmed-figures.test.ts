import { describe, expect, it } from 'vitest'
import type { TrialBalanceRow } from '@/types'
import {
  aktieagarlanProposal,
  booksGiveAnother,
  confirmFigurePatch,
  confirmedFigureFiled,
  confirmedFigureSource,
  confirmedFigureWarnings,
  gavaOvrigUpplysningWarning,
  ink2ConfirmedFigures,
  pensionskostnaderProposal,
  type RealPropertyDeductions,
} from '../confirmed-figures'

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

describe('aktieagarlanProposal (4.20)', () => {
  it('takes the year-end credit balance of 2393 and 2893 (SKV 294 punkt 4.20)', () => {
    const rows = [row('2393', -100_000), row('2893', -50_000.4), row('2440', -30_000), row('1930', 180_000)]
    expect(aktieagarlanProposal(rows)).toEqual({ amount: 150_000, accounts: ['2393', '2893'] })
  })

  it('is 0 when the accounts are not a debt to the owner', () => {
    expect(aktieagarlanProposal([row('2893', 5_000)])).toEqual({ amount: 0, accounts: ['2893'] })
    expect(aktieagarlanProposal([row('2440', -30_000)])).toEqual({ amount: 0, accounts: [] })
  })
})

function figures(fieldValues: Record<string, number> = {}, hasShareholders = true) {
  return ink2ConfirmedFigures({
    incomeStatementRows: [row('7411', 24_000)],
    balanceRows: [row('2893', -40_000)],
    fieldValues,
    hasShareholders,
  })
}

describe('ink2ConfirmedFigures and their warnings', () => {
  it('proposes 4.20 and 4.21 from the books, in ruta order, and files nothing until they are confirmed', () => {
    const [loans, pension] = figures()
    expect(loans).toMatchObject({ code: '8026', ruta: '4.20', proposal: 40_000, accounts: ['2893'], confirmed: null })
    expect(pension).toMatchObject({ code: '8022', ruta: '4.21', proposal: 24_000, accounts: ['7411'], confirmed: null })
    expect(pension.guidance).toContain('Du ska dock inte ta med den särskilda löneskatten')
    expect(confirmedFigureWarnings([loans, pension])).toEqual([
      'Punkt 4.20 Lån från aktieägare (fysisk person) vid räkenskapsårets utgång är inte bekräftad. Bokföringen ger 40000 kr (konto 2893). Bekräfta eller ändra beloppet under Uppgifter att bekräfta; SRU-filen lämnar punkten tom tills dess.',
      'Punkt 4.21 Pensionskostnader (som ingår i p. 3.8) är inte bekräftad. Bokföringen ger 24000 kr (konto 7411). Bekräfta eller ändra beloppet under Uppgifter att bekräfta; SRU-filen lämnar punkten tom tills dess.',
    ])
  })

  it('carries a confirmed or changed amount, also 0, and then warns no more', () => {
    for (const confirmed of [40_000, 25_000, 0]) {
      const result = figures({ '8026': confirmed, '8022': confirmed })
      expect(result.map((figure) => figure.confirmed)).toEqual([confirmed, confirmed])
      expect(confirmedFigureWarnings(result)).toEqual([])
    }
  })

  it('asks 4.20 only of a form with aktieägare', () => {
    expect(figures({}, false).map((figure) => figure.code)).toEqual(['8022'])
  })

  it('does not warn when the books give nothing to confirm', () => {
    const empty = ink2ConfirmedFigures({ incomeStatementRows: [], balanceRows: [], fieldValues: {}, hasShareholders: true })
    expect(confirmedFigureWarnings(empty)).toEqual([])
  })
})

describe('4.17 and 4.18 from the tax plans in the register', () => {
  const none: RealPropertyDeductions = { amount: 0, assets: [], withoutPlan: [] }
  function withProperty(buildings = none, landImprovements = none, fieldValues: Record<string, number> = {}) {
    return ink2ConfirmedFigures({
      incomeStatementRows: [],
      balanceRows: [],
      fieldValues,
      hasShareholders: true,
      realProperty: { buildings, landImprovements },
    })
  }

  it('proposes the deductions through the year end, first in ruta order, and names the plans', () => {
    const figures = withProperty({ amount: 140_000.4, assets: ['Kontorshus'], withoutPlan: [] }, { amount: 20_000, assets: ['Parkering', 'Väg'], withoutPlan: [] })
    expect(figures.map((figure) => figure.code)).toEqual(['8020', '8021', '8026', '8022'])
    expect(figures[0]).toMatchObject({ ruta: '4.17', proposal: 140_000, confirmed: null, withoutPlan: [] })
    expect(confirmedFigureSource(figures[0])).toBe('skatteplanen för Kontorshus')
    expect(confirmedFigureSource(figures[1])).toBe('skatteplanerna för Parkering och Väg')
    expect(confirmedFigureWarnings(figures)[0]).toBe(
      'Punkt 4.17 Årets begärda och tidigare års medgivna värdeminskningsavdrag som finns vid beskattningsårets utgång avseende byggnader är inte bekräftad. Bokföringen ger 140000 kr (skatteplanen för Kontorshus). Bekräfta eller ändra beloppet under Uppgifter att bekräfta; SRU-filen lämnar punkten tom tills dess.',
    )
  })

  it('says what a building without a plan leaves out, and warns even at 0', () => {
    const [figure] = withProperty({ amount: 0, assets: [], withoutPlan: ['Lagret'] })
    expect(figure).toMatchObject({ code: '8020', proposal: 0, withoutPlan: ['Lagret'] })
    expect(confirmedFigureWarnings([figure])).toEqual([
      'Punkt 4.17 Årets begärda och tidigare års medgivna värdeminskningsavdrag som finns vid beskattningsårets utgång avseende byggnader är inte bekräftad. Bokföringen ger 0 kr. Förslaget tar inte med Lagret, som saknar skatteplan i anläggningsregistret. Bekräfta eller ändra beloppet under Uppgifter att bekräfta; SRU-filen lämnar punkten tom tills dess.',
    ])
  })

  it('asks neither point without such assets, but keeps one the user has saved', () => {
    expect(withProperty().map((figure) => figure.code)).toEqual(['8026', '8022'])
    const [kept] = withProperty(none, none, { '8021': 15_000 })
    expect(kept).toMatchObject({ code: '8021', proposal: 0, confirmed: 15_000 })
  })
})

describe('1.16 Underlag för skattereduktion gåva (1581)', () => {
  // Skatteverket: "Den som lämnar Inkomstdeklaration 2 fyller i underlaget i
  // ruta 1.16." and "Underlaget förtrycks inte" (Skattereduktion för
  // juridisk person som ger gåvor).
  const figures = (fieldValues: Record<string, true | number>, hasGavaField: boolean) =>
    ink2ConfirmedFigures({ incomeStatementRows: [], balanceRows: [], fieldValues, hasShareholders: true, hasGavaField })

  it('is asked on the first page in the editions that have the field, entered, never proposed', () => {
    const gava = figures({}, true).find((f) => f.code === '1581')
    expect(gava).toMatchObject({ blankett: 'INK2', ruta: '1.16', proposal: null, confirmed: null })
    expect(gava?.guidance).toContain('värdet av gåvor som har betalats under kalenderåret')
    // Which gifts count and which declaration takes a calendar year's gifts, in Skatteverket's words.
    expect(gava?.guidance).toContain('minst 2 000 kronor')
    expect(gava?.guidance).toContain('efter utgången av det kalenderår som gåvan skänktes')
    expect(figures({}, false).some((f) => f.code === '1581')).toBe(false)
  })

  it('carries the amount the user saved, and asks nothing while none is saved', () => {
    expect(figures({ '1581': 12_000 }, true).find((f) => f.code === '1581')?.confirmed).toBe(12_000)
    expect(confirmedFigureWarnings(figures({}, true).filter((f) => f.code === '1581'))).toEqual([])
  })

  it('says how a year ending May to August 2026 claims it, and nothing for another year', () => {
    for (const end of ['2026-05-31', '2026-06-30', '2026-07-31', '2026-08-31']) {
      expect(gavaOvrigUpplysningWarning(end), end).toContain('övrig upplysning')
    }
    for (const end of ['2026-04-30', '2026-09-30', '2026-12-31', '2025-12-31']) {
      expect(gavaOvrigUpplysningWarning(end), end).toBeNull()
    }
  })

  it('names the underlag entered in the bokslut, which that return has no ruta for', () => {
    expect(gavaOvrigUpplysningWarning('2026-06-30', 10_000)).toContain('Underlaget som är sparat i bokslutet är 10000 kr')
    expect(gavaOvrigUpplysningWarning('2026-06-30')).not.toContain('sparat i bokslutet')
  })
})

describe('booksGiveAnother (what the page shows beside a confirmed 4.7 e or f)', () => {
  it('is true for one confirmed at another amount than the books give', () => {
    expect(booksGiveAnother({ confirmed: 45_000, proposal: 50_000, basis: 'x' })).toBe(true)
    expect(booksGiveAnother({ confirmed: 50_000, proposal: 50_000, basis: 'x' })).toBe(false)
    expect(booksGiveAnother({ confirmed: null, proposal: 50_000, basis: 'x' })).toBe(false)
  })

  it('is false for a figure that is not confirmed for certain bookings (4.20 and 4.21)', () => {
    expect(figures({ '8026': 1, '8022': 1 }).map(booksGiveAnother)).toEqual([false, false])
  })
})

describe('confirmFigurePatch (what the page sends)', () => {
  it('sends the basis with the amount for a figure that has one, and only the amount for the others', () => {
    expect(confirmFigurePatch({ code: '7658', basis: '50000/0/0' }, 45_000)).toEqual({
      field_values: { '7658': 45_000 },
      confirmed_against: { '7658': '50000/0/0' },
    })
    expect(confirmFigurePatch({ code: '8022' }, 24_000)).toEqual({ field_values: { '8022': 24_000 } })
  })
})

describe('confirmedFigureFiled (what the SRU file carries)', () => {
  it('files a confirmed figure that is not 0, and one on the first page only above 0', () => {
    expect(confirmedFigureFiled({ blankett: 'INK2S', confirmed: 12_000 })).toBe(true)
    expect(confirmedFigureFiled({ blankett: 'INK2S', confirmed: -3_000 })).toBe(true)
    expect(confirmedFigureFiled({ blankett: 'INK2S', confirmed: 0 })).toBe(false)
    expect(confirmedFigureFiled({ blankett: 'INK2S', confirmed: null })).toBe(false)
    expect(confirmedFigureFiled({ blankett: 'INK2', confirmed: 5_000 })).toBe(true)
    expect(confirmedFigureFiled({ blankett: 'INK2', confirmed: -5_000 })).toBe(false)
    expect(confirmedFigureFiled({ blankett: 'INK2', confirmed: null })).toBe(false)
  })
})
