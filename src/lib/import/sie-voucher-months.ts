import { sumOre } from '@/lib/money'
import { makeNotice, type ImportNotice } from './notices'
import { isLeftOutWithoutTarget } from './sie-amounts-without-target'
import { asBooked } from './sie-class9'
import { formatDate, incompleteVoucherReason, sourceNote, sourceVoucherKey } from './sie-import'
import { hashSIEPayload } from './sie-job-contract'
import { formatVoucherRef, opensTheYear } from './sie-parser'
import type { ParsedSIEFile, SIETransactionLine, SIEVoucher, SIEVoucherMonths, SIEVoucherMonthsAsBooked } from './types'

/**
 * Vouchers whose rows are dated in another month than the voucher.
 *
 * A #TRANS may carry a date of its own. In some programs that is the month the
 * row belongs to: a cost for May and June in one verifikation, May's rows
 * dated in May and June's in June, and its reports count each row in its own
 * month. In others it is the day the row was registered. The file does not say
 * which, so the person importing does (options.splitVouchersByMonth). Without
 * that choice every row is booked on the voucher's date, as it always was.
 *
 * A verifikat has one date here, so with the choice a voucher over several
 * months becomes one verifikat per month. What comes out is a file that had
 * them split already (moveRepeatedVoucherNumbersLast): the first part keeps the
 * voucher's number, the others repeat it, last in the file, so that they take
 * the next free numbers in the series and no other voucher's number moves. The
 * booked text says which voucher of the file they are, and its date
 * (sourceNote in sie-import.ts).
 *
 * Rows move only as a whole month that balances to the öre and lies in the
 * file's fiscal year. The rest stay on the voucher's date, and are told. A
 * voucher the import leaves out is left out whole, and not counted: for an
 * account without a target (isLeftOutWithoutTarget) or as incomplete
 * (incompleteVoucherReason). So is the voucher the year opens on
 * (opensTheYear) booked whole, on the year's first day.
 *
 * An append (sie-append.ts) does not read its file so split. The books may
 * hold a voucher of it whole or by month, whatever is chosen now, so it is
 * compared both ways, and all of it is added, or none.
 */

/** How many vouchers the summary names. */
const NAMED = 10
const EXAMPLES = 5
const EXAMPLE_DATES = 3

interface MonthParts {
  /** What is booked: the voucher itself first, then a verifikat for every further month. */
  parts: Array<{ date: Date; lines: SIETransactionLine[] }>
  /** Some of its rows are booked in another month than the voucher's own. */
  moves: boolean
  /** The days of the rows that are dated in another month and stay, in order. */
  kept: string[]
  /** The days of every row dated in another month, in order. */
  elsewhere: string[]
}

type FiscalYear = { start: string; end: string }
/** What of the file a voucher's months are read with: its fiscal year, and what the year opens on. */
type FileOf = Pick<ParsedSIEFile, 'stats' | 'openingBalances'>
/** The accounts that have a target, each with its target. */
type Targets = ReadonlyMap<string, string>

const monthOf = (day: string) => day.slice(0, 7)

/**
 * How the voucher is booked by its rows' months, or null when every row with
 * an amount is dated in the voucher's own, when the import skips it as
 * incomplete, and for the one the year opens on.
 */
