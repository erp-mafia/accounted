import { describe, expect, it } from 'vitest'
import { NO_DIVIDEND_DISPOSITION_TEXT } from '../../disposition-text'
import { dispositionDraft, storedDispositionText } from '../disposition'

describe('dispositionDraft', () => {
  it('carries forward the sum less the dividend and writes the sentence for it', () => {
    const draft = dispositionDraft({ total: 350_510, dividend: 100_000, reportText: NO_DIVIDEND_DISPOSITION_TEXT })
    expect(draft.carriedForward).toBe(250_510)
    expect(draft.exceedsFreeEquity).toBe(false)
    expect(draft.ownText).toBe(false)
    // The amounts are grouped with the PDF's own space; compared as plain spaces.
    expect(draft.text.replace(/\s/g, ' ')).toBe(
      'Styrelsen föreslår att vinstmedlen disponeras så att 100 000 kr delas ut och 250 510 kr balanseras i ny räkning.',
    )
  })

  it('goes back to the no-dividend sentence when the dividend is taken away', () => {
    const withDividend = dispositionDraft({ total: 350_510, dividend: 100_000, reportText: NO_DIVIDEND_DISPOSITION_TEXT }).text
    const draft = dispositionDraft({ total: 350_510, dividend: 0, reportText: withDividend })
    expect(draft.text).toBe(NO_DIVIDEND_DISPOSITION_TEXT)
    expect(draft.carriedForward).toBe(350_510)
  })

  it('keeps the board\'s own text whatever the dividend', () => {
    const own = 'Styrelsen föreslår att 40 000 kr delas ut till aktieägarna och att resten balanseras.'
    const draft = dispositionDraft({ total: 350_510, dividend: 60_000, reportText: own })
    expect(draft.ownText).toBe(true)
    expect(draft.text).toBe(own)
  })

  it('says when the dividend is more than the fritt eget kapital, to the öre', () => {
    expect(dispositionDraft({ total: 1000, dividend: 1000.01, reportText: '' }).exceedsFreeEquity).toBe(true)
    expect(dispositionDraft({ total: 1000, dividend: 1000, reportText: '' }).exceedsFreeEquity).toBe(false)
    expect(dispositionDraft({ total: -5000, dividend: 0, reportText: '' }).exceedsFreeEquity).toBe(false)
  })

  it('rounds what is carried forward to the öre', () => {
    expect(dispositionDraft({ total: 0.3, dividend: 0.1, reportText: '' }).carriedForward).toBe(0.2)
  })
})

describe('storedDispositionText', () => {
  it('stores no text while it is a generated sentence or empty', () => {
    expect(storedDispositionText(NO_DIVIDEND_DISPOSITION_TEXT)).toBeNull()
    expect(
      storedDispositionText('Styrelsen föreslår att vinstmedlen disponeras så att 5 000 kr delas ut och 1 000 kr balanseras i ny räkning.'),
    ).toBeNull()
    expect(storedDispositionText('   ')).toBeNull()
  })

  it('stores the board\'s own words as written', () => {
    expect(storedDispositionText('Vinsten balanseras i ny räkning.\n')).toBe('Vinsten balanseras i ny räkning.\n')
  })
})
