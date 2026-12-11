/** One member state's VAT numbers: what follows the country code. */
export interface VatNumberFormat {
  pattern: RegExp
  /** The pattern in words, for a message that says how a number should look. */
  sv: string
  en: string
}

/** That many digits and nothing else: what most member states' numbers are. */
const digits = (count: number): VatNumberFormat => ({
  pattern: new RegExp(`^\\d{${count}}$`),
  sv: `${count} siffror`,
  en: `${count} digits`,
})

/**
 * EU VAT numbers: the national part each member state's number has, by its
 * VIES prefix (Greece is EL).
 *
 * One table for the VIES pre-check (lib/vat/vies-client.ts), for the readers
 * that take a seller's VAT number and country off a document
 * (lib/vat/seller-country.ts, lib/documents/reading/assemble.ts, the inbox
 * extraction) and for the buyers in the periodisk sammanställning
 * (lib/reports/periodisk-sammanstallning.ts), which it can keep from being
 * filed. So it is the published form and no more, never the check digits
 * (VIES: "The European Commission cannot divulge these algorithms"):
 *   - the Commission's table, VIES FAQ question 11: a Belgian number opens
 *     with 0 or 1, an Irish one may have a letter, + or * second, and a
 *     Spanish one's first and last characters "may not both be numeric";
 *   - Skatteverket's, "Momsregistreringsnummer (VAT-nummer) i EU-länderna":
 *     a Dutch number is 999999999B99, which the Commission gives as 12
 *     characters, and a French one has no I or O.
 * A Swedish VAT number is SE followed by twelve digits, the
 * organisationsnummer and 01 (ML 17 kap. 24 § p. 3; Peppol SE-R-001).
 */
export const VAT_NUMBER_FORMATS: Readonly<Record<string, VatNumberFormat>> = {
  AT: { pattern: /^U\d{8}$/, sv: 'U och 8 siffror', en: 'U and 8 digits' },
  BE: { pattern: /^[01]\d{9}$/, sv: '10 siffror, den första 0 eller 1', en: '10 digits, the first 0 or 1' },
  BG: { pattern: /^\d{9,10}$/, sv: '9 eller 10 siffror', en: '9 or 10 digits' },
  CY: { pattern: /^\d{8}[A-Z]$/, sv: '8 siffror och en bokstav', en: '8 digits and a letter' },
  CZ: { pattern: /^\d{8,10}$/, sv: '8, 9 eller 10 siffror', en: '8, 9 or 10 digits' },
  DE: digits(9),
  DK: digits(8),
  EE: digits(9),
  EL: digits(9),
  ES: {
    pattern: /^(?:[A-Z]\d{7}[A-Z0-9]|\d{8}[A-Z])$/,
    sv: '9 tecken: en bokstav först, sist eller både och, och siffror däremellan',
    en: '9 characters: a letter first, last or both, and digits between',
  },
  FI: digits(8),
  FR: {
    pattern: /^[0-9A-HJ-NP-Z]{2}\d{9}$/,
    sv: '2 tecken (inte I eller O) och 9 siffror',
    en: '2 characters (not I or O) and 9 digits',
  },
  HR: digits(11),
  HU: digits(8),
  IE: {
    pattern: /^(?:\d[0-9A-Z+*]\d{5}[A-Z]|\d{7}[A-Z]{2})$/,
    sv: '8 eller 9 tecken, det sista en bokstav',
    en: '8 or 9 characters, the last a letter',
  },
  IT: digits(11),
  LT: { pattern: /^(?:\d{9}|\d{12})$/, sv: '9 eller 12 siffror', en: '9 or 12 digits' },
  LU: digits(8),
  LV: digits(11),
  MT: digits(8),
  NL: { pattern: /^\d{9}B\d{2}$/, sv: '9 siffror, B och 2 siffror', en: '9 digits, B and 2 digits' },
  PL: digits(10),
  PT: digits(9),
  RO: { pattern: /^\d{2,10}$/, sv: '2 till 10 siffror', en: '2 to 10 digits' },
  SE: digits(12),
  SI: digits(8),
  SK: digits(10),
}

/**
 * Letters and digits only, upper case, with a prefix printed twice written
 * once: "SE 5560-1257 9001" and "SESE556012579001" are "SE556012579001".
 */
export function compactVatNumber(value: string): string {
  const compact = value.replace(/[\s.\-]/g, '').toUpperCase()
  return compact.replace(/^([A-Z]{2})\1(?=\d)/, '$1')
}

/**
 * True when the value starts with an EU member state's prefix but what
 * follows is not that state's VAT number (crm#1411): "SESL000D" is a
 * supplier's internal VAT-code label printed beside its tax line, and
 * "SE5566778899" an organisationsnummer with SE in front. Such a value names
 * no VAT registration and no country, so a reader neither shows it as the
 * seller's VAT number nor takes the seller's country from it. A prefix with
 * no format here (XI, a state outside the EU) is not judged.
 */
export function isMalformedEuVatNumber(value: string | null | undefined): boolean {
  if (!value) return false
  const compact = compactVatNumber(value)
  const prefix = compact.slice(0, 2)
  const pattern = VAT_NUMBER_FORMATS[prefix === 'GR' ? 'EL' : prefix]?.pattern
  if (!pattern) return false
  return !pattern.test(compact.slice(2))
}
