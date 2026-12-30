/**
 * Which import a file belongs to, read from its name and its first bytes.
 *
 * The import page takes a dropped file and opens the import that reads it.
 * This only chooses the door: every claim below is made by the reader that
 * will parse the file (the SIE name rule, the skattekonto detector, the bank
 * format detectors, the deposit specification detectors), so a file is sent
 * to an import exactly when that import's own detection says it can read it.
 * Anything no reader claims is never guessed: the person says what it is.
 */

import { detectFileFormat } from './bank-file/formats'
import { isWorkbookFile } from './bank-file/workbook'
import { detectBgMax } from './bgmax/parser'
import { detectCamt054 } from './camt054/parser'
import { decodeFileContent } from './shared/encoding'
import { isPaxmlPersonnelText } from './employees/paxml'
import { hasSIEFileExtension } from './sie-file-extensions'
import { detectSkattekontoFile } from './skattekonto-file/parser'

/**
 * How much of the file the page reads before choosing: every detector looks
 * at the header rows or the first records, and a SIE export can be tens of
 * megabytes.
 */
export const IMPORT_FILE_HEAD_BYTES = 256 * 1024

export type ImportFileVerdict =
  /** A SIE file by its name, which is the rule every SIE upload goes by. */
  | { kind: 'sie' }
  /** A skattekontoutdrag from Skatteverket. */
  | { kind: 'skattekonto' }
  /** A bank file in a format a bank reader recognises, or a deposit specification. */
  | { kind: 'bank' }
  /** A PAXml personnel register (Fortnox Lön's employee export): the employee import. */
  | { kind: 'employees' }
  /**
   * Rows no reader claims: a spreadsheet (its cells are read on the server)
   * or a CSV with unknown columns. The person says what the rows are.
   */
  | { kind: 'table'; spreadsheet: boolean }
  /** A PDF or a picture: an underlag, not a data file. */
  | { kind: 'underlag' }
  /** SIE content under a name the SIE upload does not take. */
  | { kind: 'sie_misnamed' }
  /** A zip archive: the file inside it is what an import reads. */
  | { kind: 'archive' }
  | { kind: 'unsupported' }

const UNDERLAG_EXTENSIONS = ['.pdf', '.jpg', '.jpeg', '.png', '.webp', '.heic']
const UNDERLAG_MIME = /^(application\/pdf|image\/)/
const SPREADSHEET_EXTENSIONS = ['.xlsx', '.xls', '.ods']
/** Names a table of rows arrives under; a bank export may have no extension at all. */
const TEXT_TABLE_EXTENSIONS = ['.csv', '.txt', '.tsv', '']
/** Names only the bank file import takes (camt, BG Max and bank text exports). */
const BANK_ONLY_EXTENSIONS = ['.xml', '.bgm', '.bgmax', '.dat']
const DATA_EXTENSIONS = [...SPREADSHEET_EXTENSIONS, ...TEXT_TABLE_EXTENSIONS, ...BANK_ONLY_EXTENSIONS, '.skv']

function extensionOf(filename: string): string {
  const name = filename.toLowerCase()
  return name.includes('.') ? name.slice(name.lastIndexOf('.')) : ''
}

export function classifyImportFile(input: {
  filename: string
  mimeType?: string | null
  /** The file's first bytes, IMPORT_FILE_HEAD_BYTES of them at most. */
  head: ArrayBuffer
}): ImportFileVerdict {
  const { filename, head } = input
  const extension = extensionOf(filename)

  if (hasSIEFileExtension(filename)) return { kind: 'sie' }
  if (extension === '.zip') return { kind: 'archive' }
  if (UNDERLAG_EXTENSIONS.includes(extension) || UNDERLAG_MIME.test(input.mimeType ?? '')) {
    return { kind: 'underlag' }
  }
  const dataName = DATA_EXTENSIONS.includes(extension)
  // A workbook saved under a text name is still a workbook; any other zipped
  // document (a .docx) is not one, so the bytes count only under a data name.
  if (SPREADSHEET_EXTENSIONS.includes(extension) || (dataName && isWorkbookFile(head, filename))) {
    return { kind: 'table', spreadsheet: true }
  }

  const content = decodeFileContent(head)
  if (/^\s*#FLAGGA\b/.test(content)) return { kind: 'sie_misnamed' }
  // A PAXml personnel register (Fortnox Lön's employee export): people by
  // personnummer. A PAXml file without them (time rows only) is not claimed.
  if ((extension === '.pax' || extension === '.xml') && isPaxmlPersonnelText(content)) return { kind: 'employees' }
  if (!dataName) return { kind: 'unsupported' }
  // The skattekonto detector runs first in the bank file parse too: it is
  // written never to claim a bank CSV, and a bank reader could claim its rows.
  if (detectSkattekontoFile(content, filename)) return { kind: 'skattekonto' }
  if (detectBgMax(content) || detectCamt054(content)) return { kind: 'bank' }
  if (detectFileFormat(content, filename)) return { kind: 'bank' }
  if (BANK_ONLY_EXTENSIONS.includes(extension)) return { kind: 'bank' }
  return { kind: 'table', spreadsheet: false }
}

/**
 * Where files chosen at the same time go. SIE files are a company's fiscal
 * years, and their import takes them together (sie-batch.ts); underlag are
 * chosen again in an import that takes any number. Every other import reads
 * one file, so several files that are not all SIE or all underlag are refused:
 * to open the first alone would lose the rest without a word.
 */
export function classifyImportFiles(verdicts: readonly ImportFileVerdict[]): ImportFileVerdict | { kind: 'several' } {
  const [first, ...rest] = verdicts
  if (rest.length === 0) return first
  const together = first.kind === 'sie' || first.kind === 'underlag'
  return together && rest.every((verdict) => verdict.kind === first.kind) ? first : { kind: 'several' }
}
