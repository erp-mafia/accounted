/**
 * Normalize a Swedish payment reference (OCR / fakturanummer) for equality
 * comparison. Banks emit references with varying separators ("2026-0042",
 * "2026 0042", "2026/0042"); the OCR-spec equality is over the digits only.
 * Returns "" for nullish/empty so callers can short-circuit without
 * branching.
 */
export function normalizeOcrReference(value: string | null | undefined): string {
  if (!value) return ''
  return value.replace(/\D/g, '')
}

/**
 * `reference` as descriptionMentionsReference finds it in a text, written as a
 * regular expression that JavaScript and Postgres (`imatch`) read alike, so a
 * search in the database finds the texts the comparison accepts and no others.
 * Null when it is too short to look for.
 */
export function referencePattern(reference: string | number): string | null {
  const needle = String(reference).replace(/\s+/g, '')
  if (needle.length < 2) return null
  const spaced = [...needle].map((ch) => ch.replace(/[.*+?^${}()|[\]\\/-]/g, '\\$&')).join('\\s*')
  return `(?<!\\d)${spaced}(?!\\d)`
}

/**
 * True when `reference` occurs in `description` as a whole number, never as
 * part of a longer digit run. Whitespace inside the reference does not count,
 * so an OCR string typed in groups ("1234 5678") still matches; whitespace next
 * to it does, so "Faktura 1234 2026-03-01" names 1234. That is what keeps
 * ankomstnummer 14 out of "Levbet Tele2 (1814)" and invoice 26 out of
 * "2026-05-11". The plain substring test this replaces linked a Tele2 payment
 * to another supplier's invoice as a 99 % match (desk crm#64, 2026-09-16).
 */
export function descriptionMentionsReference(
  description: string | null | undefined,
  reference: string | number | null | undefined,
): boolean {
  if (!description || reference === null || reference === undefined) return false
  const needle = String(reference).replace(/\s+/g, '').toLowerCase()
  // The cheap no first: a matcher asks this for every invoice of a pool.
  if (!description.replace(/\s+/g, '').toLowerCase().includes(needle)) return false
  const pattern = referencePattern(reference)
  return pattern !== null && new RegExp(pattern, 'i').test(description)
}

/**
 * What stands where there is no reference. BIS Billing 3 says to write NA as
 * the order number of an invoice that has a sales order reference but no
 * purchase order reference. Here it is none in the buyer's reference as well,
 * however it is spelled, and so are a lone hyphen or zero, None and null.
 */
const NO_REFERENCE = /^(n[\s./\\-]*a\.?|0+|none|null|[^\p{L}\p{N}]+)$/iu

/** The order number, reference or article number a document states, trimmed. Null when it only says that there is none. */
export function statedReference(value: unknown): string | null {
  const reference = typeof value === 'string' ? value.trim() : ''
  return reference && !NO_REFERENCE.test(reference) ? reference : null
}
