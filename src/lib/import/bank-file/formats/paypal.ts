/**
 * PayPal activity download parser (CSV)
 *
 * The report PayPal downloads under Aktivitet > Ladda ner (Activity >
 * Download): one row per balance movement of the PayPal account, in the
 * language of the account. Its columns, as PayPal lists them for the Activity
 * Download report: Date, Time, TimeZone, Name, Type, Status, Currency, Gross,
 * Fee, Net, From Email Address, To Email Address, Transaction ID, ...,
 * Reference Txn ID, ..., Balance, ..., Balance Impact, ..., Invoice Number.
 * A Swedish account writes Datum, Tid, Tidszon, Namn, Typ, Status, Valuta,
 * Brutto, Avgift, Netto, Transaktions-ID, Saldo.
 *
 * Columns read:
 *   date          Date / Datum; slash dates month first or day first as the
 *                 file's own dates show, else as PayPal writes them in that
 *                 language (US English month first)
 *   amount        Net / Netto: what moved the balance (PayPal's Balance is the
 *                 previous balance plus Net). The fee stays in the description
 *                 with the gross amount, so a payment can be matched to the
 *                 invoice it paid. A fee row of its own would count the fee
 *                 twice, since Net already has it taken off.
 *   currency      Currency / Valuta, per row: one file holds every currency of
 *                 the account, and the import puts each on its own account
 *   balance       Balance / Saldo, the running balance in the row's currency
 *   description   Type and Name, then the gross amount and the fee
 *   reference     Invoice Number / Fakturanummer, when the column is there
 *   counterparty  Name / Namn
 * A row whose money has not moved is left out on purpose (an info, not an
 * unread row). PayPal's Balance Impact says which ("the impact of the
 * transaction on the account balance"): Memo did not move it, Debit and Credit
 * did, whatever the status. An Account Hold for Open Authorization is Pending
 * yet Debit, and PayPal's Balance drops by its Net; the Reversal of General
 * Account Hold puts it back. Both are read, so the rows follow PayPal's
 * Balance and sum to its movement. Only a row without a Balance Impact the
 * parser knows falls back to its status: one that is not final yet (Pending,
 * Denied, Canceled and the like) is left out. A completed payment
 * that was later refunded or reversed did move money and is kept: the refund
 * is a row of its own. A currency conversion is two rows, minus in one
 * currency and plus in the other; each is a real movement of its own
 * currency's balance, so both are kept.
 *
 * Format: comma-delimited in English, sniffed from the header line; the
 * decimal mark is read from the amount cells themselves (an English export
 * writes a point, a Swedish one a comma).
 */

import type { BankFileFormat, BankFileParseIssue, BankFileParseResult, ParsedBankTransaction } from '../types'
import { prepareContent } from '../../shared/encoding'
import { normalizeDate } from '../date-utils'
import { emptyParseResult, headerLikeCells, normalizeHeader, parsedFileResult, sniffDelimiter, splitCells, type ExpectedColumns } from '../columns'
import { splitCsvRecords } from '@/lib/csv-records'
import { inferDecimalMark, parseSwedishAmount } from '@/lib/money'
import { formatAmount, toSingleLine } from '@/lib/utils'

const FORMAT_ID = 'paypal' as const
const FORMAT_NAME = 'PayPal'

/** How many lines a title row may push the header down. */
const HEADER_SCAN_LINES = 10

/** Each column's label in an English and a Swedish export, as normalizeHeader writes them. */
const LABELS = {
  date: ['date', 'datum'],
  type: ['type', 'typ'],
  status: ['status'],
  currency: ['currency', 'valuta'],
  gross: ['gross', 'brutto'],
  fee: ['fee', 'avgift'],
  net: ['net', 'netto'],
  transactionId: ['transaction id', 'transaktions-id', 'transaktions id', 'transaktionsid'],
  name: ['name', 'namn'],
  balance: ['balance', 'saldo'],
  balanceImpact: ['balance impact', 'saldopaverkan', 'paverkan pa saldo'],
  invoiceNumber: ['invoice number', 'fakturanummer'],
} as const

type Column = keyof typeof LABELS

/** The columns that make a header PayPal's: together they name no bank's file. */
const REQUIRED: Column[] = ['date', 'type', 'status', 'currency', 'gross', 'fee', 'net', 'transactionId']

/** REQUIRED as the refusal names it: every column but the date and the amount is needed too. */
export const PAYPAL_EXPECTED_COLUMNS: ExpectedColumns = {
  date: ['Date', 'Datum'],
  amount: ['Net', 'Netto'],
  required: [['Type', 'Typ'], ['Status'], ['Currency', 'Valuta'], ['Gross', 'Brutto'], ['Fee', 'Avgift'], ['Transaction ID', 'Transaktions-ID']],
  optional: ['Balance', 'Name'],
}

/**
 * A status whose money has not moved (yet): PayPal's own words in an English
 * and a Swedish export, as normalizeHeader writes them. Completed, Refunded,
 * Partially refunded and Reversed are read as moved. Read only for a row whose
 * Balance Impact does not say (movedBalance).
 */