function monthPartsOf(voucher: SIEVoucher, year: FiscalYear, file: FileOf): MonthParts | null {
  const ownMonth = monthOf(formatDate(voucher.date))
  const dayOf = (line: SIETransactionLine) => formatDate(line.date ?? voucher.date)
  const months = new Map<string, SIETransactionLine[]>()
  for (const line of voucher.lines) {
    if (asBooked(line.amount) === 0) continue
    const month = monthOf(dayOf(line))
    const rows = months.get(month)
    if (rows) rows.push(line)
    else months.set(month, [line])
  }
  const others = [...months.keys()].filter((month) => month !== ownMonth).sort()
  if (!others.length || opensTheYear(voucher, file)) return null
  if (incompleteVoucherReason(voucher.lines.filter(({ amount }) => amount !== 0).map(({ amount }) => asBooked(amount)))) return null

  const balances = (lines: SIETransactionLine[]) => sumOre(lines.map((line) => asBooked(line.amount))) === 0
  const inYear = (lines: SIETransactionLine[]) => lines.every((line) => dayOf(line) >= year.start && dayOf(line) <= year.end)
  // All of it in one other month: nothing is taken apart, so it is booked there as it is, in balance or not.
  const whole = months.size === 1
  const balanced = balances(voucher.lines)
  const moved = others.filter((month) => {
    const rows = months.get(month)!
    return inYear(rows) && (whole || (balanced && balances(rows)))
  })
  const movedMonths = new Set(moved)
  const days = (of: string[]) => [...new Set(of.flatMap((month) => months.get(month)!.map(dayOf)))].sort()
  /** A month that moves, on the first day of its rows. A row in another month than the voucher has a date of its own. */
  const inItsMonth = (month: string, lines = months.get(month)!) => ({ lines,
    date: months.get(month)!.map((line) => line.date!).reduce((first, date) => (date < first ? date : first)) })

  // The voucher itself keeps every row that does not move, or takes the first month when all of them do.
  const allMove = moved.length === months.size
  const own = (line: SIETransactionLine) => asBooked(line.amount) === 0 ||
    (allMove ? monthOf(dayOf(line)) === moved[0] : !movedMonths.has(monthOf(dayOf(line))))
  const ownLines = voucher.lines.filter(own)
  return {
    parts: [
      allMove ? inItsMonth(moved[0], ownLines) : { date: voucher.date, lines: ownLines },
      ...(allMove ? moved.slice(1) : moved).map((month) => inItsMonth(month)),
    ],
    moves: moved.length > 0,
    kept: days(others.filter((month) => !movedMonths.has(month))),
    elsewhere: days(others),
  }
}

const yearOf = ({ stats }: Pick<ParsedSIEFile, 'stats'>): FiscalYear | null =>
  stats.fiscalYearStart && stats.fiscalYearEnd ? { start: stats.fiscalYearStart, end: stats.fiscalYearEnd } : null

const isIn = (year: FiscalYear, date: Date) => formatDate(date) >= year.start && formatDate(date) <= year.end

/**
 * Why a voucher that would be booked on `date` refuses the file, or null when
 * that is in the file's year. `rows_in_year` when booking the rows in their
 * own month, which was not chosen (`byMonth`), would take it in.
 */
export function outsideYearRefusal(voucher: SIEVoucher, date: string, parsed: FileOf, byMonth: boolean):
  { message: string; details?: { rows_in_year: true } } | null {
  const year = yearOf(parsed)
  if (!year || (date >= year.start && date <= year.end)) return null
  const outside = `SIE-verifikation ${voucher.series}${voucher.number} (${date}) ligger utanför räkenskapsåret`
  const parts = byMonth ? undefined : monthPartsOf(voucher, year, parsed)?.parts
  return parts && isIn(year, parts[0].date)
    ? { message: `${outside}, men raderna är daterade i det. Den kommer med om du väljer att bokföra raderna i den månad de är daterade.`,
      details: { rows_in_year: true } }
    : { message: `${outside}.` }
}

/**
 * What the file has of such vouchers, or null when it has none. `parsed` must
 * carry its fiscal year. With `mapped`, without the ones the import leaves out.
 * An append counts the ones it adds, group by group: `among` holds their
 * ordinals, `startOrdinal` is the first voucher's, and `counted` what the
 * groups before had.
 */
