/**
 * Bank file parser: main entry point
 *
 * Auto-detects Swedish bank file formats and parses to normalized transactions.
 * Supports Nordea, SEB, Swedbank, Handelsbanken CSV and ISO 20022 camt.053 XML.
 */

import * as crypto from 'crypto'
import type { RawTransaction } from '@/types'
import type { BankFileFormat, BankFileFormatId, BankFileParseIssue, BankFileParseResult, ParsedBankTransaction } from './types'

// The format registry and detection live in ./formats (no Node imports) so
// client components (BankFileImportHistory) can name a format without
// pulling this module's `crypto` import into the browser bundle.
import { detectFileFormat, getAllFormats, getFormat } from './formats'
export { detectFileFormat, getAllFormats, getFormat } from './formats'
import { headerLikeCells } from './columns'

/**
 * Parse a bank file with auto-detection or explicit format
 *
 * @param content - File content as string (already decoded)
 * @param filename - Original filename (used for format detection hints)
 * @param formatId - Optional explicit format to use (skips auto-detection)
 */
export function parseBankFile(
  content: string,
  filename: string,
  formatId?: BankFileFormatId
): BankFileParseResult {
  let format: BankFileFormat | undefined

  if (formatId) {
    format = getFormat(formatId)
    if (!format) {
      return {
        format: formatId,
        format_name: 'Unknown',
        transactions: [],
        date_from: null,
        date_to: null,
        issues: [{ row: 0, message: `Okänt format: ${formatId}`, severity: 'error' }],
        stats: { total_rows: 0, parsed_rows: 0, skipped_rows: 0, total_income: 0, total_expenses: 0 },
      }
    }

    const explicitResult = format.parse(content)
    if (explicitResult.transactions.length > 0 || formatId === 'generic_csv') {
      // A working explicit parse is never overridden. generic_csv is also
      // exempt: it is the manual column-mapping escape hatch and its default
      // mapping legitimately parses 0 rows before the user maps columns.
      return explicitResult
    }

    // The explicit choice parsed nothing: fall back to auto-detection so an
    // explicitly selected bank is never WORSE than "Automatisk identifiering".
    // detectFileFormat can never return generic_csv (its detect() is always
    // false), so this cannot reroute the UI into the mapping flow.
    const detected = detectFileFormat(content, filename)
    if (detected && detected.id !== formatId) {
      const detectedResult = detected.parse(content)
      if (detectedResult.transactions.length > 0) {
        return {
          ...detectedResult,
          issues: [
            {
              row: 0,
              message: `Filen matchade inte det valda formatet (${format.name}) och tolkades i stället som ${detected.name}.`,
              severity: 'info',
            },
            ...detectedResult.issues,
          ],
        }
      }
    }

    return explicitResult
  } else {
    format = detectFileFormat(content, filename) || undefined
    if (!format) {
      // Say what IS supported, so a user holding a camt.053 statement or a
      // bank CSV knows the file, not the import, is the problem (crm#1160).
      const csvFormats = getAllFormats()
        .filter(f => f.id !== 'generic_csv' && f.id !== 'camt053')
        .map(f => f.name)
      // Name the columns the file has (its most header-like row, past any
      // heading rows above it); the raw first line only when it has none.
      const found = headerLikeCells(content)
      const firstLine = content.split('\n')[0]?.substring(0, 80) || ''
      const seen = found.length > 0 ? `Kolumner i filen: ${found.join(', ')}.` : `Första raden: "${firstLine}".`
      return {
        format: 'generic_csv',
        format_name: 'Unknown',
        transactions: [],
        date_from: null,
        date_to: null,
        issues: [{
          row: 0,
          message: `Kunde inte identifiera bankformatet. Stödda format: CSV- och Excel-exporter från ${csvFormats.join(', ')} samt kontoutdrag i ISO 20022 camt.053 (XML, oavsett filändelse). ${seen} En bankfil behöver minst en datumkolumn och en beloppskolumn. Välj bank manuellt eller använd "Annan CSV".`,
          severity: 'error',
        }],
        stats: { total_rows: 0, parsed_rows: 0, skipped_rows: 0, total_income: 0, total_expenses: 0 },
      }
    }
  }

  return format.parse(content)
}

