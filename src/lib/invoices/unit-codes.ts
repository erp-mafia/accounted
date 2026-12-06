/**
 * UN/ECE Recommendation 20 unit codes, both ways: the code an e-invoice sends
 * for each unit the editors suggest (lib/invoices/units.ts), and the unit a
 * code stands for when it arrives as data.
 *
 * A code arrives three ways: on a received e-invoice line, in a unit column of
 * an article register exported from another system, and as `unit` on a row
 * that such an article filled. Read back through unitFromCode, "DAY" is the
 * same "dag" the editor offers, so the PDF prints it in the document language
 * and the Peppol export sends it, instead of the raw code on the PDF and a
 * refused e-invoice.
 */

/**
 * The code for each unit the editors suggest. lib/invoices/__tests__/units.test.ts
 * pins the pairing: a unit offered in UNIT_SUGGESTIONS with no code here would
 * fail the Peppol export with UNIT_UNSUPPORTED. A unit the user typed
 * themselves can still be unmapped, which is what that validation issue is for.
 */
export const UNIT_CODES: Record<string, string> = {
  st: 'EA',
  tim: 'HUR',
  dag: 'DAY',
  'månad': 'MON',
  km: 'KMT',
  kg: 'KGM',
  m: 'MTR',
  kvm: 'MTK',
  'år': 'ANN',
  l: 'LTR',
  m3: 'MTQ',
  vecka: 'WEE',
}

const UNIT_BY_CODE: Readonly<Record<string, string>> = {
  ...Object.fromEntries(Object.entries(UNIT_CODES).map(([unit, code]) => [code, unit])),
  // The other codes a count arrives under: C62 "one" and H87 "piece".
  C62: 'st',
  H87: 'st',
  // Older codes for piece and kilometre, outside today's Rec 20 list (H87 and
  // KMT replaced them), that an exported article register can still carry.
  PCE: 'st',
  KTM: 'km',
}

// Own keys only: a unit typed as "constructor" or "toString" is not a code,
// and must not resolve to what every object inherits.
function ownValue(map: Readonly<Record<string, string>>, key: string): string | undefined {
  return Object.hasOwn(map, key) ? map[key] : undefined
}

/** The unit `code` stands for, or undefined when it is not a code read above. */
export function unitOfCode(code: string): string | undefined {
  return ownValue(UNIT_BY_CODE, code.trim())
}

/**
 * The unit a stored `unit` means: the unit its code stands for, else `unit`
 * as given. Codes are upper case, so only an exact upper-case code is read: a
 * typed "day" stays the English word the user wrote.
 */
export function unitFromCode(unit: string): string {
  return unitOfCode(unit) ?? unit
}

/** The code an e-invoice sends for `unit`, or undefined when it has none. */
export function unitCodeOf(unit: string): string | undefined {
  return ownValue(UNIT_CODES, unitFromCode(unit))
}
