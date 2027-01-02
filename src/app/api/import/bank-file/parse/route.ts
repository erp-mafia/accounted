import { NextResponse } from 'next/server'
import { parseBankFile, generateFileHash, detectFileFormat } from '@/lib/import/bank-file/parser'
import { detectSkattekontoFile } from '@/lib/import/skattekonto-file/parser'
import { detectBgMax } from '@/lib/import/bgmax/parser'
import { detectCamt054 } from '@/lib/import/camt054/parser'
import { decodeBankFile } from '@/lib/import/bank-file/workbook'
import { UnreadableWorkbookError } from '@/lib/import/shared/workbook-reader'
import { unrecognizedColumnsMessages } from '@/lib/import/bank-file/columns'
import { withRouteContext } from '@/lib/api/with-route-context'
import { readFormOr400 } from '@/lib/api/read-form'
import { errorResponse, errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { dbError } from '@/lib/errors/db-error'
import type { BankFileFormatId } from '@/lib/import/bank-file/types'
import { getErrorMessage as getUserErrorMessage } from '@/lib/errors/get-error-message'
import { loadFileAccountMatch, type FileAccountMatch } from '@/lib/cash-accounts/file-account'
import { dominantCurrency } from '@/lib/import/bank-file/currency-summary'
import { archiveBankFileOriginal } from '@/lib/import/bank-file/arrival'

/**
 * The step a parse was on when it threw. The error's own message can come out
 * of the log redaction whole ("Bad compressed size: 693 != 1702240364" reads
 * like a personnummer), so the step and the error's name are what point to it.
 */
type ParseStage = 'decode' | 'detect' | 'parse' | 'preview'

/**
 * POST /api/import/bank-file/parse
 *
 * Accepts a bank file (CSV/XML, or an Excel workbook: .xls/.xlsx) via
 * FormData, auto-detects format, and returns a parsed transactions preview
 * with duplicate detection. A workbook is converted to semicolon text first
 * and returned as `file_content`, the text the manual column mapping reads.
 * A workbook the reader cannot open is refused (BANK_FILE_WORKBOOK_UNREADABLE);
 * a 500 is left for a fault on our side.
 * The file itself is archived here as the import's original
 * (lib/import/bank-file/arrival.ts).
 */
export const POST = withRouteContext(
  'bank_file.parse',
  async (request, ctx) => {
    const { supabase, companyId, log, requestId } = ctx

    const read = await readFormOr400(request, log, requestId)
    if (!read.ok) return read.response
    const formData = read.form
    const file = formData.get('file') as File | null
    const formatOverride = formData.get('format') as BankFileFormatId | null

    if (!file) {
      return errorResponseFromCode('BANK_FILE_NO_FILE', log, { requestId })
    }

    if (file.size > 10 * 1024 * 1024) {
      return errorResponseFromCode('BANK_FILE_TOO_LARGE', log, {
        requestId,
        details: { sizeMb: +(file.size / 1024 / 1024).toFixed(1) },
      })
    }

    const opLog = log.child({ filename: file.name, sizeBytes: file.size })

    let stage: ParseStage = 'decode'
    try {
      const arrayBuffer = await file.arrayBuffer()
      const { content, converted, unsupportedPdf } = await decodeBankFile(arrayBuffer, file.name)
      if (unsupportedPdf) {
        return errorResponseFromCode('BANK_FILE_PDF_UNSUPPORTED', opLog, { requestId })
      }
      stage = 'detect'

      // A deposit specification (Bankgirot's BG Max, or the bank's camt.054
      // notification of incoming payments) is not a statement: its deposits
      // are bank rows that already exist, so it never creates rows. The
      // wizard sends it to the deposit-specification route, which attaches
      // each deposit's payments to its row (crm#1170, crm#1883). No format
      // override reaches past this: parsed as a statement it would only
      // create rows that double the deposits.
      if (detectBgMax(content) || detectCamt054(content)) {
        return errorResponseFromCode('BANK_FILE_DEPOSIT_SPEC_DETECTED', opLog, { requestId })
      }

      const fileHash = generateFileHash(content)

      const { data: existingImport, error: existingError } = await supabase
        .from('bank_file_imports')
        .select('id, status, imported_count, created_at')
        .eq('company_id', companyId)
        .eq('file_hash', fileHash)
        .maybeSingle()
      // An unread earlier import is not "never imported": the duplicate refusal would not be given.
      if (existingError) return errorResponse(dbError(existingError, 'bank_file_imports read failed'), opLog, { requestId })

      if (existingImport && existingImport.status === 'completed') {
        return errorResponseFromCode('BANK_FILE_DUPLICATE', opLog, {
          requestId,
          details: {
            importId: existingImport.id,
            importedCount: existingImport.imported_count,
            importedAt: existingImport.created_at,
          },
        })
      }

      // A skattekontoutdrag is not a bank statement: its rows belong on the
      // skattekonto (1630), not on a bank account. Redirect the user to the
      // dedicated importer. An explicit format override still forces a bank
      // parse as the escape hatch.
      if (!formatOverride && detectSkattekontoFile(content, file.name)) {
        return errorResponseFromCode('BANK_FILE_SKATTEKONTO_DETECTED', opLog, { requestId })
      }

      const detectedFormat = formatOverride
        ? null
        : detectFileFormat(content, file.name)

      stage = 'parse'
      const parseResult = parseBankFile(content, file.name, formatOverride || undefined)
      stage = 'preview'

      // The bank's parser found none of its columns (crm#1236): say which
      // columns the file has and which it needs, not an empty preview.
      if (parseResult.transactions.length === 0 && parseResult.unrecognized_columns) {
        const columns = parseResult.unrecognized_columns
        const messages = unrecognizedColumnsMessages(parseResult.format_name, columns)
        return errorResponseFromCode('BANK_FILE_COLUMNS_UNRECOGNIZED', opLog, {
          requestId,
          messageSv: messages.sv,
          messageEn: messages.en,
          details: {
            format: parseResult.format,
            found_columns: columns.found,
            expected_columns: columns.expected,
          },
        })
      }

      // Keep the statement as it came: execute receives only the parsed rows,
      // so this is the one request that holds the file. Keyed by file_hash,
      // so previewing the same file again reuses the object; execute records
      // the arrival when the rows enter. A file with nothing to import is not
      // kept (generic CSV is mapped in the browser, so it always is).
      // Best effort: never fails the preview.
      if (parseResult.transactions.length > 0 || parseResult.format === 'generic_csv') {
        await archiveBankFileOriginal(supabase, {
          companyId, fileHash, filename: file.name, bytes: arrayBuffer, mime: file.type,
        })
      }

      // The cash account the file's own account already is (crm#1204): the
      // wizard pre-selects it and execute refuses any other. Advisory here: a
      // failed read leaves the choice to the user, and execute reads again.
      let accountMatch: FileAccountMatch | null = null
      try {
        accountMatch = await loadFileAccountMatch(
          supabase, companyId, parseResult.account, dominantCurrency(parseResult.transactions),
        )
      } catch (err) {
        opLog.warn('bank file account match failed', err as Error)
      }

      // Per-row duplicate detection deliberately does NOT live here: the
      // wizard calls POST /api/import/bank-file/check-duplicates after every
      // (re-)parse, including the client-side generic_csv re-parse that never
      // hits this route. The old existing_transaction_count field (a raw count
      // of ALL transactions in the date range) was consumed by nothing and has
      // been removed.
      return NextResponse.json({
        data: {
          parse_result: parseResult,
          detected_format: detectedFormat?.id || formatOverride || null,
          detected_format_name: detectedFormat?.name || parseResult.format_name,
          file_hash: fileHash,
          filename: file.name,
          // The text a workbook or a PDF statement was read as, for the
          // client-side column mapping; null for a text file, which the
          // client decodes itself.
          file_content: converted ? content : null,
          account_match: accountMatch,
          headers: parseResult.format === 'generic_csv'
            ? content.split('\n')[0]?.split(',').map((h) => h.trim()) || []
            : null,
        },
      })
    } catch (err) {
      // A workbook the reader cannot open is the file's problem: a refusal
      // that says what to do, not a server fault.
      if (err instanceof UnreadableWorkbookError) {
        // Its message is the reader's reason with the numbers masked.
        const errorClass = err.cause instanceof Error ? err.cause.name : typeof err.cause
        opLog.warn('bank file workbook unreadable', err, { errorClass })
        return errorResponseFromCode('BANK_FILE_WORKBOOK_UNREADABLE', opLog, { requestId })
      }
      // The serialized error keeps its name (the class) through the redaction.
      opLog.error('bank file parse failed', err as Error, { stage })
      return errorResponseFromCode('BANK_FILE_PARSE_FAILED', opLog, {
        requestId,
        details: { reason: err instanceof Error ? getUserErrorMessage(err) : 'unknown' },
      })
    }
  },
)
