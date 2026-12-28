import { describe, expect, it } from 'vitest'
import {
  articleLinePrice,
  articlePriceNotFilled,
  articlePriceOnCurrencyChange,
  linesHaveAmounts,
  savedPriceOrigin,
  type ArticlePickLine,
  type LinePriceOrigin,
} from '@/lib/articles/line-price'

const article = (price_excl_vat: number, currency = 'SEK') => ({ price_excl_vat, currency })
const line = (over: Partial<ArticlePickLine> = {}): ArticlePickLine => ({
  price: 0,
  currency: 'SEK',
  currencyChosen: false,
  otherLines: [],
  ...over,
})

describe('articleLinePrice', () => {
  it('gives the line the price of an article that has one, whatever the line held', () => {
    expect(articleLinePrice(article(850), line())).toEqual({ kind: 'price', price: 850, currency: 'SEK' })
    expect(articleLinePrice(article(850), line({ price: 1500 }))).toEqual({ kind: 'price', price: 850, currency: 'SEK' })
  })

  it('leaves the price on the line when the article has none', () => {
    expect(articleLinePrice(article(0), line({ price: 1500 }))).toEqual({ kind: 'keep' })
    expect(articleLinePrice(article(0), line({ price: -200 }))).toEqual({ kind: 'keep' })
    expect(articleLinePrice(article(0, 'EUR'), line({ price: 1500 }))).toEqual({ kind: 'keep' })
  })

  it('reads a price PostgREST hands over as text', () => {
    expect(articleLinePrice(article('850.50' as unknown as number), line({ price: 1500 }))).toMatchObject({ price: 850.5 })
    expect(articleLinePrice(article('0' as unknown as number), line({ price: 1500 }))).toEqual({ kind: 'keep' })
  })

  it('gives 0 to a line that has no price either', () => {
    for (const price of [0, null, undefined, Number.NaN]) {
      expect(articleLinePrice(article(0), line({ price }))).toEqual({ kind: 'price', price: 0, currency: 'SEK' })
    }
    expect(articleLinePrice(article(0, 'EUR'), line({ currencyChosen: true }))).toEqual({
      kind: 'price',
      price: 0,
      currency: 'SEK',
    })
  })

  it("never changes the document's currency for an article without a price", () => {
    expect(articleLinePrice(article(0, 'EUR'), line())).toEqual({ kind: 'price', price: 0, currency: 'SEK' })
  })

  it("changes the document's currency while nothing on it is an amount in its own", () => {
    const toEuro = { kind: 'price', price: 100, currency: 'EUR' }
    expect(articleLinePrice(article(100, 'EUR'), line())).toEqual(toEuro)
    expect(articleLinePrice(article(100, 'EUR'), line({ otherLines: [{ unit_price: 0 }] }))).toEqual(toEuro)
    expect(articleLinePrice(article(100, 'EUR'), line({ otherLines: [{ unit_price: Number.NaN }, undefined] }))).toEqual(toEuro)
  })

  it('never puts a price in another currency on a document that keeps its own', () => {
    const refused = { kind: 'other_currency' }
    expect(articleLinePrice(article(100, 'EUR'), line({ currencyChosen: true }))).toEqual(refused)
    expect(articleLinePrice(article(100, 'EUR'), line({ otherLines: [{ unit_price: 500 }] }))).toEqual(refused)
    expect(articleLinePrice(article(100, 'EUR'), line({ otherLines: [{ unit_price: -500 }] }))).toEqual(refused)
    expect(articleLinePrice(article(100), line({ currency: 'EUR', currencyChosen: true }))).toEqual(refused)
    // What the line held was the price of something else.
    expect(articleLinePrice(article(100, 'EUR'), line({ currencyChosen: true, price: 500 }))).toEqual(refused)
  })

  it('refuses a currency no document can be in', () => {
    expect(articleLinePrice(article(100, 'PLN'), line())).toEqual({ kind: 'other_currency' })
  })

  it('reads an article without a currency as kronor', () => {
    const old = { price_excl_vat: 100, currency: null }
    expect(articleLinePrice(old, line())).toMatchObject({ price: 100, currency: 'SEK' })
    expect(articleLinePrice(old, line({ currency: 'EUR', currencyChosen: true }))).toEqual({ kind: 'other_currency' })
  })
})

describe('linesHaveAmounts', () => {
  it('counts neither an empty price nor a 0, which is the same in every currency', () => {
    expect(linesHaveAmounts([undefined, {}, { unit_price: null }, { unit_price: Number.NaN }, { unit_price: 0 }])).toBe(false)
    expect(linesHaveAmounts([{ unit_price: 0 }, { unit_price: -500 }])).toBe(true)
  })
})

