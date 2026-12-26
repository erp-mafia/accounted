/**
 * Reading a CSV pay file: one row per employee, date and code, with a header
 * row naming the columns. For a system without PAXml, or a spreadsheet.
 *
 *   Anställningsnummer;Datum;Kod;Antal;À-pris;Belopp;Benämning;Kostnadsställe;Projekt
 *   117;2026-11-14;OB1;6,5;;;OB kväll;100;
 *   117;2026-11-03;SJK;8;;;;;
 *
 * Columns are found by name, Swedish or English, in any order; only the
 * employee number, date, code and a quantity or amount are needed. The codes
 * mean what PAXml's do (ARB worked hours, SJK sick, VAB, ...), and any other
 * code is a pay code. Semicolon, tab or comma separated; a decimal comma or
 * point, whichever the file's numbers prove.
 */
import { splitCsvRecords } from '@/lib/csv-records'
import { isClockTime } from '@/lib/invariants/clock-time'
import { isSaneDateString } from '@/lib/invariants/iso-date'
import { inferDecimalMark, parseSwedishAmount, type DecimalMark } from '@/lib/money'
import { standardCodeRoute } from './codes'
import type { ParsedPayFile, PayFileProblem, PayFileTransaction } from './types'

type Column =
  | 'employeeNumber'
  | 'date'
  | 'code'
  | 'quantity'
  | 'unitPrice'
  | 'amount'
  | 'name'
  | 'startTime'
  | 'endTime'
  | 'costCentre'
  | 'project'

const HEADERS: Record<Column, readonly string[]> = {
  employeeNumber: ['anställningsnummer', 'anstnr', 'anst.nr', 'anstid', 'employee_number', 'employee number', 'employee'],
  date: ['datum', 'date', 'dag'],
  code: ['kod', 'löneart', 'lonart', 'lönekod', 'lonkod', 'tidkod', 'code', 'pay_type_code', 'pay type code'],
  quantity: ['antal', 'timmar', 'quantity', 'hours'],
  unitPrice: ['à-pris', 'a-pris', 'apris', 'à pris', 'pris', 'unit_price', 'unit price'],
  amount: ['belopp', 'amount'],
  name: ['benämning', 'benamning', 'beskrivning', 'text', 'description'],
  startTime: ['starttid', 'start', 'start_time'],
  endTime: ['sluttid', 'slut', 'end_time', 'end'],
  costCentre: ['kostnadsställe', 'kst', 'cost_centre', 'cost center', 'cost_center'],
  project: ['projekt', 'project'],
}

function normalizeHeader(cell: string): string {
  return cell.trim().toLocaleLowerCase('sv-SE').replace(/^\ufeff/, '')
}

/** The delimiter the header row uses most: semicolon, tab or comma. */
function detectDelimiter(firstLine: string): string {
  const counts = [';', '\t', ','].map((d) => [d, firstLine.split(d).length - 1] as const)
  counts.sort((a, b) => b[1] - a[1])
  return counts[0][1] > 0 ? counts[0][0] : ';'
}

function clock(value: string): string | null | 'invalid' {
  if (!value) return null
  const match = value.match(/^(\d{1,2})[:.](\d{2})(?::(\d{2}))?$/)
  if (!match) return 'invalid'
  const hh = match[1].padStart(2, '0')
  const time = `${hh}:${match[2]}:${match[3] ?? '00'}`
  return isClockTime(time) ? time : 'invalid'
}

/** Whether the text looks like a CSV pay file: a header row naming a code and a date column. */
export function looksLikePayCsv(source: string): boolean {
  const firstLine = source.replace(/^\ufeff/, '').split(/\r?\n/, 1)[0] ?? ''
  const cells = firstLine.split(detectDelimiter(firstLine)).map(normalizeHeader)
  return HEADERS.code.some((h) => cells.includes(h)) && HEADERS.date.some((h) => cells.includes(h))
}

export function parsePayCsv(source: string): ParsedPayFile {
  const body = source.replace(/^\ufeff/, '')
  const delimiter = detectDelimiter(body.split(/\r?\n/, 1)[0] ?? '')
  const { records, unterminated } = splitCsvRecords(body, delimiter)
  const problems: PayFileProblem[] = []
  const transactions: PayFileTransaction[] = []
  const empty: ParsedPayFile = { format: 'csv', version: null, program: null, orgNumber: null, people: {}, transactions, problems }

  const [header, ...rows] = records
  if (!header) return empty
  const index = new Map<Column, number>()
  const cells = header.map(normalizeHeader)
  for (const [column, names] of Object.entries(HEADERS) as Array<[Column, readonly string[]]>) {
    const at = cells.findIndex((cell) => names.includes(cell))
    if (at !== -1) index.set(column, at)
  }
  for (const needed of ['employeeNumber', 'date', 'code'] as const) {
    if (!index.has(needed)) {
      problems.push({ position: 0, message: `The header row has no ${HEADERS[needed][0]} column.` })
    }
  }
  if (!index.has('quantity') && !index.has('amount')) {
    problems.push({ position: 0, message: 'The header row has neither an antal nor a belopp column.' })
  }
  if (problems.length > 0) return empty

  const cell = (row: string[], column: Column) => {
    const at = index.get(column)
    return at === undefined ? '' : (row[at] ?? '').trim()
  }
  // Delimiter first: a comma-separated file can only write decimal points.
  const numberColumns: Column[] = ['quantity', 'unitPrice', 'amount']
  const mark: DecimalMark | undefined =
    delimiter === ','
      ? '.'
      : (inferDecimalMark(rows.flatMap((row) => numberColumns.map((column) => cell(row, column)))) ?? undefined)
  const number = (value: string): number | null | 'invalid' => {
    if (!value) return null
    return parseSwedishAmount(value, mark) ?? 'invalid'
  }

  rows.forEach((row, i) => {
    const position = i + 1
    const fail = (message: string) => problems.push({ position, message })
    const code = cell(row, 'code')
    const date = cell(row, 'date')
    const quantity = number(cell(row, 'quantity'))
    const unitPrice = number(cell(row, 'unitPrice'))
    const amount = number(cell(row, 'amount'))
    const startTime = clock(cell(row, 'startTime'))
    const endTime = clock(cell(row, 'endTime'))
    if (!code) return fail('The row has no code.')
    if (!isSaneDateString(date)) return fail(`${code}: the date is not a date (YYYY-MM-DD).`)
    if (quantity === 'invalid' || unitPrice === 'invalid' || amount === 'invalid') return fail(`${code}: a number is not a number.`)
    if (startTime === 'invalid' || endTime === 'invalid') return fail(`${code}: a time is not a time (HH:MM).`)
    if (quantity === null && amount === null) return fail(`${code}: the row has neither antal nor belopp.`)
    const route = standardCodeRoute(code)
    const dimensions: Record<string, string> = {}
    if (cell(row, 'costCentre')) dimensions['1'] = cell(row, 'costCentre')
    if (cell(row, 'project')) dimensions['6'] = cell(row, 'project')
    transactions.push({
      position,
      section: route && route.kind !== 'base_pay' ? 'time' : 'pay',
      code,
      name: cell(row, 'name') || null,
      employeeNumber: cell(row, 'employeeNumber') || null,
      date,
      from: null,
      to: null,
      startTime,
      endTime,
      startsNextDay: null,
      quantity,
      unitPrice,
      amount,
      extentPercent: null,
      dimensions,
    })
  })
  if (unterminated) problems.push({ position: records.length - 1, message: 'The file ends inside a quoted field: it may be cut short.' })
  return { ...empty, transactions, problems }
}
