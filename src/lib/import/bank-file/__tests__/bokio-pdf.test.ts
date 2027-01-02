import { describe, it, expect } from 'vitest'
import { MAX_STATEMENT_PAGES, MAX_STATEMENT_TEXT_ITEMS, bokioStatementFromLines, bokioStatementText, isPdf, statementAmount, statementLines } from '../pdf-statement'
import type { StatementAmount } from '../pdf-statement'
import { bokioFormat } from '../formats/bokio'
import { detectFileFormat } from '../parser'

const cell = (x: number, text: string) => ({ x, text })
const lines = [
  [cell(40, 'Bokio Företagskonto - Kontoutdrag'), cell(500, 'Sida 1 of 1')],
  [cell(40, 'Från datum : 2023-01-01'), cell(300, 'Kontonummer : 9660-1234567')],
  [cell(40, 'Transaktionsdatum Bokföringsdatum'), cell(230, 'Text/Mottagare'), cell(422, 'Belopp'), cell(528, 'Saldo')],
  [cell(40, '2026-11-23'), cell(140, '2026-11-23'), cell(230, 'tele2'), cell(424, '−99,00'), cell(536, '0,00')],
  // A text ending in digits next to a spaced amount: the columns keep them apart.
  [cell(40, '2026-11-02'), cell(140, '2026-11-02'), cell(230, '40012'), cell(406, '12 000,00'), cell(512, '12 345,67')],
]

const statementText = (rows: Array<[string, string, string, StatementAmount, StatementAmount]>) =>
  bokioStatementText({ account: '9660-1234567', rows })

describe('Bokio Företagskonto PDF statement', () => {
  it('reads amounts with Unicode minus and spaced thousands', () => {
    expect(statementAmount('−12 345,67')).toBe(-12345.67)
    expect(statementAmount('60 000,00')).toBe(60000)
    expect(statementAmount('tele2')).toBeNull()
  })

  it('reads the account and each row by its columns', () => {
    const read = bokioStatementFromLines(lines)
    expect(read?.account).toBe('9660-1234567')
    expect(read?.rows).toEqual([
      ['2026-11-23', '2026-11-23', 'tele2', -99, 0],
      ['2026-11-02', '2026-11-02', '40012', 12000, 12345.67],
    ])
    expect(bokioStatementFromLines([[cell(40, 'Någon annan PDF')]])).toBeNull()
  })

  it('parses the statement text into transactions on the account', () => {
    const text = ['#BOKIO-KONTOUTDRAG', 'Kontonummer;9660-1234567', 'Transaktionsdatum;Bokföringsdatum;Text;Belopp;Saldo',
      '2026-11-23;2026-11-23;tele2;-99.00;0.00', '2026-11-02;2026-11-02;40012;12000.00;12345.67'].join('\n')
    expect(detectFileFormat(text, 'x.pdf')?.id).toBe('bokio')
    const parsed = bokioFormat.parse(text)
    expect(parsed.transactions.map((t) => [t.date, t.description, t.amount, t.balance])).toEqual([
      ['2026-11-23', 'tele2', -99, 0], ['2026-11-02', '40012', 12000, 12345.67],
    ])
    expect(parsed.account).toMatchObject({ clearing: '9660', account_number: '1234567' })
  })
})

describe('unreadable statement rows', () => {
  it('keeps a dated row whose amount cannot be read, and the parser reports it', () => {
    const read = bokioStatementFromLines([
      lines[0], lines[1], lines[2],
      [cell(40, '2026-11-24'), cell(140, '2026-11-24'), cell(230, 'Okänd'), cell(424, '12\u202f000,00'), cell(536, '0,00')],
      lines[3],
    ])
    expect(read?.rows[0]).toEqual(['2026-11-24', '2026-11-24', 'Okänd', '12\u202f000,00', 0])
    const parsed = bokioFormat.parse(statementText(read?.rows ?? []))
    expect(parsed.transactions.map((t) => t.amount)).toEqual([-99])
    expect(parsed.issues).toEqual([expect.objectContaining({ row: 4, severity: 'warning' })])
    expect(parsed.stats).toMatchObject({ total_rows: 2, parsed_rows: 1, skipped_rows: 1 })
  })
})

