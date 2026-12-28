import { ISO_DATE_RE } from '@/lib/invariants'
import { receivedFileType } from '@/lib/core/documents/file-type'

/**
 * Bank statements that only come as PDF, read into text the bank-file formats can parse (as a
 * workbook is read into text). Bokio Företagskonto's "Kontoutdrag" (PDFsharp/MigraDoc): one
 * text item per table cell, columns Transaktionsdatum, Bokföringsdatum, Text/Mottagare, Belopp,
 * Saldo; the Kontonummer in the page header. Cells are placed by their x position, so a text
 * ending in digits ("40012") is never mistaken for an amount.
 */

export const BOKIO_STATEMENT_MARKER = '#BOKIO-KONTOUTDRAG'

/** Where pdf.js looks for the header: anywhere in the first 1024 bytes, so a few junk bytes before it still read. */
const PDF_HEADER_WINDOW = 1024

/**
 * A PDF by its header. At byte zero it is one; further in (pdf.js reads a header anywhere in the
 * first 1024 bytes) it also needs a version ("%PDF-1." / "%PDF-2.") and the end-of-file marker in
 * its last 1024 bytes, so a CSV or text file that only mentions "%PDF-" stays text.
 */
export function isPdf(buffer: ArrayBuffer): boolean {
  const latin1 = (bytes: ArrayBuffer) => String.fromCharCode(...new Uint8Array(bytes))
  const head = latin1(buffer.slice(0, PDF_HEADER_WINDOW))
  if (receivedFileType(buffer, '') === 'application/pdf') return true
  if (!/%PDF-[12]\./.test(head)) return false
  return latin1(buffer.slice(Math.max(0, buffer.byteLength - PDF_HEADER_WINDOW))).includes('%%EOF')
}

type Cell = { x: number; text: string }

/** A cell shaped as a date (four digits, a dash, then more), valid on the calendar or not. */
const DATE_SHAPED_RE = /^\d{4}-\S{1,2}-\S{1,2}$/

/** "−12 345,67" (Unicode or ASCII minus, spaced thousands) → -12345.67, or null. */
export function statementAmount(text: string): number | null {
  const match = /^([−-])?\s*(\d{1,3}(?:[  ]\d{3})*|\d+),(\d{2})$/.exec(text.trim())
  if (!match) return null
  const value = Number(`${match[2].replace(/[  ]/g, '')}.${match[3]}`)
  return match[1] ? -value : value
}

/** An amount as read, or the cell's own text when it is not an amount (the parser reports that row). */
export type StatementAmount = number | string

/** Where the Text/Mottagare, Belopp and Saldo columns start, read from the table's header line. */
type StatementColumns = { text: number; amount: number; balance: number }

function headerColumns(cells: Cell[]): StatementColumns | null {
  const at = (label: RegExp) => cells.find((c) => label.test(c.text.trim()))?.x
  const text = at(/^Text/i), amount = at(/^Belopp$/i), balance = at(/^Saldo$/i)
  return text !== undefined && amount !== undefined && balance !== undefined && text < amount && amount < balance
    ? { text, amount, balance }
    : null
}

/** The column a cell starting at x belongs to: the boundaries lie halfway between the headers. */
function columnAt(x: number, columns: StatementColumns): 'text' | 'amount' | 'balance' {
  if (x >= (columns.amount + columns.balance) / 2) return 'balance'
  return x >= (columns.text + columns.amount) / 2 ? 'amount' : 'text'
}

/**
 * The statement's rows from the page lines (cells sorted by x), or null when it is not a Bokio
 * statement. Rows: [transaktionsdatum, bokföringsdatum, text, belopp, saldo]. Each cell after the
 * two dates goes to the column its x falls in (bounded halfway between the header's columns), so a
 * missing amount is never filled by a description such as "123,00". A dated row whose amount or
 * balance is missing or cannot be read is kept with that cell's text ('' when missing), never
 * dropped: the format's parser then reports it as an unread row. A dated row before any header
 * line has no columns to place its cells in and is kept unread too.
 */
export function bokioStatementFromLines(lines: Cell[][]): { account: string | null; rows: Array<[string, string, string, StatementAmount, StatementAmount]> } | null {
  const flat = lines.map((cells) => cells.map((c) => c.text).join(' '))
  if (!flat.some((l) => /Bokio Företagskonto\s*-\s*Kontoutdrag/i.test(l))) return null
  const account = flat.map((l) => /Kontonummer\s*:\s*([\d-]{6,20})/.exec(l)?.[1]).find(Boolean) ?? null
  const rows: Array<[string, string, string, StatementAmount, StatementAmount]> = []
  let columns: StatementColumns | null = null
  for (const cells of lines) {
    columns = headerColumns(cells) ?? columns
    if (cells.length < 2) continue
    const [first, second] = cells
    // The booking date only has to look like one ("2026-11-XX", "2026-02-31"): the parser checks
    // it and reports the row, which a stricter test here would drop unseen.
    if (!ISO_DATE_RE.test(first.text.trim()) || !DATE_SHAPED_RE.test(second.text.trim())) continue
    // Without columns nothing can be placed: the row stays unread rather than guessed.
    const placed: Record<'text' | 'amount' | 'balance', string[]> = { text: [], amount: [], balance: [] }
    for (const c of columns ? cells.slice(2) : []) {
      if (columns && c.text.trim()) placed[columnAt(c.x, columns)].push(c.text.trim())
    }
    const amountText = placed.amount.join(' ')
    const balanceText = placed.balance.join(' ')
    rows.push([first.text.trim(), second.text.trim(), placed.text.join(' '),
      statementAmount(amountText) ?? amountText, statementAmount(balanceText) ?? balanceText])
  }
  return { account, rows }
}

