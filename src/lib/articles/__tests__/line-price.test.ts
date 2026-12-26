import { describe, expect, it } from 'vitest'
import { articleLinePrice, articlePriceNotFilled, articlePriceOnCurrencyChange, type ArticlePickLine } from '@/lib/articles/line-price'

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

describe('articlePriceOnCurrencyChange', () => {
  const euro = article(100, 'EUR')
  const krona = article(500)
  const change = (price: number | null | undefined, from: string, to: string, articleId: string | null = 'a1') => ({ articleId, price, from, to })

  it("empties the article's own price when the document leaves its currency", () => {
    expect(articlePriceOnCurrencyChange(euro, change(100, 'EUR', 'SEK'))).toBeNaN()
    expect(articlePriceOnCurrencyChange(krona, change(500, 'SEK', 'EUR'))).toBeNaN()
  })

  it('fills an empty price when the document comes to the currency of the article', () => {
    for (const price of [Number.NaN, null, undefined]) {
      expect(articlePriceOnCurrencyChange(euro, change(price, 'SEK', 'EUR'))).toBe(100)
      expect(articlePriceOnCurrencyChange(euro, change(price, 'SEK', 'USD'))).toBeNull()
    }
  })

  it('empties the price the line was saved with, though the article has a new price or is not in the list', () => {
    const saved = { currency: 'SEK', items: [{ article_id: 'a1', unit_price: 450 }] }
    expect(articlePriceOnCurrencyChange(krona, change(450, 'SEK', 'EUR'), saved)).toBeNaN()
    expect(articlePriceOnCurrencyChange(undefined, change(450, 'SEK', 'EUR'), saved)).toBeNaN()
    // The document comes to the article's own currency: its price is filled in.
    expect(articlePriceOnCurrencyChange(euro, change(450, 'SEK', 'EUR'), saved)).toBe(100)
    // Typed since it was loaded, or no longer in the currency it was saved in.
    expect(articlePriceOnCurrencyChange(krona, change(40, 'SEK', 'EUR'), saved)).toBeNull()
    expect(articlePriceOnCurrencyChange(krona, change(450, 'EUR', 'USD'), saved)).toBeNull()
  })

  it('gives back the price agreed when the document returns to the currency it was saved in', () => {
    const saved = { currency: 'SEK', items: [{ article_id: 'a1', unit_price: '450.00' }] }
    expect(articlePriceOnCurrencyChange(krona, change(Number.NaN, 'EUR', 'SEK'), saved)).toBe(450)
    expect(articlePriceOnCurrencyChange(euro, change(100, 'EUR', 'SEK'), saved)).toBe(450)
    expect(articlePriceOnCurrencyChange(krona, change(40, 'EUR', 'SEK'), saved)).toBeNull()
    // Saved at two prices: the line's own is not known, so none is guessed.
    const twice = { currency: 'SEK', items: [...saved.items, { article_id: 'a1', unit_price: 400 }] }
    expect(articlePriceOnCurrencyChange(krona, change(Number.NaN, 'EUR', 'SEK'), twice)).toBeNull()
  })

  it('leaves a typed price, a 0 too, a line without an article and an article without a price', () => {
    expect(articlePriceOnCurrencyChange(euro, change(90, 'EUR', 'SEK'))).toBeNull()
    expect(articlePriceOnCurrencyChange(euro, change(1100, 'SEK', 'EUR'))).toBeNull()
    expect(articlePriceOnCurrencyChange(euro, change(0, 'SEK', 'EUR'))).toBeNull()
    expect(articlePriceOnCurrencyChange(undefined, change(100, 'EUR', 'SEK', null))).toBeNull()
    expect(articlePriceOnCurrencyChange(article(0, 'EUR'), change(Number.NaN, 'SEK', 'EUR'))).toBeNull()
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
