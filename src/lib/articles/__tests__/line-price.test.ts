import { describe, expect, it } from 'vitest'
import { articleLinePrice } from '@/lib/articles/line-price'

describe('articleLinePrice', () => {
  it('gives the line the price of an article that has one, whatever the line held', () => {
    expect(articleLinePrice({ price_excl_vat: 850 }, 0)).toBe(850)
    expect(articleLinePrice({ price_excl_vat: 850 }, 1500)).toBe(850)
  })

  it('leaves the price on the line when the article has none', () => {
    expect(articleLinePrice({ price_excl_vat: 0 }, 1500)).toBeNull()
    expect(articleLinePrice({ price_excl_vat: 0 }, -200)).toBeNull()
  })

  it('reads a price PostgREST hands over as text', () => {
    expect(articleLinePrice({ price_excl_vat: '850.50' as unknown as number }, 1500)).toBe(850.5)
    expect(articleLinePrice({ price_excl_vat: '0' as unknown as number }, 1500)).toBeNull()
  })

  it('gives 0 to a line that has no price either', () => {
    expect(articleLinePrice({ price_excl_vat: 0 }, 0)).toBe(0)
    expect(articleLinePrice({ price_excl_vat: 0 }, null)).toBe(0)
    expect(articleLinePrice({ price_excl_vat: 0 }, undefined)).toBe(0)
    expect(articleLinePrice({ price_excl_vat: 0 }, Number.NaN)).toBe(0)
  })
})