export function voucherMonthsOf(
  parsed: FileOf & Pick<ParsedSIEFile, 'vouchers'>,
  { mapped, startOrdinal = 0, among, counted }:
    { mapped?: Parameters<typeof isLeftOutWithoutTarget>[1]; startOrdinal?: number; among?: ReadonlySet<number>; counted?: SIEVoucherMonths | null } = {},
): SIEVoucherMonths | null {
  const year = yearOf(parsed)
  if (!year) return counted ?? null
  const found: SIEVoucherMonths = counted ? structuredClone(counted)
    : { vouchers: 0, movable: 0, split: 0, added: 0, kept: 0, outside: 0, keptVouchers: [], examples: [] }
  for (const [index, voucher] of parsed.vouchers.entries()) {
    if (among && !among.has(startOrdinal + index) || mapped && isLeftOutWithoutTarget(voucher, mapped)) continue
    const months = monthPartsOf(voucher, year, parsed)
    if (!months) continue
    const ref = formatVoucherRef(voucher, startOrdinal + index + 1)
    found.vouchers++
    if (!isIn(year, voucher.date) && isIn(year, months.parts[0].date)) found.outside++
    if (months.moves) found.movable++
    if (months.parts.length > 1) found.split++
    found.added += months.parts.length - 1
    if (months.kept.length) {
      found.kept++
      if (found.keptVouchers.length < NAMED) found.keptVouchers.push(ref)
    }
    if (found.examples.length < EXAMPLES) {
      found.examples.push({ voucher: ref, date: formatDate(voucher.date), rowDates: months.elsewhere.slice(0, EXAMPLE_DATES) })
    }
  }
  return found.vouchers ? found : null
}

/** A hash of what is booked of the parts: their dates, accounts (the targets), amounts, texts and objects. */
const contentOf = (parts: MonthParts['parts'], targets: Targets) => hashSIEPayload(parts.map(({ date, lines }) => ({ date: formatDate(date),
  lines: lines.map(({ account, amount, description, dimensions }) => ({ account: targets.get(account), amount: asBooked(amount), description, dimensions })) })))

/**
 * The voucher as its rows' months book it: itself first, with its number and
 * the rows that stay or come first, then a voucher for every further month.
 * Null when every row is dated in its own month, for a voucher that is such a
 * part already, for one the import leaves out and for the one the year opens
 * on. `parsed` must carry its fiscal year.
 */
export function monthVouchersOf(voucher: SIEVoucher, parsed: FileOf, targets: Targets): SIEVoucher[] | null {
  const year = yearOf(parsed)
  const months = year && !voucher.byMonth && !isLeftOutWithoutTarget(voucher, targets) ? monthPartsOf(voucher, year, parsed) : null
  if (!months) return null
  const { parts: [first, ...others], kept } = months
  const file = { fileDate: formatDate(voucher.date), parts: months.parts.length, ...(voucher.numberRepeated ? { repeated: true as const } : {}) }
  // The rättelser of the voucher stay with its first part.
  const { corrections: _corrections, ...source } = voucher
  return [
    { ...voucher, ...first, byMonth: { ...file, part: 1,
      ...(kept.length ? { keptRows: { from: kept[0], to: kept[kept.length - 1] } } : {}),
      // The books know the voucher by its number, which only this part has: a change in the others is seen here.
      ...(others.length && sourceVoucherKey(voucher).sourceNumber !== null ? { otherParts: contentOf(others, targets) } : {}) } },
    ...others.map((part, index) => ({ ...source, ...part, ...(voucher.numberOmitted ? {} : { numberRepeated: true }),
      byMonth: { ...file, part: index + 2 } })),
  ]
}

/**
 * The file with every row in the month it is dated, where it can be: each
 * voucher's further parts last, so that no other voucher's number moves. The
 * numbers in `stats` stay the file's. The same file when nothing changes, also
 * when it has been through here before. `parsed` must carry its fiscal year.
 */
export function splitVouchersByMonth(parsed: ParsedSIEFile, targets: Targets): ParsedSIEFile {
  const vouchers: SIEVoucher[] = []
  const further: SIEVoucher[] = []
  let changed = false
  for (const voucher of parsed.vouchers) {
    const parts = monthVouchersOf(voucher, parsed, targets)
    if (parts) changed = true
    const [first, ...others] = parts ?? [voucher]
    vouchers.push(first)
    further.push(...others)
  }
  if (!changed) return parsed
  // Without spreading: a file can hold tens of thousands of vouchers.
  for (const voucher of further) vouchers.push(voucher)
  return { ...parsed, vouchers }
}

