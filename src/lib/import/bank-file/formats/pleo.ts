/**
 * Pleo expense export parser (CSV or Excel)
 *
 * A file Pleo exports for an accounting system it has no integration with:
 * one row per expense on the company's Pleo wallet. Pleo names the columns
 * after its data points ("Data points for custom export file" in its help
 * centre): Settled date, Settled amount, Settled currency, Authorised date,
 * Authorised amount, Authorised currency, Merchant name, Note, Expense ID,
 * Receipt Number and others, and Pleo's own article on settlement says an
 * export carries both the authorised and the settled date, amount and
 * currency. The format is read by those names, so a custom format whose
 * columns are named after their data points is read without a column mapping.
 *
 * Format: CSV with the delimiter Pleo's format setting chose, sniffed from the
 * header line, or Excel, which reaches this parser as semicolon text with a
 * decimal comma (../workbook.ts). The decimal mark is read from the amount
 * cells themselves.
 *
 * Columns read:
 *   date          Settled date: Pleo says to reconcile on the settled date
 *                 and amount, since settlement is the final transaction.
 *                 Authorised date only when the file has no Settled date.
 *   amount        Settled amount, in Settled currency: the final amount on
 *                 the wallet. Pleo lists an expense as negative and a refund
 *                 as positive by default; the import wizard's card sign check
 *                 still decides per file ("List expenses as positive").
 *   description   Merchant name (or Category name, for a row without a
 *                 merchant), then Note, then the authorised amount and
 *                 currency when the purchase was made in another currency.
 *   counterparty  Merchant name
 *   stable id     Expense ID, else Receipt Number: Pleo's own id of the
 *                 expense, so an overlapping export imports the same rows
 *                 once (parser.ts).
 * Not read: Pleo's coding (Account number, Tax code, Tax amount: a row is
 * booked in Accounted with its receipt, as every card row is), and the people,
 * team and review columns.
 *
 * Refused rather than guessed:
 * - A file in which one expense id stands on two rows: Pleo's multiple-line
 *   layout splits each expense into a debit and a credit line, and reading
 *   both would count every purchase twice.
 * - A download cut inside a quoted field.
 * A row with an authorised amount but no settled amount has not settled yet:
 * it is left out on purpose (its final amount arrives in a later export).
 */

import type { BankFileFormat, BankFileParseIssue, BankFileParseResult, ParsedBankTransaction } from '../types'
import { prepareContent } from '../../shared/encoding'
import { normalizeDate, slashDateOrder } from '../date-utils'
import { emptyParseResult, headerLikeCells, normalizeHeader, parsedFileResult, sniffDelimiter, splitCells, type ExpectedColumns } from '../columns'
import { splitCsvRecords } from '@/lib/csv-records'
import { inferDecimalMark, parseSwedishAmount, roundOre } from '@/lib/money'
import { formatAmount, toSingleLine } from '@/lib/utils'

const FORMAT_ID = 'pleo' as const
const FORMAT_NAME = 'Pleo'

/** How many lines a title row may push the header down. */
const HEADER_SCAN_LINES = 10

/** Each column's label as normalizeHeader writes it; Pleo spells authorised with an s. */
const LABELS = {
  settledDate: ['settled date'],
  authorisedDate: ['authorised date', 'authorized date'],
  settledAmount: ['settled amount'],
  settledCurrency: ['settled currency'],
  authorisedAmount: ['authorised amount', 'authorized amount'],
  authorisedCurrency: ['authorised currency', 'authorized currency'],
  merchant: ['merchant name'],
  note: ['note'],
  category: ['category name'],
  expenseId: ['expense id'],
  receiptNumber: ['receipt number'],
} as const

type Column = keyof typeof LABELS
type PleoColumns = Record<Column, number>

/** The columns that make a header Pleo's, besides a date: together they name no bank's file. */
const REQUIRED: Column[] = ['settledAmount', 'settledCurrency', 'merchant']

/** REQUIRED as the refusal names it. */
export const PLEO_EXPECTED_COLUMNS: ExpectedColumns = {
  date: ['Settled date', 'Authorised date'],
  amount: ['Settled amount'],
  required: [['Settled currency'], ['Merchant name']],
  optional: ['Note', 'Authorised amount', 'Authorised currency', 'Expense ID'],
}

