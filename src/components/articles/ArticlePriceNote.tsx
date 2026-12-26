'use client'

import { useTranslations } from 'next-intl'
import { articlePriceNotFilled } from '@/lib/articles/line-price'
import { cn, formatCurrency } from '@/lib/utils'
import type { Article } from '@/types'

/**
 * Said beside a line's empty price field when the article picked on it is
 * priced in another currency than the document (lib/articles/line-price.ts).
 * Nothing otherwise, so every line can carry it. The field points at it with
 * aria-describedby.
 */
export function ArticlePriceNote({
  id,
  article,
  price,
  currency,
  className,
}: {
  id: string
  article: Pick<Article, 'price_excl_vat' | 'currency'> | undefined
  price: number | null | undefined
  currency: string
  className?: string
}) {
  const t = useTranslations('articles')
  const own = articlePriceNotFilled(article, { price, currency })
  if (!own) return null
  return (
    <p id={id} className={cn('text-xs text-muted-foreground', className)}>
      {t('line_price_other_currency', { price: formatCurrency(own.price, own.currency), currency })}
    </p>
  )
}
