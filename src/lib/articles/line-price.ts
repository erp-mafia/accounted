import { CURRENCIES, type Article, type Currency } from '@/types'
import { articleCurrency } from '@/lib/articles/currency-scope'

type PricedArticle = Pick<Article, 'price_excl_vat'> & { currency?: string | null }

/** The line an article is picked on, and the document the line stands in. */
export interface ArticlePickLine {
  /** The price on the line now; null, undefined or NaN when it has none. */
  price: number | null | undefined
  /** The currency of the document, which every line's price is in. */
  currency: string
  /** Somebody chose the document's currency: a pick never changes it. */
  currencyChosen: boolean
  /** The document's other lines. */
  otherLines: ReadonlyArray<{ unit_price?: number | null } | undefined>
}

/** Whether a price field stands empty. A 0 is a price: the line costs nothing. */
function isEmptyPrice(price: number | null | undefined): price is null | undefined {
  return price == null || Number.isNaN(price)
}

export type ArticleLinePrice =
  /** The article has no price of its own: the line keeps the one it has. */
  | { kind: 'keep' }
  /** The line takes this price, in this currency: the document's own, or the one it changes to. */
  | { kind: 'price'; price: number; currency: string }
  /** Priced in another currency than the document stays in: the line's price is left empty. */
  | { kind: 'other_currency' }

/**
 * What an article does to the price of the line it is picked on. The one rule
 * every form with an article picker uses: the invoice editor, the recurring
 * invoice dialog and the kundorder form.
 *
 * An article without a price (0, the register's default) says nothing about
 * what the sale costs, so it never turns a price that already stands on the
 * line into 0; a line without a price takes the 0.
 *
 * An article's price is in the article's currency and is never converted. A
 * document has one currency for all its lines, so it takes the article's only
 * while nothing on it is an amount in its own: nobody chose the currency and
 * no other line has a price. Otherwise the article's number
 * would be read as the document's currency (100 EUR as 100 SEK, a wrong
 * invoice and wrong VAT), so the line's price is left empty for the person to
 * type, also when the line held the price of what it was before.
 */
export function articleLinePrice(article: PricedArticle, line: ArticlePickLine): ArticleLinePrice {
  const price = Number(article.price_excl_vat) || 0
  if (price === 0 && line.price) return { kind: 'keep' }
  // A 0 is the same in every currency, and no reason to change the document's.
  if (price === 0) return { kind: 'price', price, currency: line.currency }
  const own = articleCurrency(article)
  if (own === line.currency) return { kind: 'price', price, currency: own }
  const canSwitch =
    !line.currencyChosen &&
    CURRENCIES.includes(own as Currency) &&
    !line.otherLines.some((other) => Boolean(Number(other?.unit_price)))
  return canSwitch ? { kind: 'price', price, currency: own } : { kind: 'other_currency' }
}

/** A saved document as it was loaded: its currency, and its lines, whose prices are in it. */
export interface SavedArticlePrices {
  currency: string
  items?: ReadonlyArray<{ article_id?: string | null; unit_price?: number | string | null }> | null
}

/**
 * What the price of an article's line becomes when a person changes the
 * document's currency, or null when it stays as it is. The number still on
 * the line is an amount in the currency the document leaves when it is the
 * article's own price, or the price the line was saved with: the article may
 * have a new price since, or not be in the form's list. It is then emptied
 * (NaN, as an emptied field). An empty price is filled in when the document
 * comes to a currency there is a price in: back to the one it was saved in,
 * the price agreed there, else the article's own. The same article saved at
 * several prices is left empty: which one the line had is not known here. A
 * price somebody typed here stays, a 0 too.
 */
export function articlePriceOnCurrencyChange(
  article: PricedArticle | null | undefined,
  line: { articleId: string | null | undefined; price: number | null | undefined; from: string; to: string },
  saved?: SavedArticlePrices | null,
): number | null {
  if (!line.articleId || line.from === line.to || line.price === 0) return null
  const price = Number(article?.price_excl_vat) || 0
  const own = article && price !== 0 ? articleCurrency(article) : null
  const savedPrices = new Set(
    (saved?.items ?? []).filter((item) => item.article_id === line.articleId).map((item) => Number(item.unit_price)).filter(Boolean),
  )
  if (!isEmptyPrice(line.price)) {
    const isArticlePrice = own === line.from && line.price === price
    const isSavedPrice = saved?.currency === line.from && savedPrices.has(line.price)
    if (!isArticlePrice && !isSavedPrice) return null
  }
  if (saved?.currency === line.to && savedPrices.size > 0) {
    if (savedPrices.size === 1) return [...savedPrices][0]
  } else if (own === line.to) {
    return price
  }
  return isEmptyPrice(line.price) ? null : Number.NaN
}

/**
 * The article's own price, when it is why the line has none: the forms say it
 * beside the empty field. Read from the line as it stands, so it goes away
 * when a price is typed, another article is picked or the document's currency
 * becomes the article's.
 */
export function articlePriceNotFilled(
  article: PricedArticle | null | undefined,
  line: Pick<ArticlePickLine, 'price' | 'currency'>,
): { price: number; currency: string } | null {
  if (!article || !isEmptyPrice(line.price)) return null
  const price = Number(article.price_excl_vat) || 0
  const currency = articleCurrency(article)
  return price !== 0 && currency !== line.currency ? { price, currency } : null
}