describe('articlePriceOnCurrencyChange', () => {
  const euro = article(100, 'EUR')
  const krona = article(500)
  const change = (price: number | null | undefined, from: string, to: string, origin?: LinePriceOrigin) => ({
    price, from, to, origin,
  })
  const typed = { typed: true }
  const saved = (unit_price: number | string) => savedPriceOrigin({ article_id: 'a1', unit_price }, 'SEK')

  it("empties the article's own price when the document leaves its currency", () => {
    expect(articlePriceOnCurrencyChange(euro, change(100, 'EUR', 'SEK'))).toBeNaN()
    expect(articlePriceOnCurrencyChange(krona, change(500, 'SEK', 'EUR'))).toBeNaN()
  })

  it('fills an empty price when the document comes to the currency of the article', () => {
    for (const price of [Number.NaN, null, undefined]) {
      expect(articlePriceOnCurrencyChange(euro, change(price, 'SEK', 'EUR'))).toBe(100)
      expect(articlePriceOnCurrencyChange(euro, change(price, 'SEK', 'EUR', typed))).toBe(100)
      expect(articlePriceOnCurrencyChange(euro, change(price, 'SEK', 'USD'))).toBeNull()
    }
  })

  it('leaves a typed price, also one that is the price of the article or the one it was saved with', () => {
    expect(articlePriceOnCurrencyChange(euro, change(90, 'EUR', 'SEK', typed))).toBeNull()
    expect(articlePriceOnCurrencyChange(euro, change(100, 'EUR', 'SEK', typed))).toBeNull()
    expect(articlePriceOnCurrencyChange(euro, change(1100, 'SEK', 'EUR', typed))).toBeNull()
    expect(articlePriceOnCurrencyChange(krona, change(450, 'SEK', 'EUR', { ...saved(450), typed: true }))).toBeNull()
    // Nobody but a person gave a line without an article its price: one saved so, and made an article since.
    const own = savedPriceOrigin({ article_id: null, unit_price: 500 }, 'SEK')
    expect(articlePriceOnCurrencyChange(krona, change(500, 'SEK', 'EUR', own))).toBeNull()
  })

  it('empties the price the line was saved with, though the article has a new price or is not in the list', () => {
    expect(articlePriceOnCurrencyChange(krona, change(450, 'SEK', 'EUR', saved(450)))).toBeNaN()
    expect(articlePriceOnCurrencyChange(undefined, change(450, 'SEK', 'EUR', saved(450)))).toBeNaN()
    // The document comes to the article's own currency: its price is filled in.
    expect(articlePriceOnCurrencyChange(euro, change(450, 'SEK', 'EUR', saved(450)))).toBe(100)
  })

  it('empties a price nobody typed under an article that has none: it is the one of the article before', () => {
    expect(articlePriceOnCurrencyChange(article(0), change(500, 'SEK', 'EUR'))).toBeNaN()
  })

  it('empties the price an article left on the line when it was taken off', () => {
    expect(articlePriceOnCurrencyChange(undefined, change(500, 'SEK', 'EUR'))).toBeNaN()
    expect(articlePriceOnCurrencyChange(undefined, change(Number.NaN, 'EUR', 'SEK'))).toBeNull()
    expect(articlePriceOnCurrencyChange(undefined, change(Number.NaN, 'EUR', 'SEK', saved(450)))).toBe(450)
  })

  it('gives a line back its own agreed price when the document returns to the currency it was saved in', () => {
    expect(articlePriceOnCurrencyChange(krona, change(Number.NaN, 'EUR', 'SEK', saved('450.00')))).toBe(450)
    expect(articlePriceOnCurrencyChange(euro, change(100, 'EUR', 'SEK', saved(450)))).toBe(450)
    expect(articlePriceOnCurrencyChange(krona, change(40, 'EUR', 'SEK', { ...saved(450), typed: true }))).toBeNull()
    // A new line with the same article, or one saved at another price.
    expect(articlePriceOnCurrencyChange(krona, change(Number.NaN, 'EUR', 'SEK'))).toBe(500)
    expect(articlePriceOnCurrencyChange(krona, change(Number.NaN, 'EUR', 'SEK', saved(400)))).toBe(400)
  })

  it('leaves a 0, a line saved without an article and an empty price there is nothing to fill with', () => {
    expect(articlePriceOnCurrencyChange(euro, change(0, 'SEK', 'EUR'))).toBeNull()
    expect(articlePriceOnCurrencyChange(krona, change(0, 'SEK', 'EUR', saved(0)))).toBeNull()
    const own = savedPriceOrigin({ article_id: null, unit_price: 100 }, 'EUR')
    expect(articlePriceOnCurrencyChange(undefined, change(100, 'EUR', 'SEK', own))).toBeNull()
    expect(articlePriceOnCurrencyChange(article(0, 'EUR'), change(Number.NaN, 'SEK', 'EUR'))).toBeNull()
    // Saved free of charge, emptied since: the 0 is never put back by itself.
    expect(articlePriceOnCurrencyChange(article(0), change(Number.NaN, 'EUR', 'SEK', saved(0)))).toBeNull()
    expect(articlePriceOnCurrencyChange(euro, change(100, 'EUR', 'EUR'))).toBeNull()
  })
})

describe('articlePriceNotFilled', () => {
  it("tells the article's own price while the line has none", () => {
    for (const price of [null, undefined, Number.NaN]) {
      expect(articlePriceNotFilled(article(100, 'EUR'), { price, currency: 'SEK' })).toEqual({ price: 100, currency: 'EUR' })
    }
  })

  it('says nothing once a price is typed, a 0 too, the currencies agree or the article has no price', () => {
    expect(articlePriceNotFilled(article(100, 'EUR'), { price: 1100, currency: 'SEK' })).toBeNull()
    expect(articlePriceNotFilled(article(100, 'EUR'), { price: 0, currency: 'SEK' })).toBeNull()
    expect(articlePriceNotFilled(article(100, 'EUR'), { price: null, currency: 'EUR' })).toBeNull()
    expect(articlePriceNotFilled(article(0, 'EUR'), { price: null, currency: 'SEK' })).toBeNull()
    expect(articlePriceNotFilled(undefined, { price: null, currency: 'SEK' })).toBeNull()
  })
})
