/**
 * Reading a PAXml file (www.paxml.se): the Swedish format time, staffing and
 * HR systems export to payroll. Planday, Timezynk, Simployer, Mowin, Next
 * Project, Huma and others write it, version 1.x to 2.2.
 *
 * Read: the header (version, programnamn, foretagorgnr), the people's names
 * by anstid (personal), the time rows (tidtransaktioner/tidtrans) and the pay
 * rows (lonetransaktioner/lonetrans). Not read: schedules
 * (schematransaktioner), travel rows (resetransaktioner), balances and pay
 * slips, which carry no pay for the period. persnr is never kept: people are
 * matched on anstid, the employee number.
 *
 * Textual, with no XML dependency, through the shared readers (lib/xml).
 */
import { addDaysIso } from '@/lib/dates/iso'
import { isClockTime } from '@/lib/invariants/clock-time'
import { isSaneDateString } from '@/lib/invariants/iso-date'
import { roundOre } from '@/lib/money'
import { extractElements, extractNestedText, extractTextContent, plainXml, stripNamespacePrefixes } from '@/lib/xml/read'
import type { ParsedPayFile, PayFileProblem, PayFileTransaction } from './types'

/** An attribute of an element's start tag, entities decoded. */
function attribute(element: string, name: string): string | null {
  const startTag = element.match(/^<[^>]*>/)?.[0] ?? ''
  const match = startTag.match(new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i'))
  const value = (match?.[1] ?? match?.[2])?.trim()
  return value ? value : null
}

/** A child element's text, or null. */
function text(element: string, tag: string): string | null {
  return extractTextContent(element, tag)
}

/** xs:decimal as written: a dot, or a comma some exporters write. Two decimals, as the registers keep. */
function decimal(value: string | null): number | null | 'invalid' {
  if (value === null) return null
  const compact = value.replace(/\s/g, '')
  if (!/^-?\d+([.,]\d+)?$/.test(compact)) return 'invalid'
  return roundOre(Number(compact.replace(',', '.')))
}

/** xs:date or the date part of xs:dateTime. */
function day(value: string | null): string | null | 'invalid' {
  if (value === null) return null
  const date = value.slice(0, 10)
  return isSaneDateString(date) ? date : 'invalid'
}

/** xs:time (or the time part of an xs:dateTime, as versions before 2.2 write it) as HH:MM:SS. */
function clock(value: string | null): string | null | 'invalid' {
  if (value === null) return null
  const match = (value.includes('T') ? value.slice(value.indexOf('T') + 1) : value).match(/^(\d{2}):(\d{2})(?::(\d{2}))?/)
  if (!match) return 'invalid'
  const time = `${match[1]}:${match[2]}:${match[3] ?? '00'}`
  return isClockTime(time) ? time : 'invalid'
}

/**
 * Whether an xs:dateTime start is on the row's date or on the day after. Any
 * other date in it says nothing: some programs fill a time out with 0001-01-01.
 */
function startsNextDay(start: string | null, date: string | null): boolean | null {
  if (!start?.includes('T') || !date) return null
  const startDate = start.slice(0, start.indexOf('T'))
  if (startDate === date) return false
  return startDate === addDaysIso(date, 1) ? true : null
}

/** The row's dimensions: <resenheter><resenhet dim="1" id="100"/></resenheter>. */
function dimensions(element: string): Record<string, string> {
  const out: Record<string, string> = {}
  const block = element.match(/<resenheter(?:\s[^>]*)?>([\s\S]*?)<\/resenheter>/i)?.[1]
  if (!block) return out
  for (const match of block.matchAll(/<resenhet\b[^>]*>/gi)) {
    const dim = attribute(match[0], 'dim')
    const id = attribute(match[0], 'id')
    if (dim && /^\d{1,2}$/.test(dim) && id) out[String(Number(dim))] = id
  }
  return out
}

/** Whether the text is a PAXml document. */
export function isPaxml(xml: string): boolean {
  return /<(?:[\w.-]+:)?paxml[\s>]/i.test(xml)
}

/**
 * Read a PAXml document. A row that cannot be used is left out and named in
 * problems, with why; the others are read.
 */
export function parsePaxml(source: string): ParsedPayFile {
  const xml = plainXml(stripNamespacePrefixes(source))
  const problems: PayFileProblem[] = []
  const transactions: PayFileTransaction[] = []

  const people: Record<string, string> = {}
  for (const person of extractElements(xml, 'person')) {
    const number = attribute(person, 'anstid')
    if (!number) continue
    const name = [text(person, 'fornamn'), text(person, 'efternamn')].filter(Boolean).join(' ')
    if (name) people[number] = name
  }

  let position = 0
  const read = (element: string, section: 'time' | 'pay') => {
    position += 1
    const code = section === 'time' ? text(element, 'tidkod') : (text(element, 'lonart') ?? text(element, 'lonkod'))
    const date = day(text(element, 'datum'))
    const from = day(text(element, 'datumfrom'))
    const to = day(text(element, 'datumtom'))
    const startTime = section === 'time' ? clock(text(element, 'starttid')) : null
    const endTime = section === 'time' ? clock(text(element, 'sluttid')) : null
    const quantity = decimal(text(element, section === 'time' ? 'timmar' : 'antal'))
    const unitPrice = section === 'pay' ? decimal(text(element, 'apris')) : null
    const amount = section === 'pay' ? decimal(text(element, 'belopp')) : null
    const extent = section === 'time' ? decimal(text(element, 'omfattning')) : null

    const fail = (message: string) => problems.push({ position, message })
    if (!code) return fail(section === 'time' ? 'The time row has no tidkod.' : 'The pay row has no lonart or lonkod.')
    if (date === 'invalid' || from === 'invalid' || to === 'invalid') return fail(`${code}: a date is not a valid date.`)
    if (date === null && (from === null || to === null)) return fail(`${code}: the row has no date (datum, or datumfrom and datumtom).`)
    if (from !== null && to !== null && from > to) return fail(`${code}: datumfrom is after datumtom.`)
    if (startTime === 'invalid' || endTime === 'invalid') return fail(`${code}: starttid or sluttid is not a time.`)
    if (quantity === 'invalid' || unitPrice === 'invalid' || amount === 'invalid' || extent === 'invalid') {
      return fail(`${code}: a number is not a number.`)
    }
    if (section === 'pay' && quantity === null && amount === null) return fail(`${code}: the pay row has neither antal nor belopp.`)

    transactions.push({
      position,
      section,
      code,
      name: section === 'pay' ? text(element, 'benamning') : null,
      employeeNumber: attribute(element, 'anstid'),
      date: date ?? null,
      from: date === null ? from : null,
      to: date === null ? to : null,
      startTime,
      endTime,
      startsNextDay: startTime === null ? null : startsNextDay(text(element, 'starttid'), date),
      quantity,
      unitPrice,
      amount,
      extentPercent: extent,
      dimensions: dimensions(element),
    })
  }

  for (const row of extractElements(xml, 'tidtrans')) read(row, 'time')
  for (const row of extractElements(xml, 'lonetrans')) read(row, 'pay')

  return {
    format: 'paxml',
    version: extractNestedText(xml, 'header', 'version'),
    program: extractNestedText(xml, 'header', 'programnamn'),
    orgNumber: extractNestedText(xml, 'header', 'foretagorgnr'),
    people,
    transactions,
    problems,
  }
}
