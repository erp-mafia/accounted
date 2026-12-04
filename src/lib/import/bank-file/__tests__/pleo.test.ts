/**
 * Pleo's expense export with its columns named after Pleo's data points
 * (Settled date, Settled amount, Settled currency, Authorised date, Authorised
 * amount, Authorised currency, Merchant name, Note, Expense ID), as CSV and as
 * Excel. Synthetic rows only.
 */
import { describe, it, expect } from 'vitest'
import * as XLSX from 'xlsx'
import { detectFileFormat, parseBankFile, toRawTransaction, unreadRows } from '../parser'
import { decodeBankFile } from '../workbook'
import { cardStatementPrintsPurchasesAsPlus } from '../card-statement'
import { pleoFormat } from '../formats/pleo'
import { lansforsakringarFormat } from '../formats/lansforsakringar'
import { formatAmount } from '@/lib/utils'

/**
 * Two dates first and the settled amount in the fifth column: the order in
 * which a header-less Länsförsäkringar row would also read.
 */
const HEADER = [
  'Settled date', 'Authorised date', 'Merchant name', 'Note', 'Settled amount', 'Settled currency',
  'Authorised amount', 'Authorised currency', 'Category name', 'Expense ID', 'Receipt Number',
]

type Row = {
  settled: string
  authorised?: string
  merchant: string
  note?: string
  amount: string
  currency?: string
  authorisedAmount?: string
  authorisedCurrency?: string
  category?: string
  id: string
}

