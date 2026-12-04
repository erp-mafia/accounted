/**
 * How an offert (quote) number is written: 'OF-' followed by the value, at
 * least three digits. generate_quote_number (migration 20260902222000) writes
 * it this way from company_settings.next_quote_number; the previews and the
 * settings check read and print it here. No I/O, safe for client code.
 */

export const QUOTE_NUMBER_PREFIX = 'OF-'

/** A quote number as generate_quote_number prints it. */
export function formatQuoteNumber(n: number): string {
  return `${QUOTE_NUMBER_PREFIX}${String(n).padStart(3, '0')}`
}

/**
 * The value an existing number holds in the OF- series, read the way
 * trg_invoices_number_value_unique reads it (OF-007 and OF-7 are both 7), or
 * null when the number is not in that series.
 */
export function quoteSeriesNumberOf(number: string | null | undefined): number | null {
  const raw = number?.trim()
  if (!raw || !raw.startsWith(QUOTE_NUMBER_PREFIX)) return null
  const digits = raw.slice(QUOTE_NUMBER_PREFIX.length)
  if (!/^\d+$/.test(digits)) return null
  const n = Number(digits)
  return Number.isSafeInteger(n) && n > 0 ? n : null
}
