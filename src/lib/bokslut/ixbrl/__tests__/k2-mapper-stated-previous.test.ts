/**
 * A comparison column the person stated (statedPrevious): the stated posts
 * print instead of the books', every sum follows them, and the books' own
 * checks of the comparison year are not made on it.
 */
import { describe, expect, it } from 'vitest'
import { mapTrialBalancesToK2, type TrialBalancePair } from '../k2-mapper'
import { CURRENT, PREVIOUS } from './fixtures'

/** The comparison year with 2099 booked 5 000 kr above what its income statement gives. */
const PREVIOUS_OFF: TrialBalancePair = {
  preClosing: PREVIOUS.preClosing,
  full: PREVIOUS.full.map((row) => {
    if (row.account_number === '2099') return { ...row, closing_credit: 45_000 }
    if (row.account_number === '1930') return { ...row, closing_debit: 190_000 }
    return row
  }),
}

describe('mapTrialBalancesToK2 with stated comparison figures', () => {
  it('prints the stated figures and computes every sum from them', () => {
    const books = mapTrialBalancesToK2(CURRENT, PREVIOUS)
    const stated = mapTrialBalancesToK2(CURRENT, PREVIOUS, {
      statedPrevious: { Nettoomsattning: 520_000, OvrigaExternaKostnader: 90_000, AretsResultatEgetKapital: 50_000, KassaBankExklRedovisningsmedel: 195_000 },
    })

    expect(stated.rr['Nettoomsattning']).toEqual({ current: 1_000_000, previous: 520_000 })
    expect(stated.rr['OvrigaExternaKostnader']).toEqual({ current: 100_000, previous: 90_000 })
    expect(stated.br['AretsResultatEgetKapital']).toEqual({ current: 120_000, previous: 50_000 })
    expect(stated.totals.aretsResultat.previous).toBe((books.totals.aretsResultat.previous ?? 0) + 20_000 - 10_000)
    expect(stated.totals.tillgangar.previous).toBe((books.totals.tillgangar.previous ?? 0) + 10_000)
    expect(stated.totals.egetKapitalSkulder.previous).toBe((books.totals.egetKapitalSkulder.previous ?? 0) + 10_000)
    // This year is the books' as before.
    expect(stated.totals.aretsResultat.current).toBe(books.totals.aretsResultat.current)
    expect(stated.totals.tillgangar.current).toBe(books.totals.tillgangar.current)
    expect(stated.previousStated).toEqual([
      'Nettoomsattning',
      'OvrigaExternaKostnader',
      'KassaBankExklRedovisningsmedel',
      'AretsResultatEgetKapital',
    ])
  })

  it('keeps the books when nothing is stated, and says nothing is', () => {
    const books = mapTrialBalancesToK2(CURRENT, PREVIOUS)
    const empty = mapTrialBalancesToK2(CURRENT, PREVIOUS, { statedPrevious: {} })
    expect(empty).toEqual(books)
    expect(empty.previousStated).toBeUndefined()
  })

  it('leaves out a concept that is no post of the report, and a stated column without a comparison year', () => {
    const books = mapTrialBalancesToK2(CURRENT, PREVIOUS)
    const unknown = mapTrialBalancesToK2(CURRENT, PREVIOUS, { statedPrevious: { NotAConcept: 1 } })
    expect(unknown).toEqual(books)

    const firstYear = mapTrialBalancesToK2(CURRENT, null, { statedPrevious: { Nettoomsattning: 1 } })
    expect(firstYear.rr['Nettoomsattning'].previous).toBeNull()
    expect(firstYear.previousStated).toBeUndefined()
  })

  it("drops the books' warning about the comparison year when the column is stated", () => {
    const books = mapTrialBalancesToK2(CURRENT, PREVIOUS_OFF)
    expect(books.warnings.some((warning) => warning.startsWith('Jämförelseårets resultat'))).toBe(true)

    const stated = mapTrialBalancesToK2(CURRENT, PREVIOUS_OFF, { statedPrevious: { AretsResultatEgetKapital: 40_000 } })
    expect(stated.warnings.some((warning) => warning.startsWith('Jämförelseårets resultat'))).toBe(false)
    expect(stated.totals.aretsResultat.previous).toBe(stated.br['AretsResultatEgetKapital'].previous)
  })
})