function csvCell(value: string): string {
  return /[",\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value
}

function csvRow(row: Row): string {
  const cells: Record<string, string> = {
    'Settled date': row.settled,
    'Authorised date': row.authorised ?? row.settled,
    'Merchant name': row.merchant,
    Note: row.note ?? '',
    'Settled amount': row.amount,
    'Settled currency': row.currency ?? 'SEK',
    'Authorised amount': row.authorisedAmount ?? row.amount,
    'Authorised currency': row.authorisedCurrency ?? row.currency ?? 'SEK',
    'Category name': row.category ?? 'Kontor',
    'Expense ID': row.id,
    'Receipt Number': `R-${row.id}`,
  }
  return HEADER.map((name) => csvCell(cells[name] ?? '')).join(',')
}

const ROWS: Row[] = [
  { settled: '2026-10-03', authorised: '2026-10-02', merchant: 'Kafé Test, Stockholm', note: 'Fika med kund', amount: '-436.65', id: 'exp-0001' },
  { settled: '2026-10-07', authorised: '2026-10-05', merchant: 'Testhotell Berlin', amount: '-1129.04', authorisedAmount: '-99.00', authorisedCurrency: 'EUR', id: 'exp-0002' },
  { settled: '2026-10-09', merchant: 'Kafé Test, Stockholm', note: 'Återbetalning', amount: '120.00', id: 'exp-0003' },
  { settled: '2026-10-10', merchant: '', category: 'Pleo-avgift', amount: '-99.00', id: 'exp-0004' },
]

const CSV = [HEADER.join(','), ...ROWS.map(csvRow)].join('\r\n')

const rowsOf = (content: string, filename = 'pleo.csv') =>
  parseBankFile(content, filename).transactions.map((t) => [t.date, t.description, t.amount, t.currency])

describe('Pleo: an export with its columns named after the data points', () => {
  it('is recognized without a column mapping', () => {
    expect(detectFileFormat(CSV, 'export.csv')?.id).toBe('pleo')
  })

  it('is recognized ahead of Länsförsäkringar, whose header-less check claims a row with two dates and an amount fifth', () => {
    expect(lansforsakringarFormat.detect(CSV, 'export.csv')).toBe(true)
    expect(detectFileFormat(CSV, 'export.csv')?.id).toBe('pleo')
  })

  it('reads each row on its settled date with its settled amount, in the settled currency, signed from the wallet', () => {
    const result = parseBankFile(CSV, 'export.csv')
    expect(result.format).toBe('pleo')
    expect(result.issues).toEqual([])
    expect(rowsOf(CSV)).toEqual([
      ['2026-10-03', 'Kafé Test, Stockholm - Fika med kund', -436.65, 'SEK'],
      ['2026-10-07', `Testhotell Berlin - ${formatAmount(99)} EUR`, -1129.04, 'SEK'],
      ['2026-10-09', 'Kafé Test, Stockholm - Återbetalning', 120, 'SEK'],
      ['2026-10-10', 'Pleo-avgift', -99, 'SEK'],
    ])
    expect(result.transactions.map((t) => t.counterparty)).toEqual([
      'Kafé Test, Stockholm',
      'Testhotell Berlin',
      'Kafé Test, Stockholm',
      null,
    ])
    expect(result.stats).toEqual({
      total_rows: 4,
      parsed_rows: 4,
      skipped_rows: 0,
      total_income: 120,
      total_expenses: -1664.69,
    })
  })

  it('needs no sign flip by default, and is flipped by the card check when Pleo lists expenses as positive', () => {
    expect(cardStatementPrintsPurchasesAsPlus(parseBankFile(CSV, 'export.csv').transactions)).toBe(false)
    const positive = [
      HEADER.join(','),
      csvRow({ settled: '2026-10-03', merchant: 'Kafé Test', amount: '436.65', id: 'exp-0011' }),
      csvRow({ settled: '2026-10-04', merchant: 'Bokhandel Test', amount: '89.00', id: 'exp-0012' }),
      csvRow({ settled: '2026-10-05', merchant: 'Parkering Test', amount: '45.50', id: 'exp-0013' }),
    ].join('\n')
    expect(cardStatementPrintsPurchasesAsPlus(parseBankFile(positive, 'export.csv').transactions)).toBe(true)
  })

  it('imports an expense once when two exports overlap: its external id is the expense id', () => {
    const first = parseBankFile(CSV, 'export.csv').transactions
    const overlap = parseBankFile([HEADER.join(','), csvRow(ROWS[1])].join('\n'), 'export-2.csv').transactions
    expect(toRawTransaction(overlap[0], 'pleo', 0).external_id).toBe(toRawTransaction(first[1], 'pleo', 1).external_id)
    expect(toRawTransaction(first[1], 'pleo', 1)).toMatchObject({ external_id: 'pleo_exp-0002', provider_transaction_id: 'exp-0002', import_source: 'csv_pleo' })
  })

  it('takes the authorised date when the export has no settled date column', () => {
    const content = [
      'Authorised date,Merchant name,Settled amount,Settled currency',
      '2026-10-05,Testbutik,-250.00,SEK',
    ].join('\n')
    expect(detectFileFormat(content, 'export.csv')?.id).toBe('pleo')
    expect(rowsOf(content)).toEqual([['2026-10-05', 'Testbutik', -250, 'SEK']])
  })

  it('reads a semicolon file with a decimal comma, and slash dates day first', () => {
    const swedish = [
      HEADER.join(';'),
      '03/10/2026;02/10/2026;Kafé Test;;-436,65;SEK;-436,65;SEK;Fika;exp-0021;R-0021',
      '14/10/2026;13/10/2026;Kafé Test;;1 120,00;SEK;1 120,00;SEK;Fika;exp-0022;R-0022',
    ].join('\n')
    expect(detectFileFormat(swedish, 'export.csv')?.id).toBe('pleo')
    const result = parseBankFile(swedish, 'export.csv')
    expect(result.issues).toEqual([])
    expect(rowsOf(swedish)).toEqual([
      ['2026-10-03', 'Kafé Test', -436.65, 'SEK'],
      ['2026-10-14', 'Kafé Test', 1120, 'SEK'],
    ])
  })

  it('reads slash dates month first when the file shows it, and warns when nothing settles the order', () => {
    const monthFirst = [
      HEADER.join(','),
      csvRow({ settled: '10/03/2026', merchant: 'Butik A', amount: '-10.00', id: 'exp-0031' }),
      csvRow({ settled: '10/14/2026', merchant: 'Butik B', amount: '-20.00', id: 'exp-0032' }),
    ].join('\n')
    expect(rowsOf(monthFirst).map(([date]) => date)).toEqual(['2026-10-03', '2026-10-14'])

    const undecided = [HEADER.join(','), csvRow({ settled: '03/10/2026', merchant: 'Butik A', amount: '-10.00', id: 'exp-0041' })].join('\n')
    const result = parseBankFile(undecided, 'export.csv')
    expect(result.transactions.map((t) => t.date)).toEqual(['2026-10-03'])
    expect(result.issues).toEqual([expect.objectContaining({ row: 0, severity: 'warning' })])
  })

  it('keeps a note that runs over two lines inside its row', () => {
    const content = [
      HEADER.join(','),
      csvRow({ settled: '2026-10-02', merchant: 'Bokhandeln Test', note: 'Pärmar\noch pennor', amount: '-89.00', id: 'exp-0051' }),
      csvRow({ settled: '2026-10-03', merchant: 'Parkering Test', amount: '-45.50', id: 'exp-0052' }),
    ].join('\n')
    expect(rowsOf(content)).toEqual([
      ['2026-10-02', 'Bokhandeln Test - Pärmar och pennor', -89, 'SEK'],
      ['2026-10-03', 'Parkering Test', -45.5, 'SEK'],
    ])
  })
})

describe('Pleo: the same export as Excel', () => {
  function workbook(rows: (string | number)[][]): ArrayBuffer {
    const book = XLSX.utils.book_new()
    XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet(rows), 'Export')
    return XLSX.write(book, { bookType: 'xlsx', type: 'array' }) as ArrayBuffer
  }

  it('is recognized and read with the amounts the sheet holds', async () => {
    const bytes = workbook([
      HEADER,
      ['2026-10-03', '2026-10-02', 'Kafé Test', '', -436.65, 'SEK', -436.65, 'SEK', 'Fika', 'exp-0061', 'R-0061'],
      ['2026-10-07', '2026-10-05', 'Testhotell Berlin', '', -1129.04, 'SEK', -99, 'EUR', 'Resor', 'exp-0062', 'R-0062'],
    ])
    const { content } = await decodeBankFile(bytes, 'export.xlsx')
    expect(detectFileFormat(content, 'export.xlsx')?.id).toBe('pleo')
    expect(rowsOf(content, 'export.xlsx')).toEqual([
      ['2026-10-03', 'Kafé Test', -436.65, 'SEK'],
      ['2026-10-07', `Testhotell Berlin - ${formatAmount(99)} EUR`, -1129.04, 'SEK'],
    ])
  })
})

