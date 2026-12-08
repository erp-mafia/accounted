/**
 * Bank statements that only come as PDF, read into text the bank-file formats can parse (as a
 * workbook is read into text). Bokio Företagskonto's "Kontoutdrag" (PDFsharp/MigraDoc): one
 * text item per table cell, columns Transaktionsdatum, Bokföringsdatum, Text/Mottagare, Belopp,
 * Saldo; the Kontonummer in the page header. Cells are placed by their x position, so a text
 * ending in digits ("35857") is never mistaken for an amount.
 */

export const BOKIO_STATEMENT_MARKER = '#BOKIO-KONTOUTDRAG'

export function isPdf(buffer: ArrayBuffer): boolean {
  const head = new Uint8Array(buffer.slice(0, 5))
  return String.fromCharCode(...head) === '%PDF-'
}

type Cell = { x: number; text: string }

/** "−12 345,67" (Unicode or ASCII minus, spaced thousands) → -12345.67, or null. */
export function statementAmount(text: string): number | null {
  const match = /^([−-])?\s*(\d{1,3}(?:[  ]\d{3})*|\d+),(\d{2})$/.exec(text.trim())
  if (!match) return null
  const value = Number(`${match[2].replace(/[  ]/g, '')}.${match[3]}`)
  return match[1] ? -value : value
}

/**
 * The statement's rows from the page lines (cells sorted by x), or null when it is not a Bokio
 * statement. Rows: [transaktionsdatum, bokföringsdatum, text, belopp, saldo].
 */
export function bokioStatementFromLines(lines: Cell[][]): { account: string | null; rows: Array<[string, string, string, number, number]> } | null {
  const flat = lines.map((cells) => cells.map((c) => c.text).join(' '))
  if (!flat.some((l) => /Bokio Företagskonto\s*-\s*Kontoutdrag/i.test(l))) return null
  const account = flat.map((l) => /Kontonummer\s*:\s*([\d-]{6,20})/.exec(l)?.[1]).find(Boolean) ?? null
  const rows: Array<[string, string, string, number, number]> = []
  for (const cells of lines) {
    if (cells.length < 4) continue
    const [first, second] = cells
    if (!/^\d{4}-\d{2}-\d{2}$/.test(first.text.trim()) || !/^\d{4}-\d{2}-\d{2}$/.test(second.text.trim())) continue
    const balance = statementAmount(cells[cells.length - 1].text)
    const amount = statementAmount(cells[cells.length - 2].text)
    if (amount === null || balance === null) continue
    const text = cells.slice(2, -2).map((c) => c.text.trim()).filter(Boolean).join(' ')
    rows.push([first.text.trim(), second.text.trim(), text, amount, balance])
  }
  return { account, rows }
}

/** The page lines of a PDF: text items grouped by their baseline, each line's cells by x. */
async function pdfLines(buffer: ArrayBuffer): Promise<Cell[][]> {
  const { getDocumentProxy } = await import('unpdf')
  // A copy: pdf.js takes over (detaches) the buffer it is given, and the caller still needs the
  // file afterwards (the sync keeps the original).
  const pdf = await getDocumentProxy(new Uint8Array(buffer.slice(0)))
  const lines: Cell[][] = []
  for (let p = 1; p <= pdf.numPages; p++) {
    const page = await pdf.getPage(p)
    const { items } = await page.getTextContent()
    const byY = new Map<number, Cell[]>()
    for (const item of items as Array<{ str?: string; transform?: number[] }>) {
      if (!item.str?.trim() || !item.transform) continue
      const y = Math.round(item.transform[5])
      const line = byY.get(y) ?? []
      line.push({ x: item.transform[4], text: item.str })
      byY.set(y, line)
    }
    for (const y of [...byY.keys()].sort((a, b) => b - a)) lines.push(byY.get(y)!.sort((a, b) => a.x - b.x))
  }
  return lines
}

/**
 * A PDF statement as text for the bank-file formats, or null when the PDF is no statement this
 * reads (the caller then says the file is unreadable).
 */
export async function pdfStatementToText(buffer: ArrayBuffer): Promise<string | null> {
  const bokio = bokioStatementFromLines(await pdfLines(buffer))
  if (!bokio) return null
  return [
    BOKIO_STATEMENT_MARKER,
    `Kontonummer;${bokio.account ?? ''}`,
    'Transaktionsdatum;Bokföringsdatum;Text;Belopp;Saldo',
    ...bokio.rows.map(([tx, booked, text, amount, balance]) => `${tx};${booked};${text.replace(/;/g, ',')};${amount.toFixed(2)};${balance.toFixed(2)}`),
  ].join('\n')
}
