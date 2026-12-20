import type { Article } from '@/types'

/**
 * The unit price an article gives the line it is picked on, or null when the
 * line keeps its own. An article without a price (0, the register's default)
 * says nothing about what the sale costs, so it never turns a price that
 * already stands on the line into 0; a line without a price takes the 0. The
 * one rule every form with an article picker uses: the invoice editor, the
 * recurring invoice dialog and the kundorder form.
 */
export function articleLinePrice(
  article: Pick<Article, 'price_excl_vat'>,
  currentPrice: number | null | undefined,
): number | null {
  const price = Number(article.price_excl_vat) || 0
  return price === 0 && currentPrice ? null : price
}
