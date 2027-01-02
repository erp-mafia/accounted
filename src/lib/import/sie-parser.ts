/**
 * SIE File Parser
 *
 * Parses SIE (Standard Import Export) files, the Swedish standard format
 * for accounting data exchange. Supports SIE1-SIE4 formats.
 *
 * SIE4 is the most complete format with full transaction history.
 * SIE1 contains only year-end balances.
 *
 * Reference: https://sie.se/format/
 */

import { exceedsFiscalYearCap, monthsBetween } from '@/lib/bookkeeping/validate-period-duration'
import { isLedgerCurrency } from '@/lib/bookkeeping/currency-utils'
import { roundOre, sumOre } from '@/lib/money'
import { suggestVatTreatment } from '@/lib/vat/account-vat-treatment'
import { asBooked } from './sie-class9'
import {
  describeObjectBalancePlan,
  planObjectBalances,
  REGISTRY_NAME_MAX,
  SIE_DEFAULT_ACCUMULATING_DIMENSIONS,
} from './sie-object-balances'
import type {
  SIEType,
  SIEEncoding,
  SIEHeader,
  SIEAccount,
  SIEBalance,
  SIEObjectBalance,
  SIEPeriodBudget,
  SIEVoucher,
  SIETransactionLine,
  SIEDimension,
  SIEDimensionValue,
  ParsedSIEFile,
  ParseIssue,
  ParseIssueSeverity,
  ValidationResult,
} from './types'
import { todayIsoStockholm } from '@/lib/dates/iso'

// CP437 to UTF-8 mapping: full 0x80-0x9F range
// CP437 was the standard encoding for DOS/early Windows (used by SIE #FORMAT PC8)
const CP437_MAP: Record<number, string> = {
  // 0x80-0x8F
  0x80: 'Ç',  // Ç
  0x81: 'ü',  // ü
  0x82: 'é',  // é
  0x83: 'â',  // â
  0x84: 'ä',  // ä
  0x85: 'à',  // à
  0x86: 'å',  // å
  0x87: 'ç',  // ç
  0x88: 'ê',  // ê
  0x89: 'ë',  // ë
  0x8a: 'è',  // è
  0x8b: 'ï',  // ï
  0x8c: 'î',  // î
  0x8d: 'ì',  // ì
  0x8e: 'Ä',  // Ä
  0x8f: 'Å',  // Å
  // 0x90-0x9F
  0x90: 'É',  // É
  0x91: 'æ',  // æ
  0x92: 'Æ',  // Æ
  0x93: 'ô',  // ô
  0x94: 'ö',  // ö
  0x95: 'ò',  // ò
  0x96: 'û',  // û
  0x97: 'ù',  // ù
  0x98: 'ÿ',  // ÿ
  0x99: 'Ö',  // Ö
  0x9a: 'Ü',  // Ü
  0x9b: 'ø',  // ø (Norwegian)
  0x9c: '£',  // £
  0x9d: 'Ø',  // Ø (Norwegian)
  0x9e: '×',  // ×
  0x9f: 'ƒ',  // ƒ
}

// Windows-1252 bytes for Swedish characters (superset of ISO-8859-1)
// These bytes are NOT in the CP437 map, so they need separate detection.
const WIN1252_SWEDISH_BYTES = new Set([
  0xe5, // å
  0xe4, // ä
  0xf6, // ö
  0xc5, // Å
  0xc4, // Ä
  0xd6, // Ö
])

/**
 * Detect the encoding of a SIE file by looking for Swedish characters.
 *
 * Strategy:
 * 1. UTF-8 BOM → utf8
 * 2. `#FORMAT PC8` in raw bytes → cp437 (SIE standard header for CP437)
 * 3. Range-based discrimination: CP437 Swedish chars live in 0x80-0x9F,
 *    Windows-1252 Swedish chars live in 0xC0-0xFF. These ranges don't overlap,
 *    so presence in one range rules out the other.
 * 4. UTF-8 multi-byte sequences (0xC3 + continuation) are detected with proper
 *    skipping of continuation bytes to avoid false CP437 counts.
 *
 * Scans the entire buffer (not a sample): SIE files are capped at 50 MB and
 * Swedish characters often only appear deep in voucher descriptions, well past
 * any small header sample.
 */
export function detectEncoding(buffer: ArrayBuffer): SIEEncoding {
  const bytes = new Uint8Array(buffer)

  // Check for UTF-8 BOM
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return 'utf8'
  }

  // NOTE: #FORMAT PC8 is NOT used for encoding detection.
  // Almost all SIE files declare #FORMAT PC8 regardless of actual encoding
  // (Fortnox, Bokio, Dooer etc. export UTF-8 with #FORMAT PC8).
  // Instead, we detect encoding from actual byte patterns.

  let cp437Count = 0   // Swedish chars in 0x80-0x9F (CP437 range)
  let utf8Count = 0     // Valid UTF-8 multi-byte Swedish sequences
  let win1252Count = 0  // Swedish chars in 0xC0-0xFF (Win-1252 range)

  for (let i = 0; i < bytes.length; i++) {
    const byte = bytes[i]

    // Check for UTF-8 multi-byte sequences for Swedish chars FIRST
    // to avoid false CP437/Win-1252 counts from continuation bytes.
    // Ä = C3 84, Å = C3 85, Ö = C3 96, ä = C3 A4, å = C3 A5, ö = C3 B6, é = C3 A9
    if (byte === 0xc3 && i + 1 < bytes.length) {
      const nextByte = bytes[i + 1]
      if ([0x84, 0x85, 0x96, 0xa4, 0xa5, 0xb6, 0xa9].includes(nextByte)) {
        utf8Count++
        i++ // Skip continuation byte to avoid false CP437 count (e.g. 0x84 = ä in CP437)
        continue
      }
    }

    // Check for CP437 Swedish characters (0x80-0x9F range)
    if (CP437_MAP[byte]) {
      cp437Count++
    }

    // Check for Windows-1252 Swedish characters (0xC0-0xFF range)
    if (WIN1252_SWEDISH_BYTES.has(byte)) {
      win1252Count++
    }
  }

  if (utf8Count > cp437Count && utf8Count > win1252Count) return 'utf8'
  if (cp437Count > win1252Count) return 'cp437'
  if (win1252Count > 0) return 'windows1252'

  // Pure ASCII (no high bytes): UTF-8 is a superset of ASCII
  return 'utf8'
}

/**
 * Decode a buffer to string using the specified encoding.
 *
 * After decoding, validates the result for U+FFFD replacement characters
 * (which signal that the chosen encoding was wrong). When found, retries
 * with each alternate encoding and returns the first result without U+FFFD.
 * This guards against `detectEncoding` heuristic misses on files where
 * Swedish characters are rare or absent in the bytes the detector looked at.
 */
export function decodeBuffer(buffer: ArrayBuffer, encoding: SIEEncoding): string {
  const primary = decodeBufferRaw(buffer, encoding)
  if (!primary.includes('\uFFFD')) return primary

  // A U+FFFD inside a file that IS valid UTF-8 was written by the exporter:
  // the character was lost before the file reached us, and no decoding brings
  // it back. Retrying such a file as Windows-1252 turned each U+FFFD into its
  // three bytes, "ï¿½", and passed that off as a clean decode (a Wint export,
  // feedback seq 743529). Keep the honest replacement character instead;
  // validateSIEFile warns about it.
  if (encoding === 'utf8' && isValidUtf8(buffer)) return primary

  const alternates: SIEEncoding[] = (['utf8', 'windows1252', 'cp437'] as const).filter(
    (e) => e !== encoding
  )
  for (const alt of alternates) {
    const candidate = decodeBufferRaw(buffer, alt)
    if (!candidate.includes('\uFFFD')) return candidate
  }
  return primary
}

function isValidUtf8(buffer: ArrayBuffer): boolean {
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(buffer)
    return true
  } catch {
    // Not UTF-8: the caller tries the other encodings.
    return false
  }
}

function decodeBufferRaw(buffer: ArrayBuffer, encoding: SIEEncoding): string {
  if (encoding === 'utf8') {
    const decoder = new TextDecoder('utf-8')
    return decoder.decode(buffer)
  }

  if (encoding === 'windows1252') {
    const decoder = new TextDecoder('windows-1252')
    return decoder.decode(buffer)
  }

  // CP437 decoding
  const bytes = new Uint8Array(buffer)
  let result = ''

  for (let i = 0; i < bytes.length; i++) {
    const byte = bytes[i]

    if (CP437_MAP[byte]) {
      result += CP437_MAP[byte]
    } else if (byte < 128) {
      result += String.fromCharCode(byte)
    } else {
      // For other high bytes, try to preserve as-is
      result += String.fromCharCode(byte)
    }
  }

  return result
}

/**
 * Parse a date from SIE format (YYYYMMDD) into a Date object.
 * Used for voucher dates where Date arithmetic is needed.
 */
function parseSIEDate(dateStr: string): Date | null {
  if (!dateStr || dateStr.length !== 8) {
    return null
  }

  const year = parseInt(dateStr.substring(0, 4), 10)
  const month = parseInt(dateStr.substring(4, 6), 10) - 1
  const day = parseInt(dateStr.substring(6, 8), 10)

  if (isNaN(year) || isNaN(month) || isNaN(day)) {
    return null
  }

  const date = new Date(year, month, day)

  // Reject invalid dates that auto-roll (e.g. Feb 30 → Mar 2)
  if (date.getFullYear() !== year || date.getMonth() !== month || date.getDate() !== day) {
    return null
  }

  return date
}