const NOT_MOVED_STATUSES = new Set([
  'pending', 'denied', 'canceled', 'cancelled', 'voided', 'expired', 'unverified', 'created', 'processing', 'error',
  'vantande', 'nekad', 'nekat', 'avbruten', 'avbrutet', 'annullerad', 'makulerad', 'utgangen', 'ej verifierad',
  'under behandling', 'behandlas', 'skapad', 'fel',
])

const MEMO_IMPACT = 'memo'

/** A Balance Impact that moved the balance: Debit and Credit, in English and Swedish. */
const MOVED_IMPACTS = new Set(['debit', 'credit', 'debet', 'kredit'])

/**
 * Whether a row moved PayPal's balance. Its Balance Impact says so when it is
 * a word the parser knows, whatever the status: PayPal's Balance (the previous
 * balance plus Net) moves on a Pending row marked Debit or Credit too. A blank
 * or unknown word falls back to the status, so a row with a Net is never
 * dropped on a guess: one that is not final yet did not move.
 */
function movedBalance(impact: string, status: string): boolean {
  if (impact === MEMO_IMPACT) return false
  if (MOVED_IMPACTS.has(impact)) return true
  return !NOT_MOVED_STATUSES.has(status)
}

type PayPalColumns = Record<Column, number>

interface PayPalHeader {
  /** Index of the header among the file's non-empty lines. */
  lineIndex: number
  delimiter: string
  columns: PayPalColumns
  /** The export is in Swedish: a comma decimal and day-first dates by default. */
  swedish: boolean
}

function columnsOf(cells: string[]): PayPalColumns | null {
  const headers = cells.map(normalizeHeader)
  const columns = Object.fromEntries(
    (Object.keys(LABELS) as Column[]).map((column) => [
      column,
      headers.findIndex((header) => (LABELS[column] as readonly string[]).includes(header)),
    ]),
  ) as PayPalColumns
  return REQUIRED.every((column) => columns[column] !== -1) ? columns : null
}

function findHeader(lines: string[]): PayPalHeader | null {
  for (let lineIndex = 0; lineIndex < Math.min(lines.length, HEADER_SCAN_LINES); lineIndex++) {
    const delimiter = sniffDelimiter(lines[lineIndex])
    const cells = splitCells(lines[lineIndex], delimiter)
    const columns = columnsOf(cells)
    if (columns) {
      const swedish = normalizeHeader(cells[columns.net] ?? '') === 'netto'
      return { lineIndex, delimiter, columns, swedish }
    }
  }
  return null
}

function nonEmptyLines(content: string): string[] {
  return prepareContent(content).split('\n').filter((line) => line.trim() !== '')
}

const SLASH_DATE = /^(\d{1,2})\/(\d{1,2})\/\d{4}$/

/**
 * Whether the file's slash dates put the month first. The dates decide when
 * one has a part above 12; otherwise PayPal's own order for the language: an
 * English (US) export writes MM/DD/YYYY, a Swedish one the day first.
 * `ambiguous`: undecided, and some date reads as two different days.
 */
function slashDateOrder(cells: string[], swedish: boolean): { monthFirst: boolean; ambiguous: boolean } {
  let dayFirst = false
  let monthFirst = false
  let twoWays = false
  for (const cell of cells) {
    const match = SLASH_DATE.exec(cell)
    if (!match) continue
    const [first, second] = [Number(match[1]), Number(match[2])]
    if (first > 12) dayFirst = true
    if (second > 12) monthFirst = true
    if (first <= 12 && second <= 12 && first !== second) twoWays = true
  }
  if (monthFirst !== dayFirst) return { monthFirst, ambiguous: false }
  return { monthFirst: !swedish, ambiguous: twoWays }
}

/** The date part of a cell: a copy may carry a time after the day. */
function dateCell(cell: string | undefined): string {
  return (cell ?? '').trim().split(/[ T]/)[0]
}

const CURRENCY = /^[A-Z]{3}$/

/** "3,50 USD" for the description: formatAmount groups with a no-break space, plain text here. */
function money(amount: number, currency: string): string {
  return `${toSingleLine(formatAmount(Math.abs(amount)))} ${currency}`
}

