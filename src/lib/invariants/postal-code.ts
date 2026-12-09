/**
 * Swedish postnummer: five digits, optionally written "123 45".
 *
 * Why one rule: the collections activation form validates the address a
 * company gives, and INFO.SRU carries the submitter's postnummer, which
 * Skatteverket's field type Numeriskt_F requires as five digits ("Teknisk
 * information om filöverföring"). Both read it here.
 */
export const POSTAL_CODE_RE = /^\d{3} ?\d{2}$/

export function isSwedishPostalCode(value: string): boolean {
  return POSTAL_CODE_RE.test(value.trim())
}
