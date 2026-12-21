import { describe, expect, it } from 'vitest'
import { cardEvidence, cardTokensIn, normaliseCardLast4, withoutCardToken } from '../card-token'

describe('cardTokensIn', () => {
  it('reads the bank\'s K-token and masked card numbers', () => {
    expect(cardTokensIn(['X CORP. PAID FEATURES K3667'])).toEqual(['3667'])
    expect(cardTokensIn(['SPOTIFY ****1234'])).toEqual(['1234'])
    expect(cardTokensIn(['SPOTIFY XXXX 1234'])).toEqual(['1234'])
    expect(cardTokensIn(['Kortköp', 'Kort 4321'])).toEqual(['4321'])
    expect(cardTokensIn(['kortnr: *5678'])).toEqual(['5678'])
  })

  it('reads the card a twenty-character text prints after the merchant padded to sixteen', () => {
    expect(cardTokensIn(['NORDIC CAFE     3667'])).toEqual(['3667'])
    expect(cardTokensIn(['FIFTEEN CHARS X 3667'])).toEqual(['3667'])
    // Not twenty characters, or no space before the four digits: no card.
    expect(cardTokensIn(['NORDIC CAFE    3667'])).toEqual([])
    expect(cardTokensIn(['NORDIC CAFE      3667'])).toEqual([])
    expect(cardTokensIn(['SIXTEENCHARSXXXX3667'])).toEqual([])
    expect(cardTokensIn(['NORDIC CAFE     36671'])).toEqual([])
  })

  it('reads no card from other digits: amounts, years, order numbers, words ending in K', () => {
    expect(cardTokensIn(['BETALNING 2026-10-05 3667'])).toEqual([])
    expect(cardTokensIn(['ORDER 12345678'])).toEqual([])
    expect(cardTokensIn(['BOK2026', 'K36670', 'PACK3667'])).toEqual([])
    expect(cardTokensIn([null, undefined, ''])).toEqual([])
  })

  it('names each card once', () => {
    expect(cardTokensIn(['K3667', 'X K3667 ****3667'])).toEqual(['3667'])
  })
})

describe('normaliseCardLast4', () => {
  it('takes four digits as printed, nothing else', () => {
    expect(normaliseCardLast4('3667')).toBe('3667')
    expect(normaliseCardLast4('•• 3667')).toBe('3667')
    expect(normaliseCardLast4('**** 3667')).toBe('3667')
    expect(normaliseCardLast4('36671')).toBeNull()
    expect(normaliseCardLast4('')).toBeNull()
    expect(normaliseCardLast4(3667)).toBeNull()
  })
})

describe('cardEvidence', () => {
  it('agrees, contradicts or says nothing', () => {
    expect(cardEvidence('3667', ['X CORP. K3667'])).toBe('agrees')
    expect(cardEvidence('1234', ['X CORP. K3667'])).toBe('contradicts')
    expect(cardEvidence('3667', ['X CORP.'])).toBe('none')
    expect(cardEvidence(null, ['X CORP. K3667'])).toBe('none')
    expect(cardEvidence('3667', ['K1234', 'K3667'])).toBe('agrees')
  })
})

describe('withoutCardToken', () => {
  it("drops the bank's K token and a masked number from a row's title", () => {
    expect(withoutCardToken('KONTORSBUTIKEN K4821')).toBe('KONTORSBUTIKEN')
    expect(withoutCardToken('Klarna*Resa K4821')).toBe('Klarna*Resa')
    expect(withoutCardToken('Kategorisera: Kontorsbutiken K4821')).toBe('Kategorisera: Kontorsbutiken')
    expect(withoutCardToken('X CORP ****4821')).toBe('X CORP')
  })

  it('keeps four digits that are no card, and a text that is the token alone', () => {
    expect(withoutCardToken('OKQ8 1234 STOCKHOLM')).toBe('OKQ8 1234 STOCKHOLM')
    expect(withoutCardToken('KAFFE K36')).toBe('KAFFE K36')
    expect(withoutCardToken('K4821')).toBe('K4821')
  })
})