/**
 * Parse a date from SIE format (YYYYMMDD) into an ISO date string "YYYY-MM-DD".
 * Used for fiscal year dates and generated dates to avoid timezone issues
 * during JSON serialization (Date objects shift when crossing UTC boundaries).
 */
function parseSIEDateString(dateStr: string): string | null {
  if (!dateStr || dateStr.length !== 8) {
    return null
  }

  const year = dateStr.substring(0, 4)
  const month = dateStr.substring(4, 6)
  const day = dateStr.substring(6, 8)

  const y = parseInt(year, 10)
  const m = parseInt(month, 10)
  const d = parseInt(day, 10)

  if (isNaN(y) || isNaN(m) || isNaN(d)) {
    return null
  }

  // Validate by round-tripping through Date (rejects Feb 30, etc.)
  const date = new Date(y, m - 1, d)
  if (date.getFullYear() !== y || date.getMonth() !== m - 1 || date.getDate() !== d) {
    return null
  }

  return `${year}-${month}-${day}`
}

/**
 * 29 February for a #RAR end of 28 February in a leap year; null for any other
 * end. A räkenskapsår ends on the last day of a month (BFL 3 kap. 1 §, twelve
 * calendar months; the import refuses any other end), but some source systems
 * write 28 February every year, and a verifikat dated the 29th then fell
 * outside the file's own year.
 */
function leapYearFebruaryEnd(end: string): string | null {
  if (!end.endsWith('-02-28')) return null
  const year = Number(end.slice(0, 4))
  const isLeapYear = new Date(Date.UTC(year, 1, 29)).getUTCMonth() === 1
  return isLeapYear ? `${year}-02-29` : null
}

/**
 * Parse a quoted string field from SIE
 * Handles: "value" or value
 *
 * Every field may be quoted, numbers and dates included (SIE 4C, 5.7), so every
 * field is read through this: compared or parsed raw, "1930" is another account
 * than 1930, and a year index in quotes is no year.
 */