/** How sourceNote ends the text of a further part. */
const FURTHER_PART = /(\d+) i filen, daterad (\d{4}-\d{2}-\d{2}), del (\d{1,2}) av (\d{1,2})\)$/

/**
 * Which part of which voucher a verifikat without a number of the file's is,
 * read from its text and its series in the file, or null. Null too for a part
 * of a voucher whose number the file had used before: the number is another
 * voucher's, and the text says so.
 */
export function furtherPartOf(description: string, series: string): { number: number; part: number; parts: number } | null {
  const said = FURTHER_PART.exec(description)
  if (!said) return null
  const number = Number(said[1])
  const byMonth = { fileDate: said[2], part: Number(said[3]), parts: Number(said[4]) }
  // Word for word what the import writes. A further part is always dated in another month than the file's voucher.
  const note = sourceNote({ series, number, numberRepeated: true, byMonth }, '')
  return byMonth.part > 1 && description.endsWith(`(${note})`) ? { number, part: byMonth.part, parts: byMonth.parts } : null
}

/** The first of the vouchers and how many more there are, as a notice counts them and as a text says them. */
function named(refs: string[], count: number): { params: { vouchers: string; more: number }; text: string } {
  const vouchers = refs.join(', ')
  const more = count - refs.length
  return { params: { vouchers, more }, text: more > 0 ? `${vouchers} och ${more} till` : vouchers }
}

/**
 * What an import does with such vouchers, each fact as a Swedish sentence and
 * as the notice of its result. Nothing of a voucher is moved, or left where
 * the file does not date it, without being told. An append numbers every
 * verifikat it adds, so there no part keeps the voucher's number.
 */
export function voucherMonthsTold(months: SIEVoucherMonthsAsBooked, appending = false): Array<{ text: string; notice: ImportNotice }> {
  const count = (n: number) => `${n} ${n === 1 ? 'verifikation' : 'verifikationer'}`
  if (!months.byMonth) {
    const onTheirDate = months.vouchers - months.outside
    const vouchers = named(months.examples.map(({ voucher }) => voucher), months.vouchers)
    return [
      ...(onTheirDate ? [{
        // Without names when some of the named are the ones below.
        text: `${count(onTheirDate)} har rader daterade i en annan månad än verifikationen${months.outside ? '' : ` (${vouchers.text})`}. ` +
          'De bokförs på verifikationens datum.',
        notice: makeNotice('sie_rows_on_voucher_date', 'info', { count: onTheirDate, ...vouchers.params }),
      }] : []),
      ...(months.outside ? [{
        text: `${count(months.outside)} är ${months.outside === 1 ? 'daterad' : 'daterade'} utanför räkenskapsåret, men raderna är daterade i det. ` +
          'Filen kan bara importeras om du väljer att bokföra raderna i den månad de är daterade.',
        notice: makeNotice('sie_rows_only_by_month', 'action', { count: months.outside }),
      }] : []),
    ]
  }
  const whole = months.movable - months.split
  const kept = named(months.keptVouchers, months.kept)
  return [
    ...(months.movable ? [{
      text: [
        months.split ? `${count(months.split)} delas upp i en per månad${appending ? ', och varje del får nästa lediga nummer i serien.'
          : ': den första delen behåller numret, och de andra får nästa lediga nummer i serien.'}` : '',
        whole ? `${count(whole)} bokförs i sin helhet i den månad raderna är daterade i.` : '',
      ].filter(Boolean).join(' '),
      notice: makeNotice(appending ? 'sie_rows_by_month_appended' : 'sie_rows_by_month', 'info', { split: months.split, whole }),
    }] : []),
    ...(months.kept ? [{
      text: `${count(months.kept)} har rader i en annan månad som inte kan flyttas (${kept.text}): ` +
        'månadens rader eller hela verifikationen går inte jämnt upp, eller så ligger raderna utanför räkenskapsåret. De bokförs på verifikationens datum.',
      notice: makeNotice('sie_rows_kept', 'notice', { count: months.kept, ...kept.params }),
    }] : []),
  ]
}