export const paypalFormat: BankFileFormat = {
  id: FORMAT_ID,
  name: FORMAT_NAME,
  description: 'PayPal activity download, CSV (every currency of the account)',
  fileExtensions: ['.csv'],

  detect(content: string, _filename: string): boolean {
    return findHeader(nonEmptyLines(content)) !== null
  },

  parse(content: string): BankFileParseResult {
    const lines = nonEmptyLines(content)
    const header = findHeader(lines)
    if (!header) {
      return emptyParseResult(
        FORMAT_ID,
        FORMAT_NAME,
        { row: 1, message: 'Kunde inte hitta PayPals kolumner (Datum, Typ, Status, Valuta, Brutto, Avgift, Netto, Transaktions-ID)', severity: 'error' },
        { found: headerLikeCells(prepareContent(content)), expected: PAYPAL_EXPECTED_COLUMNS },
      )
    }

    const { columns, delimiter, swedish } = header
    const { records, unterminated } = splitCsvRecords(lines.slice(header.lineIndex).join('\n'), delimiter)
    if (unterminated) {
      // The file stops inside a quoted field: the download was cut, and the
      // rows after the cut are not in it.
      return emptyParseResult(FORMAT_ID, FORMAT_NAME, {
        row: 0,
        message: 'Filen slutar mitt i ett fält, så nedladdningen från PayPal blev avbruten. Inget importerades. Ladda ner aktiviteten igen.',
        severity: 'error',
      })
    }

    // A cell may hold a line break (a note): a bank row's text is one line.
    const dataRows = records.slice(1).map((record) => record.map(toSingleLine))
    const at = (row: string[], index: number) => (index >= 0 ? row[index] ?? '' : '')
    // One decimal mark for the file, read from its amount cells; a file that
    // proves none writes the mark of its language.
    const decimalMark =
      inferDecimalMark(dataRows.flatMap((row) => [
        at(row, columns.gross), at(row, columns.fee), at(row, columns.net), at(row, columns.balance),
      ])) ?? (swedish ? ',' : '.')
    const dateOrder = slashDateOrder(dataRows.map((row) => dateCell(at(row, columns.date))), swedish)

    const transactions: ParsedBankTransaction[] = []
    const issues: BankFileParseIssue[] = []
    let skippedRows = 0
    // A transaction id names one movement per currency; a repeat imports
    // under the row's content instead of being taken for the first one.
    const seenIds = new Set<string>()

    if (dateOrder.ambiguous) {
      issues.push({
        row: 0,
        message: dateOrder.monthFirst
          ? 'Datumen i filen kan läsas både som månad/dag och dag/månad. De lästes med månaden först, som PayPal skriver dem på engelska. Kontrollera datumen innan du importerar.'
          : 'Datumen i filen kan läsas både som dag/månad och månad/dag. De lästes med dagen först. Kontrollera datumen innan du importerar.',
        severity: 'warning',
      })
    }

    dataRows.forEach((row, index) => {
      // Numbered as the file's lines: any title rows, the header, then the data.
      const rowNumber = header.lineIndex + index + 2
      const status = at(row, columns.status)
      const impact = normalizeHeader(at(row, columns.balanceImpact))
      if (!movedBalance(impact, normalizeHeader(status))) {
        // Nothing moved on the balance (yet): left out on purpose, not unread.
        issues.push({ row: rowNumber, message: `${status || 'Memo'}: inte bokförd hos PayPal, hoppas över`, severity: 'info' })
        skippedRows++
        return
      }

      const rawDate = dateCell(at(row, columns.date))
      const date = normalizeDate(rawDate, dateOrder.monthFirst ? 'MM/DD/YYYY' : undefined)
      const netCell = at(row, columns.net)
      const net = parseSwedishAmount(netCell, decimalMark)
      const currency = at(row, columns.currency).toUpperCase()

      if (!date) {
        issues.push({ row: rowNumber, message: `Ogiltigt datum: ${rawDate}`, severity: 'warning' })
        skippedRows++
        return
      }
      if (net === null) {
        issues.push({ row: rowNumber, message: `Ogiltigt belopp: ${netCell}`, severity: 'warning' })
        skippedRows++
        return
      }
      if (!CURRENCY.test(currency)) {
        issues.push({ row: rowNumber, message: `Saknar valuta: ${at(row, columns.currency)}`, severity: 'warning' })
        skippedRows++
        return
      }
      if (net === 0) {
        issues.push({ row: rowNumber, message: 'Belopp 0, hoppas över', severity: 'info' })
        skippedRows++
        return
      }

      const name = at(row, columns.name)
      const type = at(row, columns.type)
      const parts = [type, name].filter(Boolean)
      if (parts.length === 0) parts.push(FORMAT_NAME)
      const fee = parseSwedishAmount(at(row, columns.fee), decimalMark)
      const gross = parseSwedishAmount(at(row, columns.gross), decimalMark)
      if (fee) {
        parts.push(gross !== null ? `brutto ${money(gross, currency)}, PayPal-avgift ${money(fee, currency)}` : `PayPal-avgift ${money(fee, currency)}`)
      }

      const balanceCell = at(row, columns.balance)
      const balance = balanceCell ? parseSwedishAmount(balanceCell, decimalMark) : null
      const transactionId = at(row, columns.transactionId)
      const stableId = transactionId ? `${transactionId}:${currency}` : undefined
      const repeated = stableId !== undefined && seenIds.has(stableId)
      if (stableId) seenIds.add(stableId)

      transactions.push({
        date,
        description: parts.join(' - '),
        amount: net,
        currency,
        balance,
        reference: at(row, columns.invoiceNumber) || null,
        counterparty: name || null,
        provider_transaction_id: transactionId || null,
        // The stable id the external id is made of (parser.ts): importing an
        // overlapping download again finds the same rows.
        raw_line: repeated ? undefined : stableId,
      })
    })

    return parsedFileResult(FORMAT_ID, FORMAT_NAME, transactions, issues, { total: dataRows.length, skipped: skippedRows })
  },
}