describe('unreadable saldo and look-alike amounts', () => {
  const row = (amount: string, balance: string) =>
    [cell(40, '2026-11-24'), cell(140, '2026-11-24'), cell(230, 'Okänd'), cell(424, amount), cell(536, balance)]

  it('reports a row whose saldo cannot be read instead of importing it without one', () => {
    const read = bokioStatementFromLines([lines[0], lines[1], lines[2], row('−99,00', '12\u202f000,00')])
    const parsed = bokioFormat.parse(statementText(read?.rows ?? []))
    expect(parsed.transactions).toEqual([])
    expect(parsed.issues).toEqual([expect.objectContaining({ row: 4, severity: 'warning' })])
  })

  it('never reads an amount the statement did not write as one ("12.000" is not 12)', () => {
    const read = bokioStatementFromLines([lines[0], lines[1], lines[2], row('12.000', '0,00')])
    const parsed = bokioFormat.parse(statementText(read?.rows ?? []))
    expect(parsed.transactions).toEqual([])
    expect(parsed.issues).toHaveLength(1)
  })
})

describe('PDF statement bounds', () => {
  const item = (x: number, y: number, str: string) => ({ str, transform: [1, 0, 0, 1, x, y] })
  const header = [item(40, 800, 'Bokio Företagskonto - Kontoutdrag'), item(300, 780, 'Kontonummer : 9660-1234567'),
    item(40, 760, 'Transaktionsdatum Bokföringsdatum'), item(230, 760, 'Text/Mottagare'), item(422, 760, 'Belopp'), item(528, 760, 'Saldo')]
  /** pdf.js streams a page's text in chunks; `pulled` counts the chunks the reader took. */
  function fakePdf(numPages: number, pageItems: (p: number) => unknown[], chunkSize = 1_000) {
    const read: number[] = []
    const pulled = { chunks: 0, cancelled: false }
    return {
      read,
      pulled,
      pdf: {
        numPages,
        async getPage(p: number) {
          read.push(p)
          const items = pageItems(p)
          let at = 0
          return {
            streamTextContent: () => new ReadableStream<{ items: unknown[] }>({
              pull(controller) {
                if (at >= items.length) return controller.close()
                pulled.chunks++
                controller.enqueue({ items: items.slice(at, at + chunkSize) })
                at += chunkSize
              },
              cancel() { pulled.cancelled = true },
            }, { highWaterMark: 0 }),
          }
        },
      },
    }
  }

  it('refuses a PDF declaring more pages than a statement has, without reading a page', async () => {
    const { pdf, read } = fakePdf(MAX_STATEMENT_PAGES + 1, () => header)
    expect(await statementLines(pdf)).toBeNull()
    expect(read).toEqual([])
  })

  it('stops after the first page when it is not a Bokio statement', async () => {
    const { pdf, read } = fakePdf(150, () => [item(40, 800, 'Någon annan PDF')])
    expect(await statementLines(pdf)).toBeNull()
    expect(read).toEqual([1])
  })

  it('refuses a PDF with more text items than the bound', async () => {
    const many = Array.from({ length: MAX_STATEMENT_TEXT_ITEMS }, (_, i) => item(40, i, 'x'))
    const { pdf, read } = fakePdf(3, (p) => (p === 1 ? header : many))
    expect(await statementLines(pdf)).toBeNull()
    expect(read).toEqual([1, 2])
  })

  it('stops reading a page as soon as its text passes the bound', async () => {
    const huge = Array.from({ length: MAX_STATEMENT_TEXT_ITEMS * 2 }, (_, i) => item(40, i, 'x'))
    const { pdf, pulled } = fakePdf(1, () => [...header, ...huge], 10_000)
    expect(await statementLines(pdf)).toBeNull()
    expect(pulled.cancelled).toBe(true)
    // The bound is passed in the 11th chunk of 10 000: the other ten are never read.
    expect(pulled.chunks).toBe(11)
  })

  it('reads every page of a statement within the bounds', async () => {
    const { pdf } = fakePdf(2, (p) => (p === 1 ? header : [item(40, 700, '2026-11-23'), item(140, 700, '2026-11-23'), item(230, 700, 'tele2'), item(424, 700, '−99,00'), item(536, 700, '0,00')]))
    const lines = await statementLines(pdf)
    expect(bokioStatementFromLines(lines ?? [])?.rows).toEqual([['2026-11-23', '2026-11-23', 'tele2', -99, 0]])
  })
})

