/**
 * Handelsbanken account history: the CSV download and the Excel export
 * (Handelsbanken_Account_Transactions_<date>.xlsx), which ../workbook.ts reads
 * into the same semicolon text.
 *
 * Format: Semicolon-delimited, comma decimal separator
 * Columns: Reskontradatum, Transaktionsdatum, Text, Belopp, Saldo (a card
 * account's history has no Saldo)
 * English labels read: Ledger date (Handelsbanken's own English for
 * reskontradatum, the ledgerDate of its account API), Transaction date, Text
 * or Description, Amount, Balance
 * Date format: YYYY-MM-DD
 * Encoding: UTF-8 or Windows-1252
 *
 * Notes:
 * - Real Handelsbanken exports may prepend metadata rows (account number, period,
 *   balance) before the column header, so we scan the first lines for the header
 *   rather than assuming it is line 0.
 * - Fields may be double-quoted and a quoted "Text" field can itself contain a
 *   semicolon, so we use the quote-aware parseCSVLine rather than split(';').
 * - Negative amounts may use a Unicode minus (U+2212) or dash; parseSwedishAmount
 *   (lib/money.ts, shared by every importer) reads those as the sign.
 * - Filter rows with "Prel" prefix (preliminary/pending transactions).
 * - Of the two date columns we emit Reskontradatum, the booking date; see the
 *   primaryDateIdx comment below for why the transaction date is wrong here.
 */

import type { BankFileFormat, BankFileParseResult, ParsedBankTransaction, BankFileParseIssue } from '../types'
import { prepareContent } from '../../shared/encoding'
import { preambleAccountIdentity } from '../account-identity'
import { headerLikeCells, unrecognizedColumnsMessages, type ExpectedColumns } from '../columns'
import { normalizeDate } from '../date-utils'
import { parseCSVLine } from './nordea'
import { parseSwedishAmount } from '@/lib/money'

// How many leading lines to scan for the header (allows for a metadata preamble)
const HEADER_SCAN_LIMIT = 15

/** The columns this parser reads, for the error when a file has none of them. */
export const HANDELSBANKEN_EXPECTED_COLUMNS: ExpectedColumns = {
  date: ['Reskontradatum', 'Transaktionsdatum', 'Ledger date'],
  amount: ['Belopp', 'Amount'],
  required: [],
  optional: ['Text', 'Saldo'],
}

// Header labels, lower case, Swedish and English.
const BOOKING_DATE_LABELS = ['reskontradatum', 'ledger date']
const TRANSACTION_DATE_LABELS = ['transaktionsdatum', 'transaction date']
const AMOUNT_LABELS = ['belopp', 'amount']
const BALANCE_LABELS = ['saldo', 'balance']

function mentions(text: string, labels: string[]): boolean {
  return labels.some((label) => text.includes(label))
}

/**
 * Check if a line is the Handelsbanken transaction header: semicolon-delimited
 * and carrying a Handelsbanken date column plus the amount column. Specific
 * enough not to steal SEB / Nordea Företag / ICA / Skandia files, which use
 * different date labels (bokföringsdag, valutadag, datum).
 *
 * Handelsbanken names its booking date Reskontradatum, in English Ledger date.
 * A header with a Bokföringsdag/Bokföringsdatum column beside
 * Transaktionsdatum and no Reskontradatum is Länsförsäkringar's (crm#1236):
 * read as Handelsbanken it would be dated on the transaction date and lose
 * its Meddelande text. An English header needs Ledger date: Transaction date
 * and Amount alone are any bank's.
 */
function isHandelsbankenHeader(line: string): boolean {
  const lower = line.toLowerCase()
  if (!lower.includes(';')) return false
  const hasReskontra = mentions(lower, BOOKING_DATE_LABELS)
  if (!hasReskontra && /bokf(ö|o)ringsda(g|tum)/.test(lower)) return false
  const hasDate = hasReskontra || lower.includes('transaktionsdatum')
  return hasDate && mentions(lower, AMOUNT_LABELS)
}