describe('Pleo: what is not imported', () => {
  it('refuses an export in the multiple-line layout, where each expense stands on a debit and a credit line', () => {
    const multiLine = [
      HEADER.join(','),
      csvRow({ settled: '2026-10-03', merchant: 'Kafé Test', amount: '-436.65', id: 'exp-0071' }),
      csvRow({ settled: '2026-10-03', merchant: 'Kafé Test', amount: '-436.65', id: 'exp-0071' }),
    ].join('\n')
    const result = parseBankFile(multiLine, 'export.csv')
    expect(result.format).toBe('pleo')
    expect(result.transactions).toEqual([])
    expect(result.issues).toEqual([expect.objectContaining({ row: 0, severity: 'error' })])
    expect(parseBankFile(multiLine, 'export.csv', 'pleo').transactions).toEqual([])
  })

  it('leaves out an expense that is authorised but not settled, without calling it unread', () => {
    const content = [
      HEADER.join(','),
      csvRow({ settled: '', authorised: '2026-10-11', merchant: 'Hyrbil Test', amount: '', authorisedAmount: '-2400.00', id: 'exp-0081' }),
      csvRow({ settled: '2026-10-05', merchant: 'Butik Test', amount: '-30.00', id: 'exp-0082' }),
    ].join('\n')
    const result = parseBankFile(content, 'export.csv')
    expect(rowsOf(content)).toEqual([['2026-10-05', 'Butik Test', -30, 'SEK']])
    expect(unreadRows(result)).toEqual([])
    expect(result.issues).toEqual([expect.objectContaining({ row: 2, severity: 'info' })])
  })

  it('names a row it cannot read, and leaves a zero row out without calling it unread', () => {
    const content = [
      HEADER.join(','),
      csvRow({ settled: '2026-13-40', merchant: 'Fel datum', amount: '-10.00', id: 'exp-0091' }),
      csvRow({ settled: '2026-10-03', merchant: 'Fel belopp', amount: 'abc', id: 'exp-0092' }),
      csvRow({ settled: '2026-10-04', merchant: 'Kortkontroll', amount: '0.00', id: 'exp-0093' }),
      csvRow({ settled: '2026-10-05', merchant: 'Butik Test', amount: '-30.00', id: 'exp-0094' }),
    ].join('\n')
    const result = parseBankFile(content, 'export.csv')
    expect(rowsOf(content)).toEqual([['2026-10-05', 'Butik Test', -30, 'SEK']])
    expect(unreadRows(result).map((issue) => issue.row)).toEqual([2, 3])
    expect(result.issues.find((issue) => issue.row === 4)?.severity).toBe('info')
    expect(result.stats).toMatchObject({ total_rows: 4, parsed_rows: 1, skipped_rows: 3 })
  })

  it('refuses a file that stops inside a quoted field, so no row of a cut export lands', () => {
    const cut = `${HEADER.join(',')}\n${csvRow({ settled: '2026-10-02', merchant: 'Test', amount: '-10.00', id: 'exp-0101' })}\n2026-10-03,2026-10-03,"Butik Test`
    const result = parseBankFile(cut, 'export.csv')
    expect(result.format).toBe('pleo')
    expect(result.transactions).toEqual([])
    expect(result.issues).toEqual([expect.objectContaining({ row: 0, severity: 'error' })])
  })

  it('answers a file chosen as Pleo that is not one with the columns it has and the ones it needs', () => {
    const other = 'Date,Merchant,Amount,Currency\n2026-10-02,Test,-10.00,SEK'
    const refused = parseBankFile(other, 'fil.csv', 'pleo')
    expect(refused.transactions).toEqual([])
    expect(refused.unrecognized_columns?.found).toEqual(['Date', 'Merchant', 'Amount', 'Currency'])
    expect(refused.unrecognized_columns?.expected.amount).toEqual(['Settled amount'])
  })

  it('does not claim a card export that names its amount and currency columns otherwise', () => {
    const mynt = 'Transaction date,Amount,Currency,Original amount,Original currency,Description,Settlement status,Card number\n2026-10-02,-10.00,SEK,,,Test,Settled,**** 4190'
    expect(pleoFormat.detect(mynt, 'rapport.csv')).toBe(false)
    expect(detectFileFormat(mynt, 'rapport.csv')?.id).toBe('mynt')
  })
})
