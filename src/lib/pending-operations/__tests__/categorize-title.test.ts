import { describe, expect, it } from 'vitest'
import { categorizeTitleShown } from '../categorize-title'

describe('categorizeTitleShown', () => {
  it('drops the raw amount and currency a categorisation title ends with', () => {
    expect(categorizeTitleShown('Kategorisera: Systembolaget K3667 -2255.4 SEK')).toBe('Kategorisera: Systembolaget K3667')
    expect(categorizeTitleShown('Categorize: Molntjänst Inc -12.5 EUR')).toBe('Categorize: Molntjänst Inc')
    expect(categorizeTitleShown('Kategorisera: Kiosken -45 null')).toBe('Kategorisera: Kiosken')
  })

  it('keeps a title that does not end with one, and numbers inside the name', () => {
    expect(categorizeTitleShown('Kategorisera: Butik 1234 Centrum')).toBe('Kategorisera: Butik 1234 Centrum')
    expect(categorizeTitleShown('Kategorisera: Butik 1234 Centrum -59 SEK')).toBe('Kategorisera: Butik 1234 Centrum')
  })
})