export const handelsbankenFormat: BankFileFormat = {
  id: 'handelsbanken',
  name: 'Handelsbanken',
  description: 'Handelsbanken CSV or Excel export (Swedish or English headers)',
  fileExtensions: ['.csv', '.txt', '.xlsx'],

  detect(content: string, _filename: string): boolean {
    const prepared = prepareContent(content)
    const lines = prepared.split('\n')
    return lines.slice(0, HEADER_SCAN_LIMIT).some(isHandelsbankenHeader)
  },

  parse(content: string): BankFileParseResult {
    const prepared = prepareContent(content)
    const lines = prepared.split('\n').filter((line) => line.trim() !== '')

    const transactions: ParsedBankTransaction[] = []
    const issues: BankFileParseIssue[] = []
    let skippedRows = 0

    const emptyResult = (
      issue: BankFileParseIssue,
      columns?: BankFileParseResult['unrecognized_columns'],
    ): BankFileParseResult => ({
      format: 'handelsbanken',
      format_name: 'Handelsbanken',
      transactions: [],
      date_from: null,
      date_to: null,
      issues: [issue],
      ...(columns ? { unrecognized_columns: columns } : {}),
      stats: { total_rows: 0, parsed_rows: 0, skipped_rows: 0, total_income: 0, total_expenses: 0 },
    })

    // Find the header row, skipping any metadata preamble.
    let headerLineIdx = -1
    for (let i = 0; i < Math.min(lines.length, HEADER_SCAN_LIMIT); i++) {
      if (isHandelsbankenHeader(lines[i])) {
        headerLineIdx = i
        break
      }
    }

    if (headerLineIdx === -1) {
      // Say which columns the file has, as BANK_FILE_COLUMNS_UNRECOGNIZED.
      const columns = { found: headerLikeCells(prepared), expected: HANDELSBANKEN_EXPECTED_COLUMNS }
      return emptyResult(
        { row: 0, message: unrecognizedColumnsMessages('Handelsbanken', columns).sv, severity: 'error' },
        columns,
      )
    }

    const headers = parseCSVLine(lines[headerLineIdx], ';').map((h) =>
      h.trim().toLowerCase().replace(/"/g, '')
    )

    const reskontraIdx = headers.findIndex((h) => mentions(h, BOOKING_DATE_LABELS))
    const txDateIdx = headers.findIndex((h) => mentions(h, TRANSACTION_DATE_LABELS))
    const descIdx = headers.findIndex((h) => h === 'text' || h.includes('beskrivning') || h === 'description')
    const amountIdx = headers.findIndex((h) => mentions(h, AMOUNT_LABELS))
    const balanceIdx = headers.findIndex((h) => mentions(h, BALANCE_LABELS))

    // Prefer reskontradatum (the bank's booking date) over transaktionsdatum
    // (the card-swipe date), falling back to whichever column exists.
    //
    // The two differ on card purchases (swiped the 14th, booked the 16th) and
    // the emitted date is NOT cosmetic: it feeds generateExternalId and the
    // exact-date content-dedup bucket (contentBucketKey). The PSD2 / Enable
    // Banking feed for the same account keys every row on the ASPSP's
    // booking_date and cannot be moved off it (Berlin Group exposes no stable
    // transaction date, and the value_date path caused the June 2026 fleet-wide
    // re-import; see extensions/general/enable-banking/lib/sync.ts). So a CSV
    // row dated on transaktionsdatum lands in a different bucket than the feed
    // row for the same affärshändelse, no dedup layer looks across days, and
    // both rows insert as duplicates.
    //
    // Booking date is also what the Saldo column ties to: dating the row on the
    // swipe date desynchronizes the 19xx balance from the bank statement.
    const primaryDateIdx = reskontraIdx >= 0 ? reskontraIdx : txDateIdx

    if (primaryDateIdx === -1 || amountIdx === -1) {
      return emptyResult({
        row: headerLineIdx + 1,
        message: 'Could not identify required columns',
        severity: 'error',
      })
    }

    for (let i = headerLineIdx + 1; i < lines.length; i++) {
      const line = lines[i].trim()
      if (!line) continue

      const fields = parseCSVLine(line, ';').map((f) => f.trim().replace(/^"|"$/g, ''))

      const date = fields[primaryDateIdx]
      const description = descIdx >= 0 ? fields[descIdx] : 'Unknown'
      const amountStr = fields[amountIdx]
      const balanceStr = balanceIdx >= 0 ? fields[balanceIdx] : undefined

      // Skip preliminary transactions
      if (description?.toLowerCase().startsWith('prel')) {
        skippedRows++
        continue
      }

      if (!date || !amountStr) {
        const missing = []
        if (!date) missing.push('datum')
        if (!amountStr) missing.push('belopp')
        issues.push({ row: i + 1, message: `Saknar ${missing.join(' och ')}`, severity: 'warning' })
        skippedRows++
        continue
      }

      const amount = parseSwedishAmount(amountStr) ?? NaN
      if (isNaN(amount)) {
        issues.push({ row: i + 1, message: `Invalid amount: ${amountStr}`, severity: 'warning' })
        skippedRows++
        continue
      }

      const normalizedDate = normalizeDate(date)
      if (!normalizedDate) {
        issues.push({ row: i + 1, message: `Invalid date: ${date}`, severity: 'warning' })
        skippedRows++
        continue
      }

      const balance = balanceStr ? (parseSwedishAmount(balanceStr) ?? NaN) : null

      transactions.push({
        date: normalizedDate,
        description: (description || 'Unknown').trim(),
        amount,
        currency: null,
        balance: isNaN(balance as number) ? null : balance,
        reference: null,
        counterparty: null,
        raw_line: line,
      })
    }

    const dates = transactions.map((t) => t.date).sort()

    return {
      format: 'handelsbanken',
      format_name: 'Handelsbanken',
      transactions,
      // The "Kontonummer" line above the header (crm#1204).
      account: preambleAccountIdentity(lines, headerLineIdx),
      date_from: dates[0] || null,
      date_to: dates[dates.length - 1] || null,
      issues,
      stats: {
        total_rows: lines.length - headerLineIdx - 1,
        parsed_rows: transactions.length,
        skipped_rows: skippedRows,
        total_income: Math.round(transactions.filter((t) => t.amount > 0).reduce((s, t) => s + t.amount, 0) * 100) / 100,
        total_expenses: Math.round(transactions.filter((t) => t.amount < 0).reduce((s, t) => s + t.amount, 0) * 100) / 100,
      },
    }
  },
}