describe('statement cells placed by column', () => {
  const dated = (...rest: Array<ReturnType<typeof cell>>) => [cell(40, '2026-11-24'), cell(140, '2026-11-24'), ...rest]

  it('never takes a description for a missing amount', () => {
    const read = bokioStatementFromLines([lines[0], lines[1], lines[2], dated(cell(230, '123,00'), cell(536, '500,00'))])
    expect(read?.rows).toEqual([['2026-11-24', '2026-11-24', '123,00', '', 500]])
    const parsed = bokioFormat.parse(statementText(read?.rows ?? []))
    expect(parsed.transactions).toEqual([])
    expect(parsed.issues).toEqual([expect.objectContaining({ row: 4, severity: 'warning' })])
  })

  it('keeps a dated row with a missing cell, so the parser reports it', () => {
    const read = bokioStatementFromLines([lines[0], lines[1], lines[2], dated(cell(424, '−99,00'))])
    expect(read?.rows).toEqual([['2026-11-24', '2026-11-24', '', -99, '']])
    // A blank saldo is no saldo: the row imports without one. A blank amount is reported.
    const parsed = bokioFormat.parse(statementText(read?.rows ?? []))
    expect(parsed.issues).toEqual([])
    expect(parsed.transactions.map((t) => [t.amount, t.balance])).toEqual([[-99, null]])
    const noAmount = bokioStatementFromLines([lines[0], lines[1], lines[2], dated(cell(536, '500,00'))])
    expect(bokioFormat.parse(statementText(noAmount?.rows ?? [])).issues).toHaveLength(1)
  })

  it('keeps a row whose booking date is malformed, so the parser reports it', () => {
    const read = bokioStatementFromLines([lines[0], lines[1], lines[2],
      [cell(40, '2026-11-24'), cell(140, '2026-11-XX'), cell(230, 'Okänd'), cell(424, '−99,00'), cell(536, '0,00')], lines[3]])
    expect(read?.rows[0]).toEqual(['2026-11-24', '2026-11-XX', 'Okänd', -99, 0])
    const parsed = bokioFormat.parse(statementText(read?.rows ?? []))
    expect(parsed.issues).toEqual([expect.objectContaining({ row: 4, severity: 'warning' })])
    expect(parsed.transactions.map((t) => t.date)).toEqual(['2026-11-23'])
    // A dated line whose second cell is no date at all (a footer) is still no row.
    expect(bokioStatementFromLines([lines[0], lines[2], [cell(40, '2026-11-24'), cell(140, 'Sida 2')]])?.rows).toEqual([])
  })

  it('places nothing before the column header: the row stays unread', () => {
    const read = bokioStatementFromLines([lines[0], lines[1], dated(cell(230, 'tele2'), cell(424, '−99,00'), cell(536, '0,00'))])
    expect(read?.rows).toEqual([['2026-11-24', '2026-11-24', '', '', '']])
  })
})

