/**
 * A pay file's text to the rows it holds: the format told apart (PAXml or
 * CSV), and the sender named for the pay-input register.
 */
import { PayInputSourceSchema } from '../pay-inputs'
import { looksLikePayCsv, parsePayCsv } from './csv'
import { isPaxml, parsePaxml } from './paxml'
import type { ParsedPayFile } from './types'

/** Most bytes one file may hold: a month of shifts for a large staff, with room. */
export const PAY_FILE_MAX_BYTES = 4 * 1024 * 1024

export type ReadPayFileResult = { ok: true; file: ParsedPayFile } | { ok: false; reason: 'empty' | 'unknown_format' }

/**
 * Read a pay file's text, decoded by the caller (lib/import/shared/encoding.ts
 * decodeFileContent: PAXml is usually ISO-8859-1, a spreadsheet's CSV
 * Windows-1252 or UTF-8).
 */
export function readPayFile(text: string): ReadPayFileResult {
  if (!text.trim()) return { ok: false, reason: 'empty' }
  if (isPaxml(text)) return { ok: true, file: parsePaxml(text) }
  if (looksLikePayCsv(text)) return { ok: true, file: parsePayCsv(text) }
  return { ok: false, reason: 'unknown_format' }
}

/**
 * The source the file's rows are stored under (salary_pay_inputs.source) and
 * its code mappings saved for: the exporting program as PAXml names it
 * ("Planday" becomes "planday"), else the format. One sender's resend
 * replaces its own rows only.
 */
export function payFileSource(file: ParsedPayFile): string {
  const program = (file.program ?? '')
    .toLocaleLowerCase('sv-SE')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[^a-z0-9]+|[-._]+$/g, '')
    .slice(0, 40)
  return program && PayInputSourceSchema.safeParse(program).success ? program : file.format
}
