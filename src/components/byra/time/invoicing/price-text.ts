import type { DecimalMark } from '@/lib/money'
import { rowNumberText, rowNumberValue } from '@/lib/invoices/editor/row-number'
import { formatAmount } from '@/lib/utils'

/** The decimal mark a reader of this language types: "950,50", "950.50". */
const markOf = (locale: string): DecimalMark => (locale === 'en' ? '.' : ',')

/** A price or a number of hours as its field holds it, with no grouping, so it reads back as itself: "3600", "950,5". */
export const numberText = (value: number | null | undefined, locale: string): string => (value ? rowNumberText(value, markOf(locale)) : '')

/** What a field holds: null when it is empty, undefined when it is no number above zero. "3,600" is 3 600 to an English reader. */
export function typedNumber(text: string, locale: string): number | null | undefined {
  if (!text.trim()) return null
  const value = rowNumberValue(text, markOf(locale))
  return value > 0 ? value : undefined
}

/** A price in a sentence: "950", "3 600", "950,50". Whole kronor carry no öre. */
export const priceText = (price: number): string => formatAmount(price).replace(/,00$/, '')