describe('the bokio text format', () => {
  const text = (row: string) => ['#BOKIO-KONTOUTDRAG', 'Kontonummer;9660-1234567', 'Transaktionsdatum;Bokföringsdatum;Text;Belopp;Saldo', row].join('\n')

  it('reports a blank amount instead of reading it as 0', () => {
    const parsed = bokioFormat.parse(text('2026-11-24;2026-11-24;Test; ;100'))
    expect(parsed.transactions).toEqual([])
    expect(parsed.issues).toHaveLength(1)
    expect(bokioFormat.parse(text('2026-11-24;2026-11-24;Test;;100')).issues).toHaveLength(1)
  })

  it('keeps a row with a blank saldo without inventing a zero balance', () => {
    expect(bokioFormat.parse(text('2026-11-24;2026-11-24;Test;100;')).transactions.map((t) => t.balance)).toEqual([null])
    expect(bokioFormat.parse(text('2026-11-24;2026-11-24;Test;100;0')).transactions.map((t) => t.balance)).toEqual([0])
  })

  it('reports a booking date that is not on the calendar', () => {
    const parsed = bokioFormat.parse(text('2026-02-31;2026-02-31;Test;100;'))
    expect(parsed.transactions).toEqual([])
    expect(parsed.issues).toHaveLength(1)
    expect(bokioFormat.parse(text('2026-02-28;2026-02-28;Test;100;')).transactions.map((t) => t.date)).toEqual(['2026-02-28'])
  })

  it('still reads an explicit zero amount', () => {
    expect(bokioFormat.parse(text('2026-11-24;2026-11-24;Test;0;100')).transactions.map((t) => t.amount)).toEqual([0])
  })
})

describe('isPdf', () => {
  const bytes = (text: string) => new TextEncoder().encode(text).buffer as ArrayBuffer

  it('reads a PDF by its header at the start or after leading bytes', () => {
    expect(isPdf(bytes('%PDF-1.4\n...\n%%EOF\n'))).toBe(true)
    expect(isPdf(bytes('\r\n\x00junk%PDF-1.7\n...\n%%EOF\n'))).toBe(true)
  })

  it('keeps a text file that only mentions %PDF- as text', () => {
    expect(isPdf(bytes('Datum;Text;Belopp\n2026-11-24;%PDF-1.4 faktura;100\n'))).toBe(false)
    expect(isPdf(bytes('a'.repeat(1100) + '%PDF-1.4\n%%EOF'))).toBe(false)
  })
})

describe('a real PDF through pdf.js', () => {
  it('reads a Bokio statement page streamed by pdf.js', async () => {
    const { PDFDocument, StandardFonts } = await import('pdf-lib')
    const doc = await PDFDocument.create()
    const page = doc.addPage([595, 842])
    const font = await doc.embedFont(StandardFonts.Helvetica)
    const at = (x: number, y: number, text: string) => page.drawText(text, { x, y, size: 9, font })
    at(40, 800, 'Bokio Företagskonto - Kontoutdrag')
    at(300, 780, 'Kontonummer : 9660-1234567')
    at(40, 760, 'Transaktionsdatum Bokföringsdatum'); at(230, 760, 'Text/Mottagare'); at(422, 760, 'Belopp'); at(528, 760, 'Saldo')
    at(40, 740, '2026-11-23'); at(140, 740, '2026-11-23'); at(230, 740, 'tele2'); at(424, 740, '-99,00'); at(536, 740, '0,00')
    const bytes = await doc.save()
    const { pdfStatementToText } = await import('../pdf-statement')
    const text = await pdfStatementToText(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer)
    expect(bokioFormat.parse(text ?? '').transactions.map((t) => [t.date, t.description, t.amount, t.balance]))
      .toEqual([['2026-11-23', 'tele2', -99, 0]])
  })
})

describe('a description with semicolons', () => {
  it('reaches the transaction as printed, with its amount and saldo', () => {
    const content = bokioStatementText({ account: null, rows: [['2026-11-23', '2026-11-23', 'A;B; C', -99, 1]] })
    expect(bokioFormat.parse(content).transactions).toEqual([
      expect.objectContaining({ description: 'A;B; C', amount: -99, balance: 1 }),
    ])
  })
})
