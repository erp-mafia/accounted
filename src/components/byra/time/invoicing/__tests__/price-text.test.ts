import { describe, expect, it } from 'vitest'
import { numberText, priceText, typedNumber } from '../price-text'

describe('prices in the agreement and settings fields', () => {
  it.each(['sv', 'en'])('reads every price back as itself in %s', (locale) => {
    for (const price of [3600, 12500, 950.5, 1350, 0.75]) expect(typedNumber(numberText(price, locale), locale)).toBe(price)
  })

  it('reads a grouped price in the language of its reader', () => {
    expect(typedNumber('3,600', 'en')).toBe(3600)
    expect(typedNumber('3 600', 'sv')).toBe(3600)
    expect(typedNumber('950,50', 'sv')).toBe(950.5)
  })

  it('tells an empty field from one that holds no price', () => {
    expect(typedNumber('  ', 'sv')).toBeNull()
    for (const text of ['0', '-5', 'ett']) expect(typedNumber(text, 'sv')).toBeUndefined()
  })

  it('writes whole kronor without öre', () => {
    expect([priceText(950), priceText(950.5)]).toEqual(['950', '950,50'])
    expect(priceText(3600).replace(/\s/g, ' ')).toBe('3 600')
  })
})
