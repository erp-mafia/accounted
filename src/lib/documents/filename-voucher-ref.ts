/**
 * Read a source-system voucher reference out of an underlag filename.
 *
 * Systems that export receipts alongside a SIE file name each file after the
 * verifikat it belongs to: SpeedLedger writes `A31_<internal-uuid>.pdf`, Fortnox
 * `V123.pdf`, others `2024-A-31 kvitto.pdf`. That prefix is a deterministic
 * pointer into the ledger, which is why underlag import does not need to read
 * the document at all: no AI, no amount matching, no date windows.
 *
 * Design rule: an unrecognised name returns null. A wrong parse attaches
 * räkenskapsinformation to the wrong verifikat, and that cannot be undone
 * (BFL 7 kap), so the cost of guessing is far higher than the cost of asking.
 */

export type VoucherRefPattern =
  /** `A31`, `A31_uuid`, `A-31 kvitto`, `2024_A31`, `ver A31` */
  | 'series_number'
  /** `31`, `31_kvitto`: a number with no series at all. */
  | 'number_only'

export interface ParsedFileNameRef {
  /** Null when the filename carried a number but no series. */
  series: string | null
  number: number
  pattern: VoucherRefPattern
  /**
   * Whether this parse may be pre-selected in a bulk plan. Three classes are
   * never auto-selectable, even on a single-candidate hit:
   *   - series-less parses (`31.pdf` can point at any series);
   *   - refs on the collision list (`A4.pdf` is far more often a scanner's
   *     paper size than verifikat A4, `K10.pdf` a blankett);
   *   - three-letter series (`IMG_0031.jpg`: real SIE series are 1-2 chars,
   *     three letters is a camera or scanner prefix).
   * They all still parse and resolve; a human confirms with one click.
   */
  autoSelectable: boolean
}

/**
 * Optional noise ahead of the reference: a year folder prefix and the words
 * some exporters prepend. Kept tight on purpose, `(?:19|20)\d{2}` rather than
 * any 4 digits, so a voucher number is never eaten as a year.
 *
 * `ifikation` must precede `ifikat` in the alternation: regex alternation is
 * first-match, so the short branch would otherwise consume `Verifikat` out of
 * `Verifikation 31` and leave `ion` for the series group to swallow.
 */
const YEAR_NOISE = '(?:(?:19|20)\\d{2}[-_. ]+)?'
/**
 * The lookahead is load-bearing, not decoration. Without it the engine
 * backtracks into the shorter alternatives and `Verifikation 31` matches `ver`
 * + `ifikat`, leaving `ion` for the series group to swallow as series `ION`.
 * Requiring the word to end here means the prefix is either the whole word or
 * not consumed at all.
 */
const VER_NOISE = '(?:ver(?:ifikation|ifikat)?(?![A-Za-zÅÄÖåäö])[-_. ]*)?'

/** `A31`, `A-31`, `A_31`, `A 31`, optionally followed by `_`/`-`/space + anything. */
const SERIES_NUMBER_RE = new RegExp(
  `^${YEAR_NOISE}${VER_NOISE}([A-Za-zÅÄÖåäö]{1,3})[-_. ]?(\\d{1,7})(?:[-_. ].*)?$`,
  'i',
)

/**
 * `31`, `31_kvitto`, `Verifikat 31`. The `ver` prefix is allowed here but the
 * year prefix is NOT: `2024 31` is far more likely a date fragment than
 * voucher 31 of 2024, and this branch has no series to corroborate it with.
 */
const NUMBER_ONLY_RE = new RegExp(`^${VER_NOISE}(\\d{1,6})(?:[-_. ].*)?$`, 'i')

/**
 * A date-named file, never a voucher number. Deliberately loose where the
 * parser is strict: unpadded components (`2024-1-31`), two-digit years
 * (`24-01-31`), any of `-_. /` as separator, and the compact `20240131`.
 * A false positive here costs one manual assignment; a false negative attaches
 * a receipt to a verifikat whose number happens to equal a year fragment.
 */
const DATE_PREFIX_RE = new RegExp(
  '^(?:' +
    // 20240131
    '(?:19|20)\\d{6}' +
    // 2024-01-31, 2024-1-31, 24-01-31, 2024 01 31, 2024/01/31
    '|(?:19|20)?\\d{2}[-_. /]\\d{1,2}[-_. /]\\d{1,2}' +
    // 31.01.2024, 31/1/2024, 12-24-2024: day-first and US order. Without this
    // the day becomes a voucher number that always exists in the year.
    '|\\d{1,2}[-_. /]\\d{1,2}[-_. /](?:19|20)\\d{2}' +
    ')(?!\\d)',
)