/**
 * The rows of a file its parser could not read, each a warning on its own row.
 * A lost bank row is a hole in the books, so a door that imports the rest says
 * which. A row left out on purpose (pending, preliminary) is no warning: the
 * booked version arrives in a later statement.
 */
export function unreadRows(result: BankFileParseResult): BankFileParseIssue[] {
  return result.issues.filter((issue) => issue.severity === 'warning' && issue.row > 0)
}

/**
 * What a parser warns about the file as a whole rather than a row (row 0),
 * such as dates that read both month first and day first. The app shows them
 * on the preview; a door whose caller saw none returns them with the result.
 */
export function fileWarnings(result: BankFileParseResult): BankFileParseIssue[] {
  return result.issues.filter((issue) => issue.severity === 'warning' && issue.row <= 0)
}

/**
 * Generate a stable external_id for a parsed bank transaction.
 *
 * For CSV files: SHA-256 of (format + date + description + amount + row_index)
 * For camt.053: Uses the entry reference from the XML if available
 *
 * Two identical transactions on the same day will get different IDs due to row_index.
 */
export function generateExternalId(
  tx: ParsedBankTransaction,
  formatId: BankFileFormatId,
  rowIndex: number
): string {
  // For camt.053, prefer the raw_line which contains the entry reference
  if (formatId === 'camt053' && tx.raw_line && !tx.raw_line.startsWith('camt053_entry_')) {
    return `camt053_${tx.raw_line}`
  }

  // Wise carries the stable transfer ID (TRANSFER-…, PLAN_ORDER-…, plus a
  // `-fee` suffix for fee rows) in raw_line: use it so re-importing the same
  // statement dedups exactly instead of relying on the row hash.
  if (formatId === 'wise' && tx.raw_line) {
    return `wise_${tx.raw_line}`
  }

  if (formatId === 'wise_statement' && tx.raw_line) {
    return `wise_${tx.raw_line}`
  }

  // PayPal: the transaction id and the row's currency (formats/paypal.ts).
  if (formatId === 'paypal' && tx.raw_line) {
    return `paypal_${tx.raw_line}`
  }

  // Pleo: the expense id, when the export has the column (formats/pleo.ts).
  if (formatId === 'pleo' && tx.raw_line) {
    return `pleo_${tx.raw_line}`
  }

  // For CSV formats, create a composite hash
  const composite = `${formatId}|${tx.date}|${tx.description}|${tx.amount}|${rowIndex}`
  const hash = crypto.createHash('sha256').update(composite).digest('hex').substring(0, 16)
  return `${formatId}_${hash}`
}

/**
 * A parsed file row as the ingest contract takes it. The one mapping for the
 * dashboard import and v1, so neither drops a field the parser read.
 *
 * `import_source` is load-bearing, not cosmetic: isImportedTransaction()
 * reads it to keep imported rows ignore-only, and ingest's cross-channel and
 * hand-entered dedup mirrors are gated on the batch being an import feed.
 */
export function toRawTransaction(
  tx: ParsedBankTransaction,
  formatId: BankFileFormatId,
  rowIndex: number
): RawTransaction {
  return {
    external_id: generateExternalId(tx, formatId, rowIndex),
    date: tx.date,
    description: tx.description,
    amount: tx.amount,
    currency: tx.currency || 'SEK',
    reference: tx.reference || null,
    merchant_name: tx.counterparty || null,
    import_source: formatId === 'camt053' ? 'camt053' : `csv_${formatId}`,
    value_date: tx.value_date || null,
    end_to_end_id: tx.end_to_end_id || null,
    provider_transaction_id: tx.provider_transaction_id || null,
    counterparty_iban: tx.counterparty_iban || null,
    bank_transaction_code: tx.bank_transaction_code || null,
    // The file's running balance (Saldo / Bokfört saldo). Every parser reads
    // it; without this line no bank-file row ever stored it (crm#1491).
    balance_after: tx.balance ?? null,
  }
}

/**
 * Generate a file hash for dedup of the same file being uploaded twice
 */
export function generateFileHash(content: string): string {
  return crypto.createHash('sha256').update(content).digest('hex')
}
