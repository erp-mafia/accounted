import { describe, expect, it } from 'vitest'
import { mapTrialBalancesToK2 } from '@/lib/bokslut/ixbrl/k2-mapper'
import { CURRENT, PREVIOUS } from '@/lib/bokslut/ixbrl/__tests__/fixtures'
import { COMPARISON_FIGURE_LIMIT, comparisonFigureAmountIssue, parseComparisonFigureInput } from '../comparison-figure-amount'
import {
  comparisonFigureConcepts,
  comparisonFiguresState,
  mergeComparisonFigures,
  normalizeComparisonFigures,
  statedPreviousAmounts,
} from '../comparison-figures'

describe('comparisonFigureConcepts', () => {
  it('lists the posts of both statements in print order, never a sum', () => {
    const concepts = comparisonFigureConcepts('aktiebolag')
    expect(concepts[0]).toBe('Nettoomsattning')
    expect(concepts).toContain('OvrigaExternaKostnader')
    expect(concepts).toContain('KassaBankExklRedovisningsmedel')
    expect(concepts).toContain('Aktiekapital')
    expect(concepts).not.toContain('Tillgangar')
    expect(concepts).not.toContain('AretsResultat')
    expect(concepts.indexOf('Nettoomsattning')).toBeLessThan(concepts.indexOf('KassaBankExklRedovisningsmedel'))
    expect(new Set(concepts).size).toBe(concepts.length)
  })

  it("takes the förening's equity posts, not the aktiebolag's", () => {
    const forening = comparisonFigureConcepts('ekonomisk_forening')
    expect(forening).not.toContain('Aktiekapital')
    expect(forening).toContain('Nettoomsattning')
  })
})

describe('comparisonFigureAmountIssue', () => {
  it('takes whole kronor below the limit, negative too', () => {
    expect(comparisonFigureAmountIssue(0)).toBeNull()
    expect(comparisonFigureAmountIssue(-125_000)).toBeNull()
    expect(comparisonFigureAmountIssue(12.5)).toBe('Jämförelsetalen anges i hela kronor.')
    expect(comparisonFigureAmountIssue(COMPARISON_FIGURE_LIMIT)).toBe('Beloppet är för stort.')
  })
})

describe('parseComparisonFigureInput', () => {
  it('reads whole kronor as typed, and an empty field as the books again', () => {
    expect(parseComparisonFigureInput('')).toBeNull()
    expect(parseComparisonFigureInput('  ')).toBeNull()
    expect(parseComparisonFigureInput('12 500')).toBe(12_500)
    expect(parseComparisonFigureInput('-2 500')).toBe(-2_500)
    expect(parseComparisonFigureInput('0')).toBe(0)
  })

  it('refuses öre, also öre that round to a whole krona, and what is no amount', () => {
    expect(parseComparisonFigureInput('1,001')).toBeUndefined()
    expect(parseComparisonFigureInput('1.001')).toBeUndefined()
    expect(parseComparisonFigureInput('12,50')).toBeUndefined()
    expect(parseComparisonFigureInput('tolv')).toBeUndefined()
  })

  it('refuses öre too small for a number to hold, and keeps a fraction of zeros whole', () => {
    expect(parseComparisonFigureInput('1,00000000000000001')).toBeUndefined()
    expect(parseComparisonFigureInput('999 999 999 999,9999')).toBeUndefined()
    expect(parseComparisonFigureInput('0,000000000000000001')).toBeUndefined()
    expect(parseComparisonFigureInput(`0,${'0'.repeat(400)}1`)).toBeUndefined()
    expect(parseComparisonFigureInput('0,00')).toBe(0)
    expect(parseComparisonFigureInput('12 500,00')).toBe(12_500)
    expect(parseComparisonFigureInput('12 500,000000000000000000')).toBe(12_500)
  })
})

describe('normalizeComparisonFigures', () => {
  it("keeps the form's posts with an amount a figure can be", () => {
    expect(
      normalizeComparisonFigures(
        { Nettoomsattning: 520_000, OvrigaExternaKostnader: 12.5, NotAConcept: 1, Aktiekapital: '25000' },
        'aktiebolag',
      ),
    ).toEqual({ Nettoomsattning: 520_000 })
    expect(normalizeComparisonFigures(null, 'aktiebolag')).toEqual({})
    expect(normalizeComparisonFigures([1], 'aktiebolag')).toEqual({})
  })
})

describe('mergeComparisonFigures', () => {
  it('replaces a post sent, removes one sent as null, and clears all on null', () => {
    const stored = { Nettoomsattning: 520_000, Aktiekapital: 25_000 }
    expect(mergeComparisonFigures(stored, { Nettoomsattning: 530_000, Aktiekapital: null, Kundfordringar: 4_000 })).toEqual({
      Nettoomsattning: 530_000,
      Kundfordringar: 4_000,
    })
    expect(mergeComparisonFigures(stored, null)).toEqual({})
    expect(mergeComparisonFigures(undefined, { Nettoomsattning: 1 })).toEqual({ Nettoomsattning: 1 })
  })
})

describe('statedPreviousAmounts', () => {
  it('turns a cost post printed negative into the positive cost the mapper takes', () => {
    expect(
      statedPreviousAmounts({ Nettoomsattning: 520_000, OvrigaExternaKostnader: -90_000, Aktiekapital: 25_000 }, 'aktiebolag'),
    ).toEqual({ Nettoomsattning: 520_000, OvrigaExternaKostnader: 90_000, Aktiekapital: 25_000 })
  })
})

describe('comparisonFiguresState', () => {
  const books = mapTrialBalancesToK2(CURRENT, PREVIOUS)

  it('shows every post with the books in printed sign and what is stated', () => {
    const state = comparisonFiguresState({
      year: '2024',
      closed: true,
      legalForm: 'aktiebolag',
      books,
      stated: { OvrigaExternaKostnader: -90_000 },
    })
    expect(state.year).toBe('2024')
    expect(state.refused).toBeNull()
    expect(state.posts.map((post) => post.concept)).toEqual(comparisonFigureConcepts('aktiebolag'))
    expect(state.posts.find((post) => post.concept === 'Nettoomsattning')).toMatchObject({
      statement: 'income_statement',
      books: 500_000,
      stated: null,
    })
    expect(state.posts.find((post) => post.concept === 'OvrigaExternaKostnader')).toMatchObject({
      books: -80_000,
      stated: -90_000,
    })
    expect(state.posts.find((post) => post.concept === 'KassaBankExklRedovisningsmedel')).toMatchObject({
      statement: 'balance_sheet',
      books: 185_000,
    })
  })

  it('refuses new figures while the comparison year is open', () => {
    const state = comparisonFiguresState({ year: '2024', closed: false, legalForm: 'aktiebolag', books, stated: {} })
    expect(state.refused).toBe('comparison_year_open')
  })
})
