import { describe, it, expect } from 'vitest'
import { MAX_STATEMENT_PAGES, MAX_STATEMENT_TEXT_ITEMS, bokioStatementFromLines, bokioStatementText, statementAmount, statementLines } from '../pdf-statement'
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
  function fakePdf(numPages: number, pageItems: (p: number) => unknown[]) {
    const read: number[] = []
    return {
      read,
      pdf: {
        numPages,
        async getPage(p: number) {
          read.push(p)
          return { async getTextContent() { return { items: pageItems(p) } } }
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
    expect(bokioFormat.parse(statementText(read?.rows ?? [])).issues).toHaveLength(1)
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