interface PleoHeader {
  /** Index of the header among the file's non-empty lines. */
  lineIndex: number
  delimiter: string
  columns: PleoColumns
}

function columnsOf(cells: string[]): PleoColumns | null {
  const headers = cells.map(normalizeHeader)
  const columns = Object.fromEntries(
    (Object.keys(LABELS) as Column[]).map((column) => [
      column,
      headers.findIndex((header) => (LABELS[column] as readonly string[]).includes(header)),
    ]),
  ) as PleoColumns
  if (!REQUIRED.every((column) => columns[column] !== -1)) return null
  return columns.settledDate !== -1 || columns.authorisedDate !== -1 ? columns : null
}

function findHeader(lines: string[]): PleoHeader | null {
  for (let lineIndex = 0; lineIndex < Math.min(lines.length, HEADER_SCAN_LINES); lineIndex++) {
    const delimiter = sniffDelimiter(lines[lineIndex])
    const columns = columnsOf(splitCells(lines[lineIndex], delimiter))
    if (columns) return { lineIndex, delimiter, columns }
  }
  return null
}

function nonEmptyLines(content: string): string[] {
  return prepareContent(content).split('\n').filter((line) => line.trim() !== '')
}

/** The date part of a cell: an export may carry a time after the day. */
function dateCell(cell: string | undefined): string {
  return (cell ?? '').trim().split(/[ T]/)[0]
}

const CURRENCY = /^[A-Z]{3}$/

/** A file whose header names none of the columns: refused with the columns it has and the ones the format needs. */
function unrecognized(content: string): BankFileParseResult {
  return emptyParseResult(
    FORMAT_ID,
    FORMAT_NAME,
    { row: 1, message: 'Kunde inte hitta Pleos kolumner (Settled date, Settled amount, Settled currency, Merchant name)', severity: 'error' },
    { found: headerLikeCells(prepareContent(content)), expected: PLEO_EXPECTED_COLUMNS },
  )
}

