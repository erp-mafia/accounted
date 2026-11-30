import { describe, expect, it } from 'vitest'
import { foldReason } from '../reason-fold'

const FOLD_OVER = 90

describe('foldReason', () => {
  it('shows a short reason whole, even of two sentences', () => {
    expect(foldReason('Samma konto som förra månaden. Moms 25 %.', FOLD_OVER)).toEqual({
      first: 'Samma konto som förra månaden. Moms 25 %.',
      rest: null,
    })
  })

  it('keeps the first sentence of a long reason in view and folds the rest', () => {
    const reason =
      'Leverantören har bokförts på 4010 de senaste tolv gångerna. Underlaget visar byggmaterial och 25 % moms på hela beloppet.'
    expect(foldReason(reason, FOLD_OVER)).toEqual({
      first: 'Leverantören har bokförts på 4010 de senaste tolv gångerna.',
      rest: 'Underlaget visar byggmaterial och 25 % moms på hela beloppet.',
    })
  })

  it('shows a long reason of one sentence whole', () => {
    const reason =
      'Leverantören har bokförts på 4010 de senaste tolv gångerna och underlaget visar byggmaterial med 25 % moms på hela beloppet'
    expect(foldReason(reason, FOLD_OVER)).toEqual({ first: reason, rest: null })
  })

  it('never cuts at an abbreviation', () => {
    const reason =
      'Kostnaden avser bl.a. verktyg och t.ex. skruv till kontoret enligt kvittot som bifogats bankraden i förra veckan. Momsen är 25 %.'
    expect(foldReason(reason, FOLD_OVER)).toEqual({
      first: 'Kostnaden avser bl.a. verktyg och t.ex. skruv till kontoret enligt kvittot som bifogats bankraden i förra veckan.',
      rest: 'Momsen är 25 %.',
    })
  })

  it('trims the reason', () => {
    expect(foldReason('  Kort skäl.  ', FOLD_OVER)).toEqual({ first: 'Kort skäl.', rest: null })
  })
})