/**
 * Bounds on what a PDF may make the server read. A year of a Bokio statement is a few dozen
 * pages; anything past these is refused unread, so no upload can tie up the shared process.
 */
export const MAX_STATEMENT_PAGES = 200
export const MAX_STATEMENT_TEXT_ITEMS = 100_000

/** The part of a pdf.js document this reads (a seam for tests). */
export interface StatementPdf {
  numPages: number
  getPage(page: number): Promise<{ streamTextContent(): ReadableStream<{ items: unknown[] }> }>
}

/**
 * A page's text items read chunk by chunk, or null as soon as the count passes `budget`: the
 * stream is cancelled then, so a page packed with text is never read to its end first.
 */
async function pageItems(page: Awaited<ReturnType<StatementPdf['getPage']>>, budget: number): Promise<unknown[] | null> {
  const reader = page.streamTextContent().getReader()
  const items: unknown[] = []
  for (;;) {
    const { value, done } = await reader.read()
    if (done) return items
    for (const item of value.items) items.push(item)
    if (items.length > budget) {
      await reader.cancel()
      return null
    }
  }
}

/** One page's text items grouped by baseline, top to bottom, each line's cells by x. */
function pageLines(items: unknown[]): Cell[][] {
  const byY = new Map<number, Cell[]>()
  for (const item of items as Array<{ str?: string; transform?: number[] }>) {
    if (!item.str?.trim() || !item.transform) continue
    const y = Math.round(item.transform[5])
    const line = byY.get(y) ?? []
    line.push({ x: item.transform[4], text: item.str })
    byY.set(y, line)
  }
  return [...byY.keys()].sort((a, b) => b - a).map((y) => byY.get(y)!.sort((a, b) => a.x - b.x))
}

/**
 * The statement's page lines, or null when the PDF is refused: more pages or text items than the
 * bounds, or a first page that is not a Bokio statement (then no further page is read).
 */
export async function statementLines(pdf: StatementPdf): Promise<Cell[][] | null> {
  if (!Number.isInteger(pdf.numPages) || pdf.numPages < 1 || pdf.numPages > MAX_STATEMENT_PAGES) return null
  const lines: Cell[][] = []
  let itemCount = 0
  for (let p = 1; p <= pdf.numPages; p++) {
    const items = await pageItems(await pdf.getPage(p), MAX_STATEMENT_TEXT_ITEMS - itemCount)
    if (!items) return null
    itemCount += items.length
    lines.push(...pageLines(items))
    if (p === 1 && !bokioStatementFromLines(lines)) return null
  }
  return lines
}

/**
 * The errors pdf.js raises for a file that is no readable PDF (truncated, damaged, encrypted):
 * the upload's fault, said as an unsupported PDF. Anything else is a server fault and is thrown.
 */
const UNREADABLE_PDF_ERRORS = new Set(['InvalidPDFException', 'MissingPDFException', 'FormatError', 'PasswordException', 'UnknownErrorException'])
export function isUnreadablePdfError(error: unknown): boolean {
  return error instanceof Error && UNREADABLE_PDF_ERRORS.has(error.name)
}

/** The page lines of a PDF statement, or null when it is refused or unreadable. */
async function pdfLines(buffer: ArrayBuffer): Promise<Cell[][] | null> {
  const { getDocumentProxy } = await import('unpdf')
  let pdf: Awaited<ReturnType<typeof getDocumentProxy>> | null = null
  try {
    // A copy: pdf.js takes over (detaches) the buffer it is given, and the caller still needs the
    // file afterwards (the sync keeps the original).
    pdf = await getDocumentProxy(new Uint8Array(buffer.slice(0)))
    return await statementLines(pdf)
  } catch (error) {
    // Safe to answer as refused: the caller tells the user the PDF cannot be read. Server faults rethrow.
    if (isUnreadablePdfError(error)) return null
    throw error
  } finally {
    // Frees the parsed document; the worker-less serverless build keeps everything in this process.
    await pdf?.loadingTask.destroy().catch(() => {}) // cleanup only: the lines are read or the read failed
  }
}

/**
 * An amount cell of the statement text: the number as read, or the cell's text behind a `?` when it
 * was no amount, so no later Number() can read "12.000" as 12: the row is reported as unread. An
 * empty cell stays empty: the parser reports a blank amount and keeps a blank saldo as none.
 */
export const UNREAD_AMOUNT_PREFIX = '?'
function statementCell(value: StatementAmount): string {
  if (value === '') return ''
  return typeof value === 'number' ? String(value) : `${UNREAD_AMOUNT_PREFIX}${value}`
}

/**
 * A PDF statement as text for the bank-file formats, or null when the PDF is no statement this
 * reads (the caller then says the file is unreadable).
 */
export async function pdfStatementToText(buffer: ArrayBuffer): Promise<string | null> {
  const lines = await pdfLines(buffer)
  const bokio = lines ? bokioStatementFromLines(lines) : null
  return bokio ? bokioStatementText(bokio) : null
}

/** A read Bokio statement as the marked text the `bokio` format parses. */
export function bokioStatementText(bokio: NonNullable<ReturnType<typeof bokioStatementFromLines>>): string {
  return [
    BOKIO_STATEMENT_MARKER,
    `Kontonummer;${bokio.account ?? ''}`,
    'Transaktionsdatum;Bokföringsdatum;Text;Belopp;Saldo',
    // The description keeps its semicolons: the format reads the two dates from the front of the
    // line and the two amounts from its end, so only those four cells may not hold one.
    ...bokio.rows.map(([tx, booked, text, amount, balance]) => {
      const cell = (value: string) => value.replace(/;/g, ',')
      return [cell(tx), cell(booked), text, cell(statementCell(amount)), cell(statementCell(balance))].join(';')
    }),
  ].join('\n')
}
