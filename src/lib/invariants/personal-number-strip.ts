import { looksLikeSwedishPersonalNumber } from './personal-number-shape'

const PERSONAL_NUMBER_CANDIDATE_RE = /(?<!\d)(?:\d{6}|\d{8})[-+ ]?\d{4}(?!\d)/g
export const PERSONAL_NUMBER_PLACEHOLDER = '[personnummer]'

/**
 * Replace anything shaped like a Swedish personal identity number (10 or 12
 * digits, optional separator, a real month and day) in free text. Org
 * numbers (month 20 or higher) are left alone. Applied to every label and raw
 * payload the ledger stores from the collections provider, and to what a
 * register answered about a company: the sender leaves the numbers out, and
 * this is the ledger's own second line.
 */
export function stripPersonalNumbers(text: string): string {
  return text.replace(PERSONAL_NUMBER_CANDIDATE_RE, (match) =>
    looksLikeSwedishPersonalNumber(match) ? PERSONAL_NUMBER_PLACEHOLDER : match,
  )
}

/** stripPersonalNumbers over every string, and every whole number, in a JSON value. */
export function stripPersonalNumbersDeep<T>(value: T): T {
  if (typeof value === 'string') return stripPersonalNumbers(value) as T
  // A personnummer sent as a JSON number (ten or twelve digits) is still one.
  if (typeof value === 'number' && Number.isSafeInteger(value)) {
    const digits = String(value)
    return (stripPersonalNumbers(digits) === digits ? value : PERSONAL_NUMBER_PLACEHOLDER) as T
  }
  if (Array.isArray(value)) return value.map((v) => stripPersonalNumbersDeep(v)) as T
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = stripPersonalNumbersDeep(v)
    return out as T
  }
  return value
}