export const pleoFormat: BankFileFormat = {
  id: FORMAT_ID,
  name: FORMAT_NAME,
  description: 'Pleo expense export, CSV or Excel (columns named after Pleo\'s data points)',
  fileExtensions: ['.csv', '.xls', '.xlsx'],
  detect: (content) => findHeader(nonEmptyLines(content)) !== null,

  parse(content: string): BankFileParseResult {
    const lines = nonEmptyLines(content)
    const header = findHeader(lines)
    if (!header) return unrecognized(content)

    const { columns, delimiter } = header
    const { records, unterminated } = splitCsvRecords(lines.slice(header.lineIndex).join('\n'), delimiter)
    if (unterminated) {
      // The file stops inside a quoted field: the download was cut, and the
      // rows after the cut are not in it.
      return emptyParseResult(FORMAT_ID, FORMAT_NAME, {
        row: 0,
        message: 'Filen slutar mitt i ett fält, så exporten från Pleo blev avbruten. Inget importerades. Exportera filen igen.',
        severity: 'error',
      })
    }

    // A cell may hold a line break (a note): a bank row's text is one line.
    const dataRows = records.slice(1).map((record) => record.map(toSingleLine))
    const at = (row: string[], index: number) => (index >= 0 ? row[index] ?? '' : '')
    const idOf = (row: string[]) => at(row, columns.expenseId) || at(row, columns.receiptNumber)

    const ids = dataRows.map(idOf).filter((id) => id !== '')
    if (new Set(ids).size < ids.length) {
      // Pleo's multiple-line layout: each expense as a debit and a credit
      // line. Read as rows of the wallet, every purchase would count twice.
      return emptyParseResult(FORMAT_ID, FORMAT_NAME, {
        row: 0,
        message: 'Samma utgift står på flera rader i filen, så exporten är inställd på flera rader per utgift. Inget importerades. Välj en rad per utgift i Pleos exportformat och exportera igen.',
        severity: 'error',
      })
    }

    const dateColumn = columns.settledDate !== -1 ? columns.settledDate : columns.authorisedDate
    // One decimal mark for the file, read from its amount cells. A CSV that
    // proves none (whole amounts only) is read by its delimiter: a comma file
    // writes a point, a semicolon file (and the Excel text) a comma.
    const decimalMark =
      inferDecimalMark(dataRows.flatMap((row) => [at(row, columns.settledAmount), at(row, columns.authorisedAmount)])) ??
      (delimiter === ',' ? '.' : ',')
    // Slash dates are read day first, as Pleo writes them in Europe, unless
    // the file's own dates show the month first.
    const dateOrder = slashDateOrder(dataRows.map((row) => dateCell(at(row, dateColumn))), true)

    const transactions: ParsedBankTransaction[] = []
    const issues: BankFileParseIssue[] = []
    let skippedRows = 0

    if (dateOrder.ambiguous) {
      issues.push({
        row: 0,
        message: 'Datumen i filen kan läsas både som dag/månad och månad/dag. De lästes med dagen först. Kontrollera datumen innan du importerar.',
        severity: 'warning',
      })
    }

    dataRows.forEach((row, index) => {
      // Numbered as the file's lines: any title rows, the header, then the data.
      const rowNumber = header.lineIndex + index + 2
      const amountCell = at(row, columns.settledAmount)
      if (amountCell === '' && at(row, columns.authorisedAmount) !== '') {
        // Authorised but not settled: the final amount is not known yet, and
        // a later export carries the row. Left out on purpose, not unread.
        issues.push({ row: rowNumber, message: 'Inte slutförd hos Pleo än (inget Settled amount), hoppas över', severity: 'info' })
        skippedRows++
        return
      }

      const rawDate = dateCell(at(row, dateColumn))
      const date = normalizeDate(rawDate, dateOrder.monthFirst ? 'MM/DD/YYYY' : undefined)
      const amount = parseSwedishAmount(amountCell, decimalMark)
      const currency = at(row, columns.settledCurrency).toUpperCase()

      if (!date) {
        issues.push({ row: rowNumber, message: `Ogiltigt datum: ${rawDate}`, severity: 'warning' })
        skippedRows++
        return
      }
      if (amount === null) {
        issues.push({ row: rowNumber, message: `Ogiltigt belopp: ${amountCell}`, severity: 'warning' })
        skippedRows++
        return
      }
      if (!CURRENCY.test(currency)) {
        issues.push({ row: rowNumber, message: `Saknar valuta: ${at(row, columns.settledCurrency)}`, severity: 'warning' })
        skippedRows++
        return
      }
      if (amount === 0) {
        // Nothing moved on the wallet: left out on purpose, not unread.
        issues.push({ row: rowNumber, message: 'Belopp 0, hoppas över', severity: 'info' })
        skippedRows++
        return
      }

      const merchant = at(row, columns.merchant)
      const note = at(row, columns.note)
      const parts = [merchant || at(row, columns.category) || FORMAT_NAME]
      if (note && !parts[0].includes(note)) parts.push(note)
      const authorisedCurrency = at(row, columns.authorisedCurrency).toUpperCase()
      const authorisedAmount = parseSwedishAmount(at(row, columns.authorisedAmount), decimalMark)
      if (CURRENCY.test(authorisedCurrency) && authorisedCurrency !== currency && authorisedAmount) {
        // formatAmount groups thousands with a no-break space: plain text here.
        parts.push(`${toSingleLine(formatAmount(Math.abs(authorisedAmount)))} ${authorisedCurrency}`)
      }

      const id = idOf(row)
      transactions.push({
        date,
        description: parts.join(' - '),
        amount: roundOre(amount),
        currency,
        balance: null,
        reference: null,
        counterparty: merchant || null,
        provider_transaction_id: id || null,
        // The stable id the external id is made of (parser.ts); a row
        // without one is told apart by its content and place in the file.
        raw_line: id || undefined,
      })
    })

    return parsedFileResult(FORMAT_ID, FORMAT_NAME, transactions, issues, { total: dataRows.length, skipped: skippedRows })
  },
}
