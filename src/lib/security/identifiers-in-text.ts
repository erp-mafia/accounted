/**
 * Every identifier a free text may carry, masked in place, for a text that
 * leaves the company's books for a model provider Accounted calls (the affär
 * context's our_model text, lib/operations/affar-context.ts). A line
 * description, a saved fact or a name can hold what the structured fields
 * already keep apart: "Hyra, betala till SE45 5000 ... OCR 4711000123".
 *
 * Masked, each with a placeholder naming what was there (no digits and no
 * '@' in them, so masking twice changes nothing):
 *   - personnummer and samordningsnummer, by their own rule
 *     (lib/salary/personnummer-format.ts maskPersonnummerInText: the birth
 *     date stays, the last four go);
 *   - e-mail addresses (the redaction primitives' pattern,
 *     lib/observability/redact.ts);
 *   - IBANs of any country, compact or in groups of four;
 *   - VAT numbers: a member state's prefix (or GB, XI, NO, CH) before a
 *     number of at least six digits;
 *   - card numbers in four groups of four;
 *   - organisationsnummer (six digits, a hyphen, four);
 *   - bankgiro (three or four digits, a hyphen, four; never a year span like
 *     2025-2026) and plusgiro (digits, a hyphen, one check digit);
 *   - phone numbers, Swedish or with a country code;
 *   - Swedish bank accounts: the clearing number (four digits, or Swedbank's
 *     five), a hyphen and the account's seven to ten digits;
 *   - any other run of nine or more digits, spaces allowed between them: an
 *     OCR, an account or a card number written without its grouping.
 * An amount, a date, a percentage, a short article number and an invoice
 * number of a year and a serial (2026-000123, 2026-0000123) stay.
 *
 * Pure and client-safe.
 */
import { EMAIL_PATTERN } from '@/lib/observability/redact'
import { maskPersonnummerInText } from '@/lib/salary/personnummer-format'

const VAT_PREFIXES = 'AT|BE|BG|CY|CZ|DE|DK|EE|EL|GR|ES|FI|FR|HR|HU|IE|IT|LT|LU|LV|MT|NL|PL|PT|RO|SE|SI|SK|XI|GB|NO|CH'

const MASKS: ReadonlyArray<[RegExp, string]> = [
  [EMAIL_PATTERN, '[e-postadress]'],
  // VAT number: a prefix, an optional space, then a number holding at least six digits (before the IBAN, which is longer).
  [new RegExp(String.raw`\b(?:${VAT_PREFIXES}) ?(?=[0-9A-Z]*\d{6})[0-9A-Z]{8,14}\b`, 'g'), '[momsnummer]'],
  // IBAN: two letters, two check digits, then 11 to 30 letters or digits, in groups of four or compact.
  [/\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){2,7}(?: ?[A-Z0-9]{1,4})?\b/g, '[IBAN]'],
  // Card number in four groups of four.
  [/\b\d{4}(?:[ -]\d{4}){3}\b/g, '[kortnummer]'],
  // Organisationsnummer (a 16 prefix allowed).
  [/\b(?:16)?\d{6}-\d{4}\b/g, '[organisationsnummer]'],
  // Bankgiro, never a span of years.
  [/\b(?!(?:19|20)\d{2}-(?:19|20)\d{2}\b)\d{3,4}-\d{4}\b/g, '[bankgiro]'],
  // Plusgiro: up to seven digits (or pairs) and a check digit after a hyphen.
  [/\b(?:\d{2,7}|\d{1,2}(?: \d{2}){1,3})-\d\b/g, '[plusgiro]'],
  // Phone numbers: a country code, or a Swedish number from its leading 0.
  // Never from the day of a date ("2026-11-03 2026-11-30"): a leading 0 after a digit, hyphen, slash or dot is no number's start.
  [/(?:\+\d{1,3}|(?<![\d\-/.])0\d{1,3})(?:[ -]?\d{2,4}){2,4}\b/g, '[telefonnummer]'],
  // Bank account: a clearing number, a hyphen and at least seven digits. Fewer are an invoice number (2026-000123),
  // and so are a year with a zero-filled serial (2026-0000123) and a number that something is joined on in front of.
  [/(?<![\w+\-/.])(?!(?:19|20)\d{2}-0)(?:[1-9]\d{3}|8\d{4})-\d{7,10}\b/g, '[nummer]'],
  // Any other long run of digits: an OCR, an account or a card number.
  [/\b\d(?: ?\d){8,}\b/g, '[nummer]'],
]

/** The text with every identifier in it masked (see the top). */
export function maskIdentifiersInText(text: string): string {
  let out = maskPersonnummerInText(text)
  for (const [pattern, placeholder] of MASKS) out = out.replace(pattern, placeholder)
  return out
}
