import { parseDecimalInputByLanguage, type DecimalMark } from '@/lib/money'

/**
 * An invoice row's Antal and À-pris as typed text (the invoice editor's row
 * cells). They were number fields, which Chrome reads by the browser's own
 * language: in an English Chrome a price typed as "100,50" became 10050. The
 * text is read by the app's language, by the rule the verifikat rows read
 * theirs by (parseDecimalInputByLanguage), and as written: a quantity or an
 * à-pris keeps every decimal typed, as the number field kept it.
 *
 * Pure: the editor renders what these return.
 */

/**
 * The row's form value for what was typed: the number, or NaN for an empty
 * field or text that is not one number, which is what the number field
 * handed the form (react-hook-form's valueAsNumber), so the schema, the
 * next-step hint and the row total treat it as they did.
 */
export function rowNumberValue(text: string, decimal: DecimalMark): number {
  return parseDecimalInputByLanguage(text, decimal) ?? NaN
}

/**
 * What the field shows for the row's value while nobody is typing in it (a
 * figure set by an article, a copy, a price including VAT, or one typed and
 * left): its own digits, unrounded and ungrouped, with the language's
 * decimal mark, so rowNumberValue reads it back as the same number. Empty
 * when the row holds no number.
 */
export function rowNumberText(value: number | null | undefined, decimal: DecimalMark): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return ''
  const text = String(value)
  return decimal === ',' ? text.replace('.', ',') : text
}
