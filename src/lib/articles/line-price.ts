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

/**
 * Whether any of the lines holds an amount in the document's currency, which
 * another currency would relabel. An empty price is none, and a 0 is the same
 * in every currency.
 */
export function linesHaveAmounts(lines: ArticlePickLine['otherLines']): boolean {
  return lines.some((line) => Boolean(Number(line?.unit_price)))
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
    !linesHaveAmounts(line.otherLines)
  return canSwitch ? { kind: 'price', price, currency: own } : { kind: 'other_currency' }
}

/**
 * Where the price on a line comes from, which the number does not say: a
 * person can type exactly what the article costs, and the same article can
 * stand on two lines at two prices. Each form keeps it for each of its lines;
 * a line without one has the price an article gave it, also once that article
 * is taken off it.
 */
export interface LinePriceOrigin {
  /** A person typed the price. */
  typed?: boolean
  /** The price the line was saved with and its currency, until an article is picked on it again. */
  saved?: { price: number | string | null | undefined; currency: string }
}

/** The origin of a line's price in a document that is opened. On a line without an article, a person typed it. */
export function savedPriceOrigin(
  line: { article_id?: string | null; unit_price?: number | string | null },
  currency: string,
): LinePriceOrigin {
  return line.article_id ? { saved: { price: line.unit_price, currency } } : { typed: true }
}

/**
 * What the price of a line becomes when the document's currency changes,
 * whoever changed it, or null when it stays as it is. A price somebody typed
 * stays, a 0 too. Any other number is an amount in the currency the document
 * leaves, also when the article that gave it is no longer on the line: the
 * line takes its price in the new one, the price it was saved with there or
 * else the article's own, and with neither it is emptied (NaN, as an emptied
 * field). An empty price is filled the same way.
 */
export function articlePriceOnCurrencyChange(
  article: PricedArticle | null | undefined,
  line: {
    price: number | null | undefined
    from: string
    to: string
    origin: LinePriceOrigin | undefined
  },
): number | null {
  if (line.from === line.to || line.price === 0) return null
  const isEmpty = isEmptyPrice(line.price)
  if (line.origin?.typed && !isEmpty) return null
  const saved = line.origin?.saved
  const savedPrice = Number(saved?.price) || 0
  if (saved?.currency === line.to && savedPrice !== 0) return savedPrice
  const price = Number(article?.price_excl_vat) || 0
  if (article && price !== 0 && articleCurrency(article) === line.to) return price
  return isEmpty ? null : Number.NaN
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