/**
 * `ver` is a prefix word, never a series. Without this `ver 31.pdf` parses as
 * series VER and comes back auto-selectable, while the spelled-out
 * `Verifikat 31.pdf` correctly yields a series-less reference that requires
 * confirmation. Same filename, two trust levels, decided by an abbreviation.
 */
const NOT_A_SERIES = new Set(['VER'])

/**
 * Refs that are, in the wild, far more often document names than voucher
 * references: A0-A6 are paper sizes (every scanner emits an `A4.pdf`),
 * K2-K13 / N1-N9 / T1-T2 are Skatteverket blanketter, Q1-Q4 are quarters.
 * Verifikat A4 genuinely exists in every migrated ledger, which is exactly
 * why these must not be pre-selected: the review table cannot tell a scanned
 * "A4.pdf" from the real receipt for voucher A4, and a wrong link is
 * permanent. Demoted, not refused: a genuine A4 costs one click.
 *
 * The inconsistency this fixes: `31.pdf` already required confirmation while
 * `A4 scan.pdf`, which carries LESS voucher evidence in a single-series
 * company, was pre-ticked.
 */
const COLLISION_REFS = new Set([
  'A0', 'A1', 'A2', 'A3', 'A4', 'A5', 'A6',
  'K2', 'K3', 'K4', 'K5', 'K6', 'K7', 'K8', 'K9', 'K10', 'K11', 'K12', 'K13',
  'N1', 'N2', 'N3', 'N4', 'N5', 'N6', 'N7', 'N8', 'N9',
  'T1', 'T2',
  'Q1', 'Q2', 'Q3', 'Q4',
])

/** Real SIE series are 1-2 characters; three letters is IMG/DSC/DOC/SCN. */
const MAX_AUTO_SERIES_LENGTH = 2

/**
 * Any four-digit run that reads as a calendar year. Used to refuse a
 * SERIES-LESS parse: `2024` alone is overwhelmingly a year, not verifikat 2024.
 */
const YEAR_LIKE_RE = /^(?:19|20)\d{2}$/

/**
 * Trim only. Directory components are NOT stripped: `file.name` from an
 * `<input type=file>` never carries a path, while the manual-reference box
 * feeds arbitrary user text through this same parser, where splitting on `/`
 * would quietly turn the typed date `2024/01/31` into voucher 31. The one
 * place a path does show up is the multipart `filename` of an upload (Chrome
 * writes the folder-relative path for folder selections); the attach route
 * reduces that to a basename before it reaches here, see
 * `lib/documents/upload-file-name.ts`.
 */
function baseName(fileName: string): string {
  return fileName.trim()
}

/** Drop the extension, but only a real-looking one (`.pdf`, `.jpeg`). */
function stripExtension(name: string): string {
  return name.replace(/\.[A-Za-z0-9]{1,5}$/, '')
}

export function parseVoucherRefFromFileName(fileName: string): ParsedFileNameRef | null {
  const stem = stripExtension(baseName(fileName))
  if (!stem) return null

  // A file named after its date is the single most common false positive: the
  // digits parse cleanly and point at a verifikat number that has nothing to do
  // with the receipt. Refuse the whole name rather than try to be clever.
  if (DATE_PREFIX_RE.test(stem)) return null

  const seriesMatch = SERIES_NUMBER_RE.exec(stem)
  if (seriesMatch) {
    const series = seriesMatch[1].toUpperCase()
    const number = Number(seriesMatch[2])
    if (!NOT_A_SERIES.has(series) && Number.isInteger(number) && number > 0) {
      // The check runs on the NORMALIZED ref: a scanner's `A0004.pdf` parses
      // to number 4 and must be caught by the same A4 entry.
      const autoSelectable =
        series.length <= MAX_AUTO_SERIES_LENGTH && !COLLISION_REFS.has(`${series}${number}`)
      return { series, number, pattern: 'series_number', autoSelectable }
    }
  }

  const numberMatch = NUMBER_ONLY_RE.exec(stem)
  if (numberMatch && !YEAR_LIKE_RE.test(numberMatch[1])) {
    const number = Number(numberMatch[1])
    if (Number.isInteger(number) && number > 0) {
      return { series: null, number, pattern: 'number_only', autoSelectable: false }
    }
  }

  return null
}

/** Whether a source series has a digit in its own name (`TR11`, `1A`). */
export function isSeriesWithDigit(series: string): boolean {
  return /\d/.test(series)
}

/**
 * How a source verifikat is written for a person. A series that ends in a digit
 * is kept apart from the number: `TR11` + 1 is `TR11-1`, never `TR111`.
 */
export function sourceRefText(series: string | null, number: number): string {
  return series && /\d$/.test(series) ? `${series}-${number}` : `${series ?? ''}${number}`
}

function hasLetter(series: string | null): boolean {
  return series !== null && /\D/.test(series)
}