function parseStringField(field: string): string {
  if (!field) return ''

  // Remove surrounding quotes if present
  if (field.startsWith('"') && field.endsWith('"')) {
    // `\"` is a literal quote and `\\` a literal backslash (what the export
    // in lib/reports/sie-export.ts writes).
    return field.slice(1, -1).replace(/\\(["\\])/g, '$1')
  }

  return field
}

/**
 * Parse a numeric field from SIE
 */
function parseNumberField(field: string): number {
  if (!field) return 0
  // Strip quotes and use dot as decimal separator
  const cleaned = parseStringField(field)
  return parseFloat(cleaned.replace(',', '.')) || 0
}

/**
 * Split a SIE line into fields, respecting quoted strings and braced object lists
 */
function splitSIELine(line: string): string[] {
  const fields: string[] = []
  let current = ''
  let inQuotes = false
  let braceDepth = 0
  let escaped = false

  for (let i = 0; i < line.length; i++) {
    const char = line[i]

    if (escaped) {
      current += char
      escaped = false
      continue
    }

    if (char === '\\') {
      escaped = true
      current += char
      continue
    }

    if (char === '"' && braceDepth === 0) {
      inQuotes = !inQuotes
      current += char
      continue
    }

    // Track brace depth for object lists like {1 "ProjectA"}
    if (char === '{' && !inQuotes) {
      braceDepth++
      current += char
      continue
    }

    if (char === '}' && !inQuotes) {
      braceDepth = Math.max(0, braceDepth - 1)
      current += char
      continue
    }

    // SIE 4 spec allows either space or tab as field separator (programs like
    // Bollbok export tab-separated lines). Quoted strings and brace-bounded
    // dimension lists preserve any interior whitespace via the guards above.
    if ((char === ' ' || char === '\t') && !inQuotes && braceDepth === 0) {
      if (current) {
        fields.push(current)
        current = ''
      }
      continue
    }

    current += char
  }

  if (current) {
    fields.push(current)
  }

  return fields
}

/**
 * Parse a #TRANS object list (`{1 "KS01" 6 "P001"}`) into an SIE dim
 * number → object code map. The list arrives as ONE field thanks to the
 * brace-aware splitter; the inner content is itself space-separated with
 * SIE quoting, so it re-runs through splitSIELine. Returns undefined for an
 * empty list ({}), malformed pairs are skipped with a warning issue.
 */
function parseObjectList(
  raw: string,
  issues: ParseIssue[],
  lineNum: number
): Record<string, string> | undefined {
  const inner = raw.replace(/^\{/, '').replace(/\}$/, '').trim()
  if (!inner) return undefined

  const parts = splitSIELine(inner)
  if (parts.length % 2 !== 0) {
    addIssue(issues, 'warning', lineNum, `Objektlista med udda antal fält ignoreras delvis: ${raw}`, 'TRANS')
  }

  const dims: Record<string, string> = {}
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const dimNoRaw = parseStringField(parts[i])
    const code = parseStringField(parts[i + 1]).trim()
    const dimNo = parseInt(dimNoRaw, 10)
    if (isNaN(dimNo) || dimNo < 1 || !code) {
      addIssue(issues, 'warning', lineNum, `Ogiltigt objektpar i objektlista: ${dimNoRaw} ${code}`, 'TRANS')
      continue
    }
    // Canonical numeric key ('01' → '1'): matches normalizeLineDimensions.
    dims[String(dimNo)] = code
  }
  return Object.keys(dims).length > 0 ? dims : undefined
}

/**
 * Add an issue to the issues list
 */
function addIssue(
  issues: ParseIssue[],
  severity: ParseIssueSeverity,
  line: number,
  message: string,
  tag?: string,
  details?: Pick<ParseIssue, 'code' | 'account' | 'yearIndex'>
): void {
  issues.push({ severity, line, message, tag, ...details })
}

/**
 * A #KONTO row that gives an account a second name. The number is the account
 * and the name its label, so the first name stands, as when several years'
 * files are merged: a program that writes out the whole BAS chart names 2087
 * twice, as BAS does (Bunden överkursfond, Insatsemission). Names that do not
 * give the same momskod are a real conflict, because the momskod proposed for
 * an account is read from its name. The account is marked, so that the mapping
 * step asks and the order of the rows does not decide which ruta it reaches.
 */
function addSecondName(issues: ParseIssue[], line: number, tag: string, account: SIEAccount, name: string): void {
  const first = suggestVatTreatment(account.number, account.name)
  const second = suggestVatTreatment(account.number, name)
  const differ = first?.treatment !== second?.treatment || first?.rate !== second?.rate
  if (differ) account.momskodInDoubt = true
  addIssue(
    issues,
    'warning',
    line,
    `Konto ${account.number} heter redan "${account.name}" i filen. Namnet "${name}" på den här raden används inte. ` +
      (differ
        ? 'Beloppen påverkas inte, men momsen kan bero på vilket namn som stämmer. Kontrollera kontots momskod.'
        : 'Beloppen påverkas inte.'),
    tag
  )
}

/**
 * A dimension's or an object's name as the registry can hold it. SIE sets no
 * length, the registry does (REGISTRY_NAME_MAX), and one longer name stopped
 * the whole import. The code is what the lines carry, so the name is cut and
 * the preview says so. Counted in characters, as the database counts.
 */
function registryName(issues: ParseIssue[], line: number, tag: string, what: string, name: string, max: number): string {
  const characters = [...name]
  if (characters.length <= max) return name
  const kept = characters.slice(0, max).join('')
  addIssue(
    issues,
    'warning',
    line,
    `Namnet på ${what} är ${characters.length} tecken långt, och högst ${max} får plats. Det kortas till "${kept}". ` +
      'Koden och beloppen påverkas inte.',
    tag
  )
  return kept
}

/**
 * 2^40 kr, about 1 100 miljarder. A number holds every öre up to 2^46 kr; the
 * room between is for sums, whose rounding errors add up row by row: with eight
 * such rows a side they stay below half an öre.
 */
const MAX_EXACT_AMOUNT = 2 ** 40

/** Keep preview tolerant without turning damaged financial records into zero. */
function parseAmountField(
  field: string | undefined,
  tag: string,
  issues: ParseIssue[],
  line: number,
  account: string,
  yearIndex?: number
): number | null {
  const cleaned = parseStringField(field ?? '').trim().replace(',', '.')
  // Preserve quoted values, comma decimals and the numeric forms already
  // accepted by the parser, but require the entire token and a finite value.
  const amount = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(cleaned) ? Number(cleaned) : NaN
  if (!Number.isFinite(amount)) {
    const message = cleaned ? `Ogiltigt belopp i #${tag}: raden hoppas över` : `Belopp saknas i #${tag}: raden hoppas över`
    addIssue(issues, 'warning', line, message, tag, { code: 'invalid_amount', account, yearIndex })
    return null
  }
  // SIE sets no upper limit (5.9), so the reader has its own: with larger
  // amounts, two sums one öre apart can be the same number, and debit and credit
  // that agree here differ in the database, which refuses the voucher at its own chunk.
  if (Math.abs(amount) >= MAX_EXACT_AMOUNT) {
    addIssue(issues, 'warning', line, `Beloppet i #${tag} är för stort för att bokföras på öret: raden hoppas över`, tag,
      { code: 'invalid_amount', account, yearIndex })
    return null
  }
  return amount
}

/**
 * Parse the fields of a #TRANS / #RTRANS / #BTRANS record (identical layout):
 *   #TAG accountNumber {objectList} amount [date] [description] [quantity] [signature]
 * Returns null (after reporting) when the amount is missing or invalid.
 */
function parseTransactionLine(
  fields: string[],
  tag: string,
  issues: ParseIssue[],
  lineNum: number
): SIETransactionLine | null {
  // Parse account and capture the object list (in braces)
  let fieldIndex = 1
  const account = parseStringField(fields[fieldIndex++])

  // Object list (single field thanks to brace-aware splitting):
  // dimension tags like {1 "KS01" 6 "P001"}. Parsed onto the line so
  // import is lossless (dimensions plan PR5).
  let objectListRaw: string | null = null
  if (fields[fieldIndex]?.startsWith('{')) {
    objectListRaw = fields[fieldIndex]
    fieldIndex++
  }

  const amount = parseAmountField(fields[fieldIndex++], tag, issues, lineNum, account)
  if (amount === null) return null

  const transLine: SIETransactionLine = {
    account,
    amount,
  }

  if (objectListRaw) {
    const dims = parseObjectList(objectListRaw, issues, lineNum)
    if (dims) {
      transLine.dimensions = dims
    }
  }

  // Optional fields
  if (fields[fieldIndex]) {
    transLine.date = parseSIEDate(parseStringField(fields[fieldIndex++])) || undefined
  }
  if (fields[fieldIndex]) {
    transLine.description = parseStringField(fields[fieldIndex++])
  }
  if (fields[fieldIndex]) {
    transLine.quantity = parseNumberField(fields[fieldIndex++])
  }
  if (fields[fieldIndex]) {
    transLine.signature = parseStringField(fields[fieldIndex++])
  }

  return transLine
}

/**
 * How a voucher is identified back to the source file: "A12".
 *
 * A SIE4I voucher carries no number (`numberOmitted`, parsed as a placeholder
 * 0) and often no series either, so the file's own order is the only handle a
 * reader has on it and `ordinal` (1-based, the voucher's position among the
 * file's #VER records) stands in: "#3", or "A#3" when only the number is
 * blank. The "#" keeps these apart from real series+number references, so the
 * result is unique per file either way. That uniqueness is load-bearing:
 * sourceId keys the import RPC payload, the skipped list and the
 * voucherNumberMapping audit trail, and every SIE4I voucher in a file would
 * otherwise share the single key "0".
 */
export function formatVoucherRef(
  voucher: Pick<SIEVoucher, 'series' | 'number' | 'numberText' | 'numberOmitted' | 'numberRepeated'>,
  ordinal: number
): string {
  const series = voucher.series.trim()
  if (voucher.numberOmitted) return `${series}#${ordinal}`
  // A repeated number names its source voucher and stays unique: "A762#909".
  const named = `${series}${voucher.numberText ?? voucher.number}`
  return voucher.numberRepeated ? `${named}#${ordinal}` : named
}

/** The largest number journal_entries.source_voucher_number holds. */
export const MAX_SOURCE_VOUCHER_NUMBER = 2_147_483_647

/** How many voucher numbers a preview warning names. */
const REPEATED_REFS_NAMED = 10

/**
 * Moves every #VER whose series and number an earlier #VER of the file
 * already used to the end of the file order, marked `numberRepeated`, and
 * returns their references ("A762").
 *
 * A Capego Bokslut export numbered two year-end vouchers with numbers the
 * year's own vouchers already had (crm#1653). journal_import_source_owned_idx
 * keeps (series, source number) unique per year, so the import wrote the file
 * up to the repeat and then failed the same chunk on every retry. A repeat is
 * therefore no source key (like numberOmitted: no source_voucher_number, no
 * held number), and as the last voucher of its series it takes the next free
 * number there, and no other voucher's number moves. Only vouchers
 * with a series: without one there is no source key to collide. The order of
 * a file without repeats is untouched.
 *
 * A number the books cannot hold (`numberText`) is no source key either. Where
 * the series rises through the file, its vouchers hold the numbers missing
 * between them, and 31A keeps its place only when it fits there as number 31.
 * Otherwise, and for a number that is not digits and a letter (2026-001), it
 * goes last as a repeat does: in place it would take the next voucher's number.
 * In a series out of order, and without a series, nothing is held and each
 * voucher takes the next number in file order. There it stays, as one of them.
 */
export function moveRepeatedVoucherNumbersLast(vouchers: SIEVoucher[]): string[] {
  const seen = new Set<string>()
  const last = new Map<string, number>()
  const outOfOrder = new Set<string>()
  const repeats = vouchers.map((voucher) => {
    const series = voucher.series.trim()
    if (voucher.numberOmitted || !series) return false
    const key = `${series}\n${voucher.numberText ?? voucher.number}`
    if (seen.has(key)) return true
    seen.add(key)
    if (voucher.numberText === undefined) {
      if (voucher.number <= (last.get(series) ?? -Infinity)) outOfOrder.add(series)
      last.set(series, voucher.number)
    }
    return false
  })

  // The next number of the same series that the books can hold, per voucher.
  const upcoming = new Map<string, number>()
  const next = new Array<number>(vouchers.length)
  for (let i = vouchers.length - 1; i >= 0; i--) {
    const voucher = vouchers[i]
    const series = voucher.series.trim()
    next[i] = upcoming.get(series) ?? MAX_SOURCE_VOUCHER_NUMBER + 1
    if (!repeats[i] && !voucher.numberOmitted && voucher.numberText === undefined) upcoming.set(series, voucher.number)
  }

  last.clear()
  const kept: SIEVoucher[] = []
  const again: SIEVoucher[] = []
  const unplaced: SIEVoucher[] = []
  vouchers.forEach((voucher, i) => {
    const series = voucher.series.trim()
    const numbered = !voucher.numberOmitted && series !== ''
    const fits = voucher.numberText === undefined || !numbered || outOfOrder.has(series) ||
      (/^\d+\p{L}$/u.test(voucher.numberText) && voucher.number > (last.get(series) ?? -Infinity) && voucher.number < next[i])
    if (repeats[i] || !fits) {
      ;(voucher.numberText === undefined ? again : unplaced).push({ ...voucher, numberRepeated: true })
      return
    }
    if (numbered) last.set(series, voucher.number)
    kept.push(voucher)
  })
  if (again.length + unplaced.length === 0) return []
  const twice = vouchers.filter((_, i) => repeats[i]).map((voucher) => `${voucher.series.trim()}${voucher.numberText ?? voucher.number}`)
  // In place, without spreading: a file can hold tens of thousands of vouchers.
  vouchers.length = 0
  for (const voucher of kept) vouchers.push(voucher)
  for (const voucher of again) vouchers.push(voucher)
  for (const voucher of unplaced) vouchers.push(voucher)
  return twice
}

/** The most numbers the writer holds empty before one voucher (write_sie_job_entries: numberGap.count, five digits). */
export const MAX_HELD_NUMBERS = 99_999

/** Whether the import books the voucher when all its accounts have a target (the skips of prepareSIEVouchers). */
function isBookable(voucher: SIEVoucher): boolean {
  const rows = voucher.lines.filter((line) => line.amount !== 0).map((line) => asBooked(line.amount))
  return rows.length > 1 && rows.some((row) => row !== 0) && Math.abs(sumOre(rows)) <= 1
}

export interface SIENumberJump {
  series: string
  /** The booked voucher before the jump, or the first of the series when none before it is booked. */
  from: number
  to: number
}

/**
 * The jumps between two vouchers of a series that are too wide to hold empty:
 * A12, then A900000. The writer refuses such a hold, which stopped the import
 * at that voucher's chunk with the chunks before it booked. The import leaves
 * that one hold out (prepareSIEVouchers) and the preview says so. A voucher
 * the import leaves out is held too, so it does not shorten a jump, first in
 * the series or between two. A series out of order holds no missing number and
 * has none.
 */
export function jumpsTooWideToHold(vouchers: readonly SIEVoucher[]): SIENumberJump[] {
  const last = new Map<string, number>()
  const first = new Map<string, number>()
  const booked = new Map<string, number>()
  const disordered = new Set<string>()
  const jumps: SIENumberJump[] = []
  for (const voucher of vouchers) {
    const series = voucher.series?.trim() ?? ''
    if (!series || voucher.numberOmitted || voucher.numberRepeated || !Number.isFinite(voucher.number)) continue
    if (voucher.number <= (last.get(series) ?? -Infinity)) disordered.add(series)
    last.set(series, voucher.number)
    if (!first.has(series)) first.set(series, voucher.number)
    if (!isBookable(voucher)) continue
    const after = booked.get(series)
    const from = after ?? first.get(series)!
    // With nothing booked before it, the first number of the series is held as well.
    const held = voucher.number - from - (after === undefined ? 0 : 1)
    if (held > MAX_HELD_NUMBERS) jumps.push({ series, from, to: voucher.number })
    booked.set(series, voucher.number)
  }
  return jumps.filter((jump) => !disordered.has(jump.series))
}

/**
 * Parse a SIE file content string
 */
export function parseSIEFile(content: string): ParsedSIEFile {
  const lines = content.split(/\r?\n/)
  const issues: ParseIssue[] = []

  // Initialize header with defaults
  // Per SIE spec: if #SIETYP is absent, assume type 1 (closing balances only)
  const header: SIEHeader = {
    sieType: 1,
    flagga: null,
    program: null,
    programVersion: null,
    generatedDate: null,
    format: null,
    companyName: null,
    orgNumber: null,
    address: null,
    fiscalYears: [],
    currency: 'SEK',
    kontoPlanType: null,
  }

  const accounts: SIEAccount[] = []
  const accountsByNumber = new Map<string, SIEAccount>()
  const openingBalances: SIEBalance[] = []
  const closingBalances: SIEBalance[] = []
  const resultBalances: SIEBalance[] = []
  const vouchers: SIEVoucher[] = []
  const dimensions: SIEDimension[] = []
  const dimensionValues: SIEDimensionValue[] = []
  const objectOpeningBalances: SIEObjectBalance[] = []
  const objectClosingBalances: SIEObjectBalance[] = []
  const periodBudgets: SIEPeriodBudget[] = []

  // Track current voucher being parsed (inside #VER { ... })
  let currentVoucher: SIEVoucher | null = null

  // SIE 4B: an #RTRANS row must be immediately followed by an identical
  // #TRANS row (the twin older readers use). Remembered here so the twin
  // can be verified; a missing twin is reported, since the final state is
  // built from #TRANS only and would silently lack that line.
  let pendingRtrans: { line: SIETransactionLine; lineNum: number } | null = null

  const reportMissingRtransTwin = (): void => {
    if (!pendingRtrans) return
    addIssue(
      issues,
      'warning',
      pendingRtrans.lineNum,
      `#RTRANS ${pendingRtrans.line.account} ${pendingRtrans.line.amount.toFixed(2)} följs inte av en identisk #TRANS-rad: rättelseraden ingår inte i verifikatets slutliga rader`,
      'RTRANS'
    )
    pendingRtrans = null
  }

  for (let i = 0; i < lines.length; i++) {
    const lineNum = i + 1
    const line = lines[i].trim()

    // Skip empty lines
    if (!line) continue

    // Handle voucher block end
    if (line === '}') {
      reportMissingRtransTwin()
      if (currentVoucher) {
        // Validate voucher balance
        const total = currentVoucher.lines.reduce((sum, l) => sum + l.amount, 0)
        if (Math.abs(total) > 0.01) {
          addIssue(
            issues,
            'error',
            lineNum,
            `Verifikation ${formatVoucherRef(currentVoucher, vouchers.length + 1)} balanserar inte (differens: ${total.toFixed(2)} kr)`,
            'VER'
          )
        }
        vouchers.push(currentVoucher)
        currentVoucher = null
      }
      continue
    }

    // Handle voucher block start
    if (line === '{') {
      continue
    }

    // Skip lines that don't start with #
    if (!line.startsWith('#')) {
      continue
    }

    // Parse the tag and fields
    const fields = splitSIELine(line)
    const tag = fields[0].substring(1).toUpperCase()

    if (pendingRtrans && tag !== 'TRANS') {
      reportMissingRtransTwin()
    }

    try {
      switch (tag) {
        case 'FLAGGA':
          header.flagga = parseInt(parseStringField(fields[1]), 10) || 0
          break

        case 'FORMAT':
          header.format = parseStringField(fields[1])
          break

        case 'SIETYP':
          header.sieType = parseInt(parseStringField(fields[1]), 10) as SIEType
          if (![1, 2, 3, 4].includes(header.sieType)) {
            addIssue(issues, 'warning', lineNum, `Okänd SIE-typ: ${parseStringField(fields[1])}. Filen tolkas som SIE4.`, tag)
            header.sieType = 4
          }
          break

        case 'PROGRAM':
          header.program = parseStringField(fields[1])
          header.programVersion = parseStringField(fields[2])
          break

        case 'GEN':
          if (fields[1]) {
            header.generatedDate = parseSIEDateString(parseStringField(fields[1]))
          }
          break

        case 'ORGNR':
          header.orgNumber = parseStringField(fields[1])
          break

        case 'FNAMN':
          header.companyName = parseStringField(fields[1])
          break

        case 'ADRESS':
          header.address = [fields[1], fields[2], fields[3], fields[4]]
            .filter(Boolean)
            .map(parseStringField)
            .join(', ')
          break

        case 'VALUTA':
          header.currency = parseStringField(fields[1]) || 'SEK'
          break

        case 'KPTYP':
          header.kontoPlanType = parseStringField(fields[1])
          break

        case 'RAR': {
          // #RAR yearIndex start end
          //
          // Validated for EVERY year index, not just 0: prior-year records
          // (#RAR -1, -2, ...) land in header.fiscalYears too, and a bogus
          // entry there used to pass through silently. Malformed records are
          // reported and skipped so fiscalYears never carries an entry the
          // rest of the pipeline cannot trust. The one exception is the
          // 18-month BFL 3 kap. cap: an over-long span is reported as a
          // warning but the entry is KEPT, because ensureFiscalPeriod refuses
          // the current year (#RAR 0) with a precise Swedish error that needs
          // the real dates, and dropping the record here would degrade that
          // message to "no fiscal year defined".
          const yearIndex = parseInt(parseStringField(fields[1]), 10)
          const start = parseSIEDateString(parseStringField(fields[2]))
          const statedEnd = parseSIEDateString(parseStringField(fields[3]))

          if (!Number.isInteger(yearIndex)) {
            addIssue(issues, 'warning', lineNum, `Ogiltigt årsindex i #RAR: "${fields[1] ?? ''}"`, tag)
            break
          }

          if (!start || !statedEnd) {
            addIssue(issues, 'warning', lineNum, 'Invalid fiscal year dates', tag)
            break
          }

          if (statedEnd < start) {
            addIssue(
              issues,
              'warning',
              lineNum,
              `Räkenskapsårets slutdatum (${statedEnd}) ligger före startdatumet (${start}) i #RAR ${yearIndex}`,
              tag
            )
            break
          }

          const end = leapYearFebruaryEnd(statedEnd) ?? statedEnd
          if (end !== statedEnd) {
            addIssue(
              issues,
              'warning',
              lineNum,
              `Räkenskapsåret i #RAR ${yearIndex} slutar ${statedEnd} i filen, men februari ${end.slice(0, 4)} har 29 dagar. ` +
                `Det läses som ${end}: ett räkenskapsår slutar på månadens sista dag (BFL 3 kap.).`,
              tag
            )
          }

          if (exceedsFiscalYearCap(start, end)) {
            addIssue(
              issues,
              'warning',
              lineNum,
              `Räkenskapsåret i #RAR ${yearIndex} (${start} till ${end}) omfattar ${monthsBetween(start, end)} månader: ett räkenskapsår får vara högst 18 månader (BFL 3 kap.)`,
              tag
            )
          }

          header.fiscalYears.push({ yearIndex, start, end })
          break
        }

        case 'KONTO': {
          // #KONTO number "name"
          const number = parseStringField(fields[1])
          const name = parseStringField(fields[2])

          if (number && name) {
            // A number named again is the same account, not another one.
            const named = accountsByNumber.get(number)
            if (!named) {
              const account: SIEAccount = { number, name }
              accounts.push(account)
              accountsByNumber.set(number, account)
            } else if (!named.name.trim()) {
              named.name = name
            } else if (name.trim() && name.trim() !== named.name.trim()) {
              addSecondName(issues, lineNum, tag, named, name)
            }
          } else {
            addIssue(issues, 'warning', lineNum, 'Invalid account definition', tag)
          }
          break
        }

        case 'SRU': {
          // #SRU accountNumber sruCode
          const accountNum = parseStringField(fields[1])
          const sruCode = parseStringField(fields[2])
          const account = accountsByNumber.get(accountNum)
          if (account && sruCode) {
            account.sruCode = sruCode
            ;(account.sruCodes ??= []).push(sruCode)
          }
          break
        }

        case 'KTYP': {
          // #KTYP accountNumber type
          // Bollbok 2025 writes the type unquoted (T), Bollbok 2026 writes it
          // quoted ("T"). parseStringField strips the quotes in both cases.
          const accountNum = parseStringField(fields[1])
          const accountType = parseStringField(fields[2])
          const account = accountsByNumber.get(accountNum)
          if (account) {
            account.accountType = accountType
          }
          break
        }

        case 'IB': {
          // #IB yearIndex accountNumber amount [quantity]
          const yearIndex = parseInt(parseStringField(fields[1]), 10)
          const account = parseStringField(fields[2])
          const amount = parseAmountField(fields[3], tag, issues, lineNum, account, yearIndex)
          if (amount === null) break
          const quantity = fields[4] ? parseNumberField(fields[4]) : undefined

          if (account) {
            openingBalances.push({ yearIndex, account, amount, quantity })
          }
          break
        }

        case 'UB': {
          // #UB yearIndex accountNumber amount [quantity]
          const yearIndex = parseInt(parseStringField(fields[1]), 10)
          const account = parseStringField(fields[2])
          const amount = parseAmountField(fields[3], tag, issues, lineNum, account, yearIndex)
          if (amount === null) break
          const quantity = fields[4] ? parseNumberField(fields[4]) : undefined

          if (account) {
            closingBalances.push({ yearIndex, account, amount, quantity })
          }
          break
        }

        case 'RES': {
          // #RES yearIndex accountNumber amount [quantity]
          const yearIndex = parseInt(parseStringField(fields[1]), 10)
          const account = parseStringField(fields[2])
          const amount = parseAmountField(fields[3], tag, issues, lineNum, account, yearIndex)
          if (amount === null) break
          const quantity = fields[4] ? parseNumberField(fields[4]) : undefined

          if (account) {
            resultBalances.push({ yearIndex, account, amount, quantity })
          }
          break
        }

        case 'OIB':
        case 'OUB': {
          // #OIB / #OUB yearIndex accountNumber {dimNo "code"} amount [quantity]
          // Opening/closing balance per object (SIE type 3, optional in 4E).
          // Parsed so the import can split the IB per project (issue #3313);
          // which dimensions carry into IB is decided there, not here.
          const yearIndex = parseInt(parseStringField(fields[1]), 10)
          const account = parseStringField(fields[2])
          const objectListRaw = fields[3]
          if (!Number.isInteger(yearIndex) || !account || !objectListRaw?.startsWith('{')) {
            addIssue(issues, 'warning', lineNum, `Ogiltig objektbalansrad (#${tag}): raden hoppas över`, tag)
            break
          }
          const amount = parseAmountField(fields[4], tag, issues, lineNum, account, yearIndex)
          if (amount === null) break
          const objects = parseObjectList(objectListRaw, issues, lineNum)
          const pairs = objects ? Object.entries(objects) : []
          if (pairs.length !== 1) {
            addIssue(
              issues,
              'warning',
              lineNum,
              `#${tag} ${account} ska ange exakt ett objekt ({dimension "kod"}): raden hoppas över`,
              tag
            )
            break
          }
          const [dimNo, code] = pairs[0]
          const row: SIEObjectBalance = { yearIndex, account, dimNo, code, amount }
          if (fields[5]) row.quantity = parseNumberField(fields[5])
          ;(tag === 'OIB' ? objectOpeningBalances : objectClosingBalances).push(row)
          break
        }

        case 'PBUDGET': {
          // #PBUDGET yearIndex period account {objects} amount [quantity]
          // The month's budgeted change (not cumulative), SIE sign. Kept apart
          // from the bookkeeping: only the budget import reads these rows.
          const yearIndex = parseInt(parseStringField(fields[1] ?? ''), 10)
          const period = parseStringField(fields[2] ?? '').trim()
          const account = parseStringField(fields[3] ?? '').trim()
          const periodMatch = /^(\d{4})(0[1-9]|1[0-2])$/.exec(period)
          if (!Number.isInteger(yearIndex) || !periodMatch || !account) {
            addIssue(issues, 'warning', lineNum, 'Ogiltig budgetrad (#PBUDGET): raden hoppas över', tag)
            break
          }
          // The object list is compulsory in the record ({} when empty);
          // a writer that leaves it out still gets its amount read.
          let fieldIndex = 4
          let dims: Record<string, string> | undefined
          if (fields[fieldIndex]?.startsWith('{')) {
            dims = parseObjectList(fields[fieldIndex], issues, lineNum)
            fieldIndex++
          }
          const amount = parseAmountField(fields[fieldIndex++], tag, issues, lineNum, account, yearIndex)
          if (amount === null) break
          const row: SIEPeriodBudget = {
            yearIndex,
            month: `${periodMatch[1]}-${periodMatch[2]}`,
            account,
            amount,
            line: lineNum,
          }
          if (dims) row.dimensions = dims
          if (fields[fieldIndex]) row.quantity = parseNumberField(fields[fieldIndex])
          periodBudgets.push(row)
          break
        }

        case 'VER': {
          // #VER series number date "description" [regdate] [signature]
          // Some programs quote all fields, so strip quotes from number/date too
          const series = parseStringField(fields[1])
          // SIE 4B: in 4I (subsystem import) files both series and number may
          // be blank, because the receiving system assigns them. myWebLog and
          // other payroll/POS exports write `#VER "" "" 20240115 "text"`.
          // A blank number is therefore data, not a defect; `numberOmitted`
          // marks it so nothing downstream mistakes the placeholder 0 for a
          // real source number. SIE gives a number no format, and some programs
          // write 31A or 2026-001: read as 31, it took the number of another
          // voucher. It is kept as `numberText`. A non-empty token without a
          // leading digit stays an error, and the date stays compulsory.
          const sourceNumber = parseStringField(fields[2])
          const number = sourceNumber === '' ? 0 : parseInt(sourceNumber, 10)
          const holdsNumber = sourceNumber === '' || (/^-?\d+$/.test(sourceNumber.trim()) && Math.abs(number) <= MAX_SOURCE_VOUCHER_NUMBER)
          const date = parseSIEDate(parseStringField(fields[3]))
          const description = parseStringField(fields[4])

          if (!isNaN(number) && date) {
            currentVoucher = {
              series,
              number,
              ...(sourceNumber === '' ? {numberOmitted:true} : {}),
              ...(holdsNumber ? {} : { numberText: sourceNumber.trim() }),
              date,
              description: description || '',
              lines: [],
            }

            // Optional registration date and signature
            if (fields[5]) {
              currentVoucher.registrationDate = parseSIEDate(parseStringField(fields[5])) || undefined
            }
            if (fields[6]) {
              currentVoucher.signature = parseStringField(fields[6])
            }
          } else {
            addIssue(issues, 'error', lineNum, 'Ogiltig verifikationsdefinition: nummer eller datum kunde inte tolkas', tag)
          }
          break
        }

        case 'TRANS':
        case 'RTRANS':
        case 'BTRANS': {
          // #TRANS = the voucher's final lines (its current state).
          // #BTRANS = "removed transaction item": a line struck in the source
          //   system after posting (how the voucher looked before the rättelse).
          // #RTRANS = "supplementary transaction item": a line added by a
          //   rättelse. Per SIE 4B it is always immediately followed by an
          //   identical #TRANS row, so the line is ALSO in the final state.
          //
          // When a voucher has been corrected, Fortnox/Visma emit all three
          // types. Only #TRANS is booked (summing all three would double-count
          // and make balanced vouchers look unbalanced, #63). #BTRANS/#RTRANS
          // are kept aside as `corrections`: the correction history behind the
          // verifikat, persisted by the import into the rättelselogg (#2427).
          if (!currentVoucher) {
            addIssue(issues, 'error', lineNum, `#${tag} utanför verifikationsblock (#VER): filen kan vara skadad`, tag)
            break
          }

          const transLine = parseTransactionLine(fields, tag, issues, lineNum)
          if (!transLine) {
            break
          }

          if (tag === 'BTRANS') {
            const corrections = (currentVoucher.corrections ??= { struck: [], added: [] })
            corrections.struck.push(transLine)
            break
          }

          if (tag === 'RTRANS') {
            const corrections = (currentVoucher.corrections ??= { struck: [], added: [] })
            corrections.added.push(transLine)
            pendingRtrans = { line: transLine, lineNum }
            break
          }

          if (pendingRtrans) {
            const twin = pendingRtrans.line
            if (twin.account === transLine.account && Math.abs(twin.amount - transLine.amount) < 0.005) {
              pendingRtrans = null
            } else {
              reportMissingRtransTwin()
            }
          }

          currentVoucher.lines.push(transLine)
          break
        }

        case 'DIM': {
          // #DIM dimNo "name"
          const dimNo = parseInt(parseStringField(fields[1]), 10)
          const name = parseStringField(fields[2])
          if (!isNaN(dimNo) && dimNo >= 1) {
            dimensions.push({ sieDimNo: dimNo, name: registryName(issues, lineNum, tag, `dimension ${dimNo}`, name, REGISTRY_NAME_MAX.dimension) })
          } else {
            addIssue(issues, 'warning', lineNum, 'Ogiltig dimensionsdefinition: numret kunde inte tolkas', tag)
          }
          break
        }

        case 'UNDERDIM': {
          // #UNDERDIM dimNo "name" parentDimNo
          const dimNo = parseInt(parseStringField(fields[1]), 10)
          const name = parseStringField(fields[2])
          const parent = parseInt(parseStringField(fields[3]), 10)
          if (!isNaN(dimNo) && dimNo >= 1 && !isNaN(parent) && parent >= 1) {
            dimensions.push({
              sieDimNo: dimNo,
              name: registryName(issues, lineNum, tag, `dimension ${dimNo}`, name, REGISTRY_NAME_MAX.dimension),
              // A dimension cannot be under itself: the registry refuses that row, and with it the whole import.
              ...(parent !== dimNo ? { parentSieDimNo: parent } : {}),
            })
            if (parent === dimNo) {
              addIssue(issues, 'warning', lineNum,
                `Dimension ${dimNo} står som underdimension till sig själv och läses in som en vanlig dimension. Koder och belopp påverkas inte.`, tag)
            }
          } else {
            addIssue(issues, 'warning', lineNum, 'Ogiltig underdimension: nummer eller överdimension kunde inte tolkas', tag)
          }
          break
        }

        case 'OBJEKT': {
          // #OBJEKT dimNo "code" "name"
          const dimNo = parseInt(parseStringField(fields[1]), 10)
          const code = parseStringField(fields[2]).trim()
          const name = parseStringField(fields[3])
          if (!isNaN(dimNo) && dimNo >= 1 && code) {
            dimensionValues.push({
              sieDimNo: dimNo,
              code,
              name: registryName(issues, lineNum, tag, `objekt ${code} i dimension ${dimNo}`, name, REGISTRY_NAME_MAX.value) || code,
            })
          } else {
            addIssue(issues, 'warning', lineNum, 'Ogiltigt objekt: dimension eller kod kunde inte tolkas', tag)
          }
          break
        }

        default:
          // Unknown tag - add info issue for notable ones.
          if (!['KSUMMA', 'BKOD', 'TAXAR', 'OMFATTN', 'PSALDO'].includes(tag)) {
            addIssue(issues, 'info', lineNum, `Okänd tagg: #${tag}, ignoreras`, tag)
          }
      }
    } catch (error) {
      addIssue(
        issues,
        'error',
        lineNum,
        `Fel vid tolkning av #${tag}: ${error instanceof Error ? error.message : 'Okänt fel'}`,
        tag
      )
    }
  }

  // Collect accounts referenced in balances and vouchers but missing from #KONTO
  const definedAccountNumbers = new Set(accounts.map((a) => a.number))
  const referencedAccounts = new Set<string>()

  // Object balances (#OIB/#OUB) add no accounts: they only split the IB of
  // accounts the file declares or balances, never demand a mapping of their own.
  for (const balance of [...openingBalances, ...closingBalances, ...resultBalances]) {
    if (balance.account && !definedAccountNumbers.has(balance.account)) {
      referencedAccounts.add(balance.account)
    }
  }
  for (const voucher of vouchers) {
    for (const line of voucher.lines) {
      if (line.account && !definedAccountNumbers.has(line.account)) {
        referencedAccounts.add(line.account)
      }
    }
  }

  // A #VER that repeats the series and number of an earlier #VER (crm#1653).
  // SIE 4B wants verno unique per series, but both are bookkeeping the
  // balances need, so neither is dropped: see moveRepeatedVoucherNumbersLast.
  const repeatedRefs = moveRepeatedVoucherNumbersLast(vouchers)
  if (repeatedRefs.length > 0) {
    const named = repeatedRefs.slice(0, REPEATED_REFS_NAMED).join(', ')
    const more = repeatedRefs.length > REPEATED_REFS_NAMED ? ` med flera (${repeatedRefs.length} totalt)` : ''
    addIssue(
      issues,
      'warning',
      0,
      `Filen använder samma verifikationsnummer två gånger: ${named}${more}. Båda verifikationerna bokförs: ` +
        'den senare får nästa lediga nummer sist i sin serie, och ingen annan verifikations nummer flyttas.',
      'VER'
    )
  }

  const jumps = jumpsTooWideToHold(vouchers)
  for (const { series, from, to } of jumps.slice(0, REPEATED_REFS_NAMED)) {
    addIssue(
      issues,
      'warning',
      0,
      `Verifikationsnumren i serie ${series} hoppar från ${from} till ${to}. Så många nummer kan inte hållas tomma: ` +
        `${series}${to} får nästa lediga nummer i serien, som numreras vidare därifrån.`,
      'VER'
    )
  }
  if (jumps.length > REPEATED_REFS_NAMED) {
    addIssue(issues, 'warning', 0,
      `Verifikationsnumren hoppar för långt på ${jumps.length - REPEATED_REFS_NAMED} ställen till (${jumps.length} totalt). Även där numreras serien vidare utan tomma nummer.`, 'VER')
  }

  const withText = vouchers.filter((voucher) => voucher.numberText !== undefined)
  if (withText.length > 0) {
    const list = (some: SIEVoucher[]) => some.slice(0, REPEATED_REFS_NAMED).map((voucher) => `${voucher.series.trim()}${voucher.numberText}`).join(', ') +
      (some.length > REPEATED_REFS_NAMED ? ` med flera (${some.length} totalt)` : '')
    const last = withText.filter((voucher) => voucher.numberRepeated)
    addIssue(
      issues,
      'warning',
      0,
      `Filen har verifikationsnummer som inte kan sparas som nummer: ${list(withText)}. Numret skrivs i verifikationens text. ` +
        (last.length === 0 ? '' : last.length === withText.length
          ? 'De bokförs sist i sin serie, och ingen annan verifikations nummer flyttas. '
          : `Sist i sin serie bokförs ${list(last)}. Ingen annan verifikations nummer flyttas. `) +
        'När en fil läggs till i ett redan importerat år jämförs de på datum, konton och belopp.',
      'VER'
    )
  }

  for (const accountNumber of referencedAccounts) {
    accounts.push({ number: accountNumber, name: '' })
    addIssue(issues, 'info', 0, `Account ${accountNumber} added from transaction data (not in #KONTO)`)
  }

  // Silent-failure diagnostic: if the raw input declares #IB / #VER records
  // but parsing produced none, surface a warning instead of letting the file
  // look empty. Historically a tab-separator or encoding mismatch could swallow
  // all balance/voucher records without any visible signal.
  //
  // Suppressed when per-record 'error' issues already exist for the same tag:
  // in that case the parser already pinpointed the root cause (e.g. malformed
  // verification definition), so the generic "check separator/encoding" hint
  // would be misleading.
  const rawIBCount = lines.filter((l) => /^\s*#IB\b/.test(l)).length
  const rawVERCount = lines.filter((l) => /^\s*#VER\b/.test(l)).length
  const hasIBError = issues.some((i) => i.severity === 'error' && i.tag === 'IB')
  const hasVERError = issues.some((i) => i.severity === 'error' && i.tag === 'VER')
  if (rawIBCount > 0 && openingBalances.length === 0 && !hasIBError) {
    addIssue(
      issues,
      'warning',
      0,
      `${rawIBCount} #IB-rader hittades men inga ingående saldon kunde tolkas: kontrollera fältavskiljare och teckenkodning`,
      'IB'
    )
  }
  if (rawVERCount > 0 && vouchers.length === 0 && !hasVERError) {
    addIssue(
      issues,
      'warning',
      0,
      `${rawVERCount} #VER-rader hittades men inga verifikationer kunde tolkas: kontrollera fältavskiljare och teckenkodning`,
      'VER'
    )
  }

  // Dimension visibility: the preview step renders parse issues, so these
  // make dimension handling explicit BEFORE the user executes the import.
  // Object balances (#OIB/#OUB) get theirs below, once the result exists.
  const taggedLineCount = vouchers.reduce(
    (sum, v) => sum + v.lines.filter((l) => l.dimensions).length,
    0
  )
  if (dimensions.length > 0 || dimensionValues.length > 0 || taggedLineCount > 0) {
    addIssue(
      issues,
      'info',
      0,
      `Filen innehåller dimensionsdata (kostnadsställen/projekt): ${taggedLineCount} taggade rader, dimensionerna följer med importen`,
      'DIM'
    )
  }

  // A budget in the file is not bookkeeping: the ledger import leaves it
  // out, and says where it goes instead of dropping it silently.
  if (periodBudgets.length > 0) {
    addIssue(
      issues,
      'info',
      0,
      `Filen innehåller ${periodBudgets.length} budgetrader (#PBUDGET). De ingår inte i bokföringen: läs in filen under Budget, Importera, för att få med budgeten.`,
      'PBUDGET'
    )
  }

  // Calculate statistics
  const currentFiscalYear = header.fiscalYears.find((fy) => fy.yearIndex === 0)
  const totalTransactionLines = vouchers.reduce((sum, v) => sum + v.lines.length, 0)

  const result: ParsedSIEFile = {
    header,
    accounts,
    openingBalances,
    closingBalances,
    resultBalances,
    objectOpeningBalances,
    objectClosingBalances,
    periodBudgets,
    vouchers,
    dimensions,
    dimensionValues,
    issues,
    stats: {
      totalAccounts: accounts.length,
      totalVouchers: vouchers.length,
      totalTransactionLines,
      fiscalYearStart: currentFiscalYear?.start || null,
      fiscalYearEnd: currentFiscalYear?.end || null,
    },
  }
  addObjectBalanceIssues(result)
  return result
}

/**
 * Preview issues for #OIB/#OUB (issue #3313): what the IB split will do with
 * the file's object balances, by outcome with counts, plus a consistency
 * check of #OUB 0 against #OIB 0 and the year's tagged transactions. The
 * preview has no company, so it assumes the SIE convention (projekt,
 * dimension 6, accumulates); the import itself reads the company registry.
 */
function addObjectBalanceIssues(parsed: ParsedSIEFile): void {
  const { rows, source } = getEffectiveObjectOpeningBalances(parsed)
  if (rows.length > 0) {
    const plan = planObjectBalances(rows, SIE_DEFAULT_ACCUMULATING_DIMENSIONS)
    for (const issue of describeObjectBalancePlan(plan, source === 'prior_year_oub' ? 'prior_oub' : 'oib')) {
      addIssue(parsed.issues, issue.severity, 0, issue.message, 'OIB')
    }
  } else if (source === 'none') {
    const unused = (parsed.objectOpeningBalances ?? []).filter((b) => b.yearIndex === 0).length
    if (unused > 0) {
      addIssue(
        parsed.issues,
        'info',
        0,
        `${unused} objektbalanser (#OIB) används inte: filen har ingen ingående balans per konto (#IB) att fördela per objekt`,
        'OIB'
      )
    }
  }

  // #OUB 0 = the effective opening object balances (#OIB 0, or #OUB -1 when
  // the IB is derived from #UB -1) + that object's tagged movements in the
  // file, per balance-sheet account. Only meaningful when the file carries
  // both the closing object balances and the year's vouchers; exporters that
  // write no #OUB at all are not flagged. Skipped when the file has no
  // per-account IB at all (source 'none', e.g. an IB #VER stands in for it):
  // there is no opening object balance to compare against. Informational:
  // never blocks the import.
  if (source === 'none') return
  const closing = (parsed.objectClosingBalances ?? []).filter(
    (b) => b.yearIndex === 0 && isBalanceSheetAccount(b.account)
  )
  if (closing.length === 0 || parsed.vouchers.length === 0) return

  const key = (account: string, dimNo: string, code: string) => `${account}\u0000${dimNo}\u0000${code}`
  const expected = new Map<string, number>()
  const actual = new Map<string, number>()
  const add = (target: Map<string, number>, k: string, amount: number) =>
    target.set(k, roundOre((target.get(k) ?? 0) + amount))
  for (const b of rows) {
    if (isBalanceSheetAccount(b.account)) add(expected, key(b.account, b.dimNo, b.code), b.amount)
  }
  for (const b of closing) add(actual, key(b.account, b.dimNo, b.code), b.amount)
  for (const voucher of parsed.vouchers) {
    for (const line of voucher.lines) {
      if (!line.dimensions || !isBalanceSheetAccount(line.account)) continue
      for (const [dimNo, code] of Object.entries(line.dimensions)) {
        add(expected, key(line.account, dimNo, code), line.amount)
      }
    }
  }

  const mismatches: string[] = []
  for (const k of new Set([...expected.keys(), ...actual.keys()])) {
    if (Math.abs(roundOre((expected.get(k) ?? 0) - (actual.get(k) ?? 0))) >= 0.01) mismatches.push(k)
  }
  if (mismatches.length > 0) {
    const sample = mismatches
      .slice(0, 3)
      .map((k) => {
        const [account, dimNo, code] = k.split('\u0000')
        return `konto ${account} objekt ${dimNo} "${code}"`
      })
      .join(', ')
    addIssue(
      parsed.issues,
      'warning',
      0,
      `${mismatches.length} objekt har en utgående balans (#OUB) som inte stämmer med ingående balans (#OIB) plus årets taggade transaktioner i filen (${sample}): kontrollera exporten`,
      'OUB'
    )
  }
}

/**
 * Wording that identifies a voucher as the year's opening balance
 * (ingående balans). Shared between the parser's OB-voucher candidate
 * detection below and the importer's isLikelyOpeningBalance tagging
 * (lib/import/sie-import.ts) so the two checks can never drift apart.
 */
export const OPENING_BALANCE_DESCRIPTION_RE = /ing[åa]ende balans|ing[åa]ende saldo|opening balance/i

/**
 * Vouchers mentioning share capital are never treated as opening balances:
 * a share-capital deposit dated on the FY start is a real bank movement.
 */
export const SHARE_CAPITAL_DESCRIPTION_RE = /aktiekapital/i

/**
 * Determine if an account is balance sheet (class 1-2) or P&L (class 3-8)
 */
export function isBalanceSheetAccount(accountNumber: string): boolean {
  const firstDigit = parseInt(accountNumber.charAt(0), 10)
  return firstDigit >= 1 && firstDigit <= 2
}

/**
 * Format a Date to "YYYY-MM-DD" using LOCAL components.
 * parseSIEDate() builds local-time Dates, so toISOString() would shift the
 * day across the UTC boundary in non-UTC timezones: never use it here.
 */
function formatLocalDate(date: Date): string {
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

/**
 * True when the file contains a voucher that looks like the year's opening
 * balance: dated on the fiscal-year start, only balance-sheet accounts,
 * IB wording in the description and no share-capital mention.
 *
 * Raw-file mirror of the importer's isLikelyOpeningBalance check
 * (lib/import/sie-import.ts), but deliberately MORE eager: it runs on
 * source account numbers with no knowledge of account mappings, so a
 * candidate containing an unmapped line still counts here even though the
 * importer would later skip that voucher as unmapped. In that residual case
 * no IB is created at all: the user falls back to the manual
 * "Märk som ingående balans" action in Bankavstämning.
 */
export function hasOpeningBalanceVoucherCandidate(parsed: ParsedSIEFile): boolean {
  const fyStart = parsed.stats.fiscalYearStart
  if (!fyStart) return false

  return parsed.vouchers.some((v) => isOpeningBalanceVoucherOn(fyStart, v))
}

const isOpeningBalanceVoucherOn = (fyStart: string, v: SIEVoucher) =>
  formatLocalDate(v.date) === fyStart.slice(0, 10) && isOpeningBalanceVoucherShape(v)

/** Whether the voucher is what the year opens on: such a candidate, in a file without #IB for the year (getEffectiveOpeningBalances). */
export function opensTheYear(v: SIEVoucher, { stats, openingBalances }: Pick<ParsedSIEFile, 'stats' | 'openingBalances'>): boolean {
  return !!stats.fiscalYearStart && isOpeningBalanceVoucherOn(stats.fiscalYearStart, v) && !openingBalances.some((b) => b.yearIndex === 0)
}

/**
 * Whether the voucher is moved by its rows' months (sie-voucher-months.ts) and
 * so no opening balance: one month of a voucher, which was none, or one the
 * file dates later. One dated before the day it is booked whole on can be: an
 * ingående balans dated 31 December with its rows on 1 January.
 */
export const isMovedByMonth = ({ byMonth, date }: Pick<SIEVoucher, 'byMonth' | 'date'>): boolean =>
  !!byMonth && (byMonth.parts > 1 || byMonth.fileDate >= formatLocalDate(date))

/**
 * The candidate's shape whatever its date: only balance-sheet accounts, IB
 * wording and no share-capital mention. A merged view of several years keeps
 * just these vouchers for the check above (#4545).
 */
export function isOpeningBalanceVoucherShape(v: SIEVoucher): boolean {
  return (
    !isMovedByMonth(v) &&
    v.lines.length > 0 &&
    v.lines.every((l) => isBalanceSheetAccount(l.account)) &&
    OPENING_BALANCE_DESCRIPTION_RE.test(v.description || '') &&
    !SHARE_CAPITAL_DESCRIPTION_RE.test(v.description || '')
  )
}

/**
 * Resolve the opening balances the import should actually book (issue #675).
 *
 * Some systems export no #IB 0 records at all: the current year's IB exists
 * only implicitly via the SIE continuity invariant IB(year 0) = UB(year -1).
 * Every IB consumer goes through this helper so the precedence below is the
 * single source of truth:
 *
 *   1. Explicit #IB 0 records: trusted as-is, never merged with #UB -1.
 *   2. An opening-balance #VER candidate: the voucher itself serves as IB
 *      during voucher import (tagged source_type 'opening_balance');
 *      deriving from #UB -1 as well would double-count every
 *      balance-sheet account.
 *   3. #UB -1 records, re-labeled to yearIndex 0 and filtered to
 *      balance-sheet accounts (result accounts must always open at zero).
 *   4. Nothing: the file genuinely carries no opening balances.
 */
export function getEffectiveOpeningBalances(parsed: ParsedSIEFile): {
  balances: SIEBalance[]
  derivedFromPriorYearUB: boolean
} {
  const explicit = parsed.openingBalances.filter((b) => b.yearIndex === 0)
  if (explicit.length > 0) {
    return { balances: explicit, derivedFromPriorYearUB: false }
  }

  if (hasOpeningBalanceVoucherCandidate(parsed)) {
    return { balances: [], derivedFromPriorYearUB: false }
  }

  const derived = parsed.closingBalances
    .filter((b) => b.yearIndex === -1 && isBalanceSheetAccount(b.account))
    .map((b) => ({ ...b, yearIndex: 0 }))

  return { balances: derived, derivedFromPriorYearUB: derived.length > 0 }
}

/**
 * The object balances (#OIB/#OUB) that belong to the effective opening
 * balances, mirroring getEffectiveOpeningBalances' precedence exactly
 * (issue #3313): #OIB 0 next to explicit #IB 0; #OUB -1 (balance-sheet
 * accounts, re-labeled to year 0) when the IB is derived from #UB -1; none
 * when an opening-balance #VER stands in for the IB (its #TRANS lines carry
 * their own object lists).
 */
export function getEffectiveObjectOpeningBalances(parsed: ParsedSIEFile): {
  rows: SIEObjectBalance[]
  source: ObjectOpeningBalanceSource
} {
  const effective = getEffectiveOpeningBalances(parsed)
  const source: ObjectOpeningBalanceSource =
    effective.balances.length === 0 ? 'none' : effective.derivedFromPriorYearUB ? 'prior_year_oub' : 'oib'
  return { rows: selectObjectOpeningBalances(parsed, source), source }
}

export type ObjectOpeningBalanceSource = 'oib' | 'prior_year_oub' | 'none'

/**
 * The object rows for a resolved source. Split out so the resumable import
 * job, which seals the source in its manifest at snapshot time (the global
 * opening-voucher check needs every voucher), selects the same rows later.
 */
export function selectObjectOpeningBalances(
  parsed: Pick<ParsedSIEFile, 'objectOpeningBalances' | 'objectClosingBalances'>,
  source: ObjectOpeningBalanceSource
): SIEObjectBalance[] {
  if (source === 'oib') return (parsed.objectOpeningBalances ?? []).filter((b) => b.yearIndex === 0)
  if (source === 'prior_year_oub') {
    return (parsed.objectClosingBalances ?? [])
      .filter((b) => b.yearIndex === -1 && isBalanceSheetAccount(b.account))
      .map((b) => ({ ...b, yearIndex: 0 }))
  }
  return []
}

/**
 * The refusal for a file kept in another currency than kronor, or null.
 *
 * #VALUTA names the currency of every amount in the file (ISO 4217; absent
 * means SEK, SIE 4B). The ledger is kronor only and the import never
 * converts, so a EUR file would post EUR figures as kronor, and an entry
 * scaled by an exchange rate still balances: nothing later would catch it.
 * Both gates call this (validateSIEFile for the preview, validateSIEJobInput
 * at submit and in the worker), so every door refuses before any write.
 */
export function sieCurrencyRefusal(header: Pick<SIEHeader, 'currency'>): string | null {
  const currency = header.currency.trim().toUpperCase().slice(0, 10)
  if (isLedgerCurrency(currency)) return null
  return `SIE-filens belopp är i ${currency} (#VALUTA ${currency}). Accounted bokför bara i svenska kronor, och beloppen skulle bokföras som kronor utan omräkning, så filen importeras inte. Exportera bokföringen i SEK om det gamla programmet kan det.`
}

/**
 * Validate a parsed SIE file.
 *
 * `importOpeningBalances: false` is an import that leaves the file's IB out
 * (crm#1294): no IB verifikat and no adjustment entry are booked, so the two
 * warnings that say what the import does with the IB are left out too.
 * Omitted, the IB is assumed imported, as the job's default.
 */
export function validateSIEFile(
  parsed: ParsedSIEFile,
  options: { importOpeningBalances?: boolean } = {},
): ValidationResult {
  const importsOpeningBalances = options.importOpeningBalances !== false
  const errors: string[] = []
  const warnings: string[] = []

  const currencyRefusal = sieCurrencyRefusal(parsed.header)
  if (currencyRefusal) errors.push(currencyRefusal)

  // Check #FLAGGA for already-imported files
  if (parsed.header.flagga === 1) {
    warnings.push('Filen är markerad som redan importerad (#FLAGGA 1). Kontrollera att den inte redan har importerats i ett annat system.')
  }

  // Check for SIE type
  if (!parsed.header.sieType) {
    errors.push('SIE-typ saknas (#SIETYP). Filen kanske inte är en giltig SIE-fil: kontrollera att du exporterat i rätt format.')
  }

  // Check for company info
  if (!parsed.header.companyName) {
    warnings.push('Företagsnamn saknas (#FNAMN): vanligtvis ofarligt men bör kontrolleras')
  }

  // Check for fiscal year
  if (parsed.header.fiscalYears.length === 0) {
    errors.push('Inget räkenskapsår definierat (#RAR). Filen saknar information om vilken period bokföringen gäller: kontrollera att exporten inkluderar räkenskapsårsdata.')
  }

  // Check for accounts
  if (parsed.accounts.length === 0) {
    warnings.push('Inga konton hittades (#KONTO). Om filen bara innehåller saldon (SIE1) är detta normalt.')
  }

  // Warn if non-BAS kontoplan declared: mapping logic assumes BAS number ranges
  if (parsed.header.kontoPlanType) {
    const planType = parsed.header.kontoPlanType.toUpperCase()
    // EUBAS97 is one of the four kontoplanstyp values the SIE 4B spec
    // enumerates (BAS95, BAS96, EUBAS97, NE2007), and the spec routes every
    // BAS2xxx chart through it. Matched exactly, not by prefix, so this stays
    // pinned to the spec's own table.
    const isBAS = planType.startsWith('BAS') || planType === 'EUBAS97' || planType === 'EUBAS' || planType === 'EU-BAS'
    if (!isBAS) {
      warnings.push(
        `Kontoplanstyp "${parsed.header.kontoPlanType}" är inte BAS-baserad. Den automatiska kontokopplingen kan bli fel: granska alla kopplingar i nästa steg.`
      )
    }
  }

  // Check for unbalanced vouchers
  const unbalancedVouchers: string[] = []
  for (const [index, voucher] of parsed.vouchers.entries()) {
    const total = voucher.lines.reduce((sum, l) => sum + l.amount, 0)
    if (Math.abs(total) > 0.01) {
      unbalancedVouchers.push(
        `${formatVoucherRef(voucher, index + 1)} (${voucher.date.toISOString().split('T')[0]}, diff: ${total.toFixed(2)} kr)`
      )
    }
  }
  if (unbalancedVouchers.length > 0) {
    const shown = unbalancedVouchers.slice(0, 5)
    const remaining = unbalancedVouchers.length - shown.length
    errors.push(
      `${unbalancedVouchers.length} ${unbalancedVouchers.length === 1 ? 'verifikation' : 'verifikationer'} balanserar inte (debet ≠ kredit): ${shown.join(', ')}${remaining > 0 ? ` och ${remaining} till` : ''}. Kontrollera att exporten från det gamla programmet är komplett.`
    )
  }

  // Check for accounts referenced but not defined
  const definedAccounts = new Set(parsed.accounts.map((a) => a.number))
  const referencedAccounts = new Set<string>()

  for (const balance of [...parsed.openingBalances, ...parsed.closingBalances, ...parsed.resultBalances]) {
    referencedAccounts.add(balance.account)
  }

  for (const voucher of parsed.vouchers) {
    for (const line of voucher.lines) {
      referencedAccounts.add(line.account)
    }
  }

  const undefinedAccounts: string[] = []
  for (const account of referencedAccounts) {
    if (!definedAccounts.has(account)) {
      undefinedAccounts.push(account)
    }
  }
  if (undefinedAccounts.length > 0) {
    const shown = undefinedAccounts.slice(0, 10)
    const remaining = undefinedAccounts.length - shown.length
    warnings.push(
      `${undefinedAccounts.length} ${undefinedAccounts.length === 1 ? 'konto' : 'konton'} används i verifikationer men finns inte med under #KONTO: ${shown.join(', ')}${remaining > 0 ? ` och ${remaining} till` : ''}. Kontona skapas automatiskt vid import.`
    )
  }

  // Check opening balance is balanced (for balance sheet accounts).
  // Uses the effective set so files without #IB 0 (where IB is derived from
  // #UB -1, issue #675) still get the adjustment heads-up. The parser has no
  // company, so the text names equity rather than the form's result-closing
  // account (2099 AB, 2010 EF, 2069 ideell förening): the import result says
  // which account was used.
  const effectiveIB = getEffectiveOpeningBalances(parsed)

  if (importsOpeningBalances && effectiveIB.derivedFromPriorYearUB) {
    warnings.push(
      'Filen saknar ingående balanser (#IB) för aktuellt räkenskapsår: de hämtas från föregående års utgående balans (#UB -1) vid import.'
    )
  }

  const ibTotal = effectiveIB.balances.reduce((sum, b) => sum + b.amount, 0)

  if (importsOpeningBalances && Math.abs(ibTotal) > 0.01) {
    warnings.push(`Ingående balanser balanserar inte (differens: ${ibTotal.toFixed(2)} kr). En automatisk justeringspost mot eget kapital (företagsformens konto för årets resultat) skapas vid import.`)
  }

  // Completed fiscal year whose vouchers leave a residual on P&L accounts:
  // the year's result was never transferred to equity (omföring saknas).
  // Later years derive their opening balance from balance-sheet accounts
  // only, so the residual becomes a permanent balansräkning differens for
  // every subsequent year. SIE amounts are debit-positive, so the class 3-8
  // sum is the un-transferred result with flipped sign.
  const currentFiscalYear = parsed.header.fiscalYears.find((fy) => fy.yearIndex === 0)
  if (currentFiscalYear?.end && currentFiscalYear.end < todayIsoStockholm()) {
    const plResidual = parsed.vouchers.reduce(
      (sum, voucher) =>
        sum +
        voucher.lines.reduce(
          (lineSum, line) =>
            lineSum + (isBalanceSheetAccount(line.account) ? 0 : line.amount),
          0
        ),
      0
    )
    if (Math.abs(plResidual) > 0.01) {
      warnings.push(
        `Räkenskapsåret är avslutat men filen saknar omföring av årets resultat (${Math.abs(plResidual).toFixed(2)} kr ligger kvar på resultatkonton). ` +
        'Året efter öppnar ändå med resultatet i eget kapital.'
      )
    }
  }

  // U+FFFD in voucher texts means the source system lost the character (most
  // often å, ä or ö) when it wrote the file; the import cannot restore it.
  const vouchersWithLostCharacters = parsed.vouchers.filter(
    (voucher) =>
      voucher.description.includes('\uFFFD') ||
      voucher.lines.some((line) => line.description?.includes('\uFFFD')),
  ).length
  if (vouchersWithLostCharacters > 0) {
    warnings.push(
      `${vouchersWithLostCharacters === 1 ? '1 verifikation har' : `${vouchersWithLostCharacters} verifikationer har`} tecken som saknas redan i filen (visas som \uFFFD, oftast å, ä eller ö). ` +
      'Texterna importeras som de står och kan inte återskapas vid import: exportera om filen från det gamla programmet om de ska bli hela.'
    )
  }

  // Add parse issues as errors/warnings
  for (const issue of parsed.issues) {
    if (issue.severity === 'error') {
      errors.push(`Line ${issue.line}: ${issue.message}`)
    } else if (issue.severity === 'warning') {
      warnings.push(`Line ${issue.line}: ${issue.message}`)
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
  }
}

/**
 * Calculate a hash of the file content for duplicate detection
 */
export async function calculateFileHash(content: string): Promise<string> {
  const encoder = new TextEncoder()
  const data = encoder.encode(content)
  const hashBuffer = await crypto.subtle.digest('SHA-256', data)
  const hashArray = Array.from(new Uint8Array(hashBuffer))
  return hashArray.map((b) => b.toString(16).padStart(2, '0')).join('')
}