/** What can be ahead of the reference, the least first: nothing, a year, a year and a `ver` word. */
const NOISE_RES = ['', YEAR_NOISE, `${YEAR_NOISE}${VER_NOISE}`].map((noise) => new RegExp(`^${noise}`, 'i'))

/** What follows a series in a name: `-1`, ` - 1`, `-1_kvitto`. */
const SEPARATED_NUMBER_RE = /^[-_. ]+(\d{1,7})(?:[-_. ].*)?$/
/** The number written straight after the series: `1`, `1_kvitto`. */
const JOINED_NUMBER_RE = /^(\d{1,7})(?:[-_. ].*)?$/

/**
 * Whether `TR13-1` read as TR 13 can be number 1 of a series TR13 the year does
 * not have: the import may have left out all of it. Asked only when the year
 * numbers TR in other places (`TR11`) and a second number follows the first.
 */
function canBeNumberedSeries(ref: ParsedFileNameRef, names: string[], withDigit: string[]): boolean {
  if (ref.series === null) return false
  const twoNumbers = new RegExp(`^${ref.series}[-_. ]?\\d{1,7}[-_. ]+(?:[A-ZÅÄÖ]+[-_. ]*)?\\d{1,7}(?:[-_. ]|$)`)
  const numbered = new RegExp(`^${ref.series}[-_. ]*\\d`)
  return withDigit.some((series) => numbered.test(series)) && names.some((name) => twoNumbers.test(name))
}

/**
 * Every verifikat a filename can mean in a year whose series are known.
 *
 * parseVoucherRefFromFileName takes a series to be letters only, because that
 * is all a name on its own can show. Some systems number their series too, and
 * then `TR11-1` is number 1 of series TR11, which that pattern reads as number
 * 11 of series TR with `-1` trailing. Only the year's own series can tell the
 * two apart, so `yearSeries` holds all of them, upper-cased, once at least one
 * has a digit, and is empty otherwise: every name then reads as it always has.
 *
 * One reading left is the answer. Several are all returned and none is
 * auto-selectable, even when just one of them finds a verifikat: the other may
 * be a voucher the import skipped, and a wrong link is permanent. A null
 * `yearSeries` is a year with too many series to read, where no name is.
 */
export function parseVoucherRefsFromFileName(
  fileName: string,
  yearSeries: ReadonlySet<string> | null,
): ParsedFileNameRef[] {
  const plain = parseVoucherRefFromFileName(fileName)
  if (yearSeries === null) return plain ? [{ ...plain, autoSelectable: false }] : []
  const stem = stripExtension(baseName(fileName))
  const withDigit = [...yearSeries].filter(isSeriesWithDigit)
  if (withDigit.length === 0 || DATE_PREFIX_RE.test(stem)) return plain ? [plain] : []

  // `VER1A-5` is series VER1A as well as `ver` ahead of series 1A, so the name is
  // read with and without what can be noise.
  const names = [...new Set(NOISE_RES.map((noise) => stem.replace(noise, '').toUpperCase()))]
  const readAs = (numberAfterSeries: RegExp): ParsedFileNameRef[] =>
    names.flatMap((name) => withDigit.flatMap((series) => {
      // `2024-10 450 kr` names no verifikat to go by: it stays for a person to place.
      if (!name.startsWith(series) || (plain === null && !hasLetter(series))) return []
      const number = Number(numberAfterSeries.exec(name.slice(series.length))?.[1])
      if (!Number.isInteger(number) || number <= 0) return []
      // `K10-2.pdf` is page two of a blankett as often as it is series K10, and
      // `2024-10-450.pdf` a month and an amount as often as series 10.
      const autoSelectable = hasLetter(series) && !COLLISION_REFS.has(series)
      return [{ series, number, pattern: 'series_number', autoSelectable }]
    }))

  const separated = readAs(SEPARATED_NUMBER_RE)
  // `TR111` can be TR 111 or TR11 1. Never read out of a bare number, which
  // names no series at all.
  const joined = readAs(JOINED_NUMBER_RE).filter((ref) => hasLetter(ref.series))
  // A separator says where the series ends, so `TR11-1` is offered as TR11 1
  // only. In a year that also has TR1 it can still be a second page of TR1 1:
  // a person confirms it.
  const numbered = (separated.length > 0 ? separated : joined)
    .map((ref) => (joined.length > 0 ? { ...ref, autoSelectable: false } : ref))
  if (numbered.length === 0) {
    if (!plain) return []
    return [canBeNumberedSeries(plain, names, withDigit) ? { ...plain, autoSelectable: false } : plain]
  }

  const plainIsPossible = plain !== null && (plain.series === null || yearSeries.has(plain.series))
  const readings = plainIsPossible ? [plain, ...numbered] : numbered
  return readings.length === 1 ? readings : readings.map((ref) => ({ ...ref, autoSelectable: false }))
}
