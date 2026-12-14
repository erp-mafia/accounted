/**
 * The flerårsöversikt table of the K2 and K3 iXBRL documents, laid out as the
 * PDFs and the screens print it (flerarsoversikt-table.ts): one row per key
 * figure under its heading, one column per year, the newest year first, each
 * column tagged in its own contexts (column n in period<n> and balans<n>).
 *
 * The facts are pinned as the document tagged them before the PDFs took the
 * same layout from the same definition: as many, in the same order, each with
 * the same concept, context, unit, decimals, scale, sign and shown value.
 *
 * On an A4 sheet of Bolagsverket's PDF the table of four years fits the line:
 * a column heading wraps between its words ("Räkenskapsår" over "2025/2026"),
 * and a year whose name holds a word too wide for its column is headed by the
 * product's name for its dates.
 */
import { describe, expect, it } from 'vitest'
import { fiscalYearName } from '@/lib/bookkeeping/suggest-fiscal-period'
import { generateK2IxbrlDocument } from '../document/k2-document'
import { generateK3IxbrlDocument } from '../document/k3-document'
import { narrowestTableWidth, TEXT_WIDTH } from '../document/print-model'
import { yearHeading } from '../document/sections'
import type { IxbrlArsredovisningInput } from '../types'
import { makeInput, makeK3Input } from './fixtures'

const MINUS = String.fromCharCode(0x2212)

/** The flerårsöversikt table of a document, whatever its class. */
function overview(xhtml: string): string {
  const heading = xhtml.indexOf('<tr><th>Flerårsöversikt')
  expect(heading).toBeGreaterThan(0)
  const start = xhtml.lastIndexOf('<table', heading)
  return xhtml.slice(start, xhtml.indexOf('</table>', start) + '</table>'.length)
}

/** The table's rows as the reader sees them: a line per row, a cell per th or td, tags stripped. */
function grid(table: string): string[][] {
  return [...table.matchAll(/<tr>([\s\S]*?)<\/tr>/g)].map((row) =>
    [...row[1].matchAll(/<t[hd][^>]*>([\s\S]*?)<\/t[hd]>/g)].map((cell) => cell[1].split(/<[^>]*>/).join('')),
  )
}

/** concept, contextRef, unitRef, decimals, scale, sign, the value as shown (with its presentational minus). */
type Fact = [string, string, string, string, string, string, string]

const FACT_RE = new RegExp(`(${MINUS})?<ix:nonFraction ([^>]*)>([^<]*)</ix:nonFraction>`, 'g')

function facts(html: string): Fact[] {
  return [...html.matchAll(FACT_RE)].map((match) => {
    const attr = (key: string) => new RegExp(`(?:^| )${key}="([^"]*)"`).exec(match[2])?.[1] ?? ''
    expect(attr('format')).toBe('ixt:numspacecomma')
    return [
      attr('name').replace(/^se-gen-base:/, ''),
      attr('contextRef'),
      attr('unitRef'),
      attr('decimals'),
      attr('scale'),
      attr('sign'),
      `${match[1] ?? ''}${match[3]}`,
    ]
  })
}

/** The context a column's facts sit in: every fact of a row's cell n is in period<n-1> or balans<n-1>. */
function cellContexts(table: string): string[][] {
  return [...table.matchAll(/<tr>([\s\S]*?)<\/tr>/g)].slice(1).map((row) =>
    [...row[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map((cell, column) => {
      const contexts = facts(cell[1]).map((fact) => fact[1])
      for (const context of contexts) expect(context).toMatch(new RegExp(`^(period|balans)${column}$`))
      return contexts.join(',')
    }),
  )
}

/** The K2 fixture with a loss and a negative soliditet in its oldest year, which has no resultaträkning of its own. */
function withOldestYearLoss(input: IxbrlArsredovisningInput): IxbrlArsredovisningInput {
  const fb = input.forvaltningsberattelse
  fb.flerarsoversikt[2] = { ...fb.flerarsoversikt[2], resultatEfterFinansiellaPoster: -25_400, soliditetPct: -3.2 }
  return input
}

/** The K3 fixture with balansomslutning for the year and the year before, none for the oldest year. */
function withBalanceSheetTotals(input: IxbrlArsredovisningInput): IxbrlArsredovisningInput {
  const fb = input.forvaltningsberattelse
  fb.flerarsoversikt = fb.flerarsoversikt.map((row, index) =>
    index === 2
      ? row
      : { ...row, balansomslutning: index === 0 ? input.totals.tillgangar.current : (input.totals.tillgangar.previous ?? 0) },
  )
  return input
}

function tkr(input: IxbrlArsredovisningInput): IxbrlArsredovisningInput {
  input.forvaltningsberattelse.flerarsoversiktTkr = true
  return input
}

/**
 * The input with `count` years in the flerårsöversikt, the newest first:
 * broken years (July to June, the newest 2025/2026) or calendar years (the
 * newest 2025), each named by `name`, by default as the product names a
 * year (fiscalYearName). The year and the year before keep the figures the
 * resultaträkning repeats; an older year has the oldest row's.
 */
function withYears(
  input: IxbrlArsredovisningInput,
  count: number,
  kind: 'broken' | 'calendar',
  name: (start: string, end: string) => string = fiscalYearName,
): IxbrlArsredovisningInput {
  const periods = Array.from({ length: count }, (_, index) => {
    const year = 2025 - index
    return kind === 'broken'
      ? { start: `${year}-07-01`, end: `${year + 1}-06-30` }
      : { start: `${year}-01-01`, end: `${year}-12-31` }
  })
  input.period = periods[0]
  input.previousPeriod = periods[1]
  const fb = input.forvaltningsberattelse
  fb.flerarsoversikt = periods.map((period, index) => ({
    ...fb.flerarsoversikt[Math.min(index, fb.flerarsoversikt.length - 1)],
    year: name(period.start, period.end),
  }))
  fb.flerarsPerioder = periods
  return input
}

/** 100 px: the room left on the A4 line beside the widest flerårsöversikt, in points. */
const ROOM = 75

/** A year named with its dates as one word, which has no place to wrap: "20250701-20260630". */
const oneWord = (start: string, end: string): string => `${start.replace(/-/g, '')}-${end.replace(/-/g, '')}`

describe('the K2 flerårsöversikt in the iXBRL document', () => {
  it('heads the columns with the years, the newest first, and the rows with the key figures', () => {
    const table = overview(generateK2IxbrlDocument(makeInput()).xhtml)
    expect(grid(table)).toEqual([
      ['Flerårsöversikt (kr)', '2025', '2024', '2023'],
      ['Nettoomsättning', '1 000 000', '500 000', '300 000'],
      ['Resultat efter finansiella poster', '151 340', '60 000', '25 000'],
      ['Soliditet (%)', '64,5', '49,4', '41,0'],
    ])
    expect(cellContexts(table)).toEqual([
      ['period0', 'period1', 'period2'],
      ['period0', 'period1', 'period2'],
      ['balans0', 'balans1', 'balans2'],
    ])
  })

  it('tags the facts it tagged before, in kronor', () => {
    expect(facts(overview(generateK2IxbrlDocument(makeInput()).xhtml))).toEqual([
      ['Nettoomsattning', 'period0', 'SEK', '0', '0', '', '1 000 000'],
      ['Nettoomsattning', 'period1', 'SEK', '0', '0', '', '500 000'],
      ['Nettoomsattning', 'period2', 'SEK', '0', '0', '', '300 000'],
      ['ResultatEfterFinansiellaPoster', 'period0', 'SEK', '0', '0', '', '151 340'],
      ['ResultatEfterFinansiellaPoster', 'period1', 'SEK', '0', '0', '', '60 000'],
      ['ResultatEfterFinansiellaPoster', 'period2', 'SEK', '0', '0', '', '25 000'],
      ['Soliditet', 'balans0', 'procent', '3', '-2', '', '64,5'],
      ['Soliditet', 'balans1', 'procent', '3', '-2', '', '49,4'],
      ['Soliditet', 'balans2', 'procent', '3', '-2', '', '41,0'],
    ])
  })

  it('tags the facts it tagged before, a loss and a negative soliditet signed, in kronor and in tkr', () => {
    const kronor = overview(generateK2IxbrlDocument(withOldestYearLoss(makeInput())).xhtml)
    expect(grid(kronor).slice(2)).toEqual([
      ['Resultat efter finansiella poster', '151 340', '60 000', `${MINUS}25 400`],
      ['Soliditet (%)', '64,5', '49,4', `${MINUS}3,2`],
    ])
    expect(facts(kronor).filter((fact) => fact[1].endsWith('2'))).toEqual([
      ['Nettoomsattning', 'period2', 'SEK', '0', '0', '', '300 000'],
      ['ResultatEfterFinansiellaPoster', 'period2', 'SEK', '0', '0', '-', `${MINUS}25 400`],
      ['Soliditet', 'balans2', 'procent', '3', '-2', '-', `${MINUS}3,2`],
    ])

    const thousands = overview(generateK2IxbrlDocument(tkr(withOldestYearLoss(makeInput()))).xhtml)
    expect(grid(thousands)[0]).toEqual(['Flerårsöversikt (tkr)', '2025', '2024', '2023'])
    expect(facts(thousands)).toEqual([
      ['Nettoomsattning', 'period0', 'SEK', '-3', '3', '', '1 000'],
      ['Nettoomsattning', 'period1', 'SEK', '-3', '3', '', '500'],
      ['Nettoomsattning', 'period2', 'SEK', '-3', '3', '', '300'],
      ['ResultatEfterFinansiellaPoster', 'period0', 'SEK', '-3', '3', '', '151'],
      ['ResultatEfterFinansiellaPoster', 'period1', 'SEK', '-3', '3', '', '60'],
      ['ResultatEfterFinansiellaPoster', 'period2', 'SEK', '-3', '3', '-', `${MINUS}25`],
      ['Soliditet', 'balans0', 'procent', '3', '-2', '', '64,5'],
      ['Soliditet', 'balans1', 'procent', '3', '-2', '', '49,4'],
      ['Soliditet', 'balans2', 'procent', '3', '-2', '-', `${MINUS}3,2`],
    ])
  })
})

describe('the K3 flerårsöversikt in the iXBRL document', () => {
  it('puts balansomslutning between resultat efter finansiella poster and soliditet, empty for a year without one', () => {
    const table = overview(generateK3IxbrlDocument(withBalanceSheetTotals(makeK3Input())).xhtml)
    expect(grid(table)).toEqual([
      ['Flerårsöversikt (kr)', '2025', '2024', '2023'],
      ['Nettoomsättning', '1 000 000', '500 000', '300 000'],
      ['Resultat efter finansiella poster', '151 340', '60 000', '25 000'],
      ['Balansomslutning', '380 000', '253 000', ''],
      ['Soliditet (%)', '64,5', '49,4', '41,0'],
    ])
    expect(cellContexts(table)[2]).toEqual(['balans0', 'balans1', ''])
  })

  it('tags the facts it tagged before, in tkr', () => {
    expect(facts(overview(generateK3IxbrlDocument(tkr(withBalanceSheetTotals(makeK3Input()))).xhtml))).toEqual([
      ['Nettoomsattning', 'period0', 'SEK', '-3', '3', '', '1 000'],
      ['Nettoomsattning', 'period1', 'SEK', '-3', '3', '', '500'],
      ['Nettoomsattning', 'period2', 'SEK', '-3', '3', '', '300'],
      ['ResultatEfterFinansiellaPoster', 'period0', 'SEK', '-3', '3', '', '151'],
      ['ResultatEfterFinansiellaPoster', 'period1', 'SEK', '-3', '3', '', '60'],
      ['ResultatEfterFinansiellaPoster', 'period2', 'SEK', '-3', '3', '', '25'],
      ['Tillgangar', 'balans0', 'SEK', '-3', '3', '', '380'],
      ['Tillgangar', 'balans1', 'SEK', '-3', '3', '', '253'],
      ['Soliditet', 'balans0', 'procent', '3', '-2', '', '64,5'],
      ['Soliditet', 'balans1', 'procent', '3', '-2', '', '49,4'],
      ['Soliditet', 'balans2', 'procent', '3', '-2', '', '41,0'],
    ])
  })
})

describe('the flerårsöversikt on an A4 sheet of Bolagsverket\'s PDF', () => {
  type Shape = (input: IxbrlArsredovisningInput) => IxbrlArsredovisningInput
  const documents: Array<[string, (shape: Shape) => string]> = [
    ['K2', (shape) => generateK2IxbrlDocument(shape(makeInput())).xhtml],
    ['K3', (shape) => generateK3IxbrlDocument(shape(withBalanceSheetTotals(makeK3Input()))).xhtml],
  ]
  const shapes: Array<[string, Shape]> = [
    ['four broken years', (input) => withYears(input, 4, 'broken')],
    ['four broken years in tkr', (input) => tkr(withYears(input, 4, 'broken'))],
    ['four calendar years', (input) => withYears(input, 4, 'calendar')],
  ]
  const cases = documents.flatMap(([framework, make]) => shapes.map(([shape, apply]) => [framework, shape, make, apply] as const))

  it.each(cases)('%s, %s: the headings wrap and the table fits the line with 100 px to spare', (_, __, make, apply) => {
    const table = overview(make(apply))
    expect(narrowestTableWidth(table)).toBeLessThanOrEqual(TEXT_WIDTH - ROOM)
    expect(table.startsWith('<table class="ar-flerars">')).toBe(true)
    // With headings that never wrap, as the table was printed before, the
    // oldest year ran past the right margin.
    expect(narrowestTableWidth(table.replace('<table class="ar-flerars">', '<table>'))).toBeGreaterThan(TEXT_WIDTH)
  })

  it('heads the columns of four broken years with their names, wrapping between the words', () => {
    expect(grid(overview(documents[0][1]((input) => withYears(input, 4, 'broken'))))[0]).toEqual([
      'Flerårsöversikt (kr)',
      'Räkenskapsår 2025/2026',
      'Räkenskapsår 2024/2025',
      'Räkenskapsår 2023/2024',
      'Räkenskapsår 2022/2023',
    ])
  })

  it.each(documents)('%s: a year named with one word too wide for its column is headed by the product\'s name, and the facts stay', (_, make) => {
    const named = overview(make((input) => withYears(input, 4, 'broken', oneWord)))
    const productNamed = overview(make((input) => withYears(input, 4, 'broken')))
    expect(grid(named)[0].slice(1)).toEqual([
      'Räkenskapsår 2025/2026',
      'Räkenskapsår 2024/2025',
      'Räkenskapsår 2023/2024',
      'Räkenskapsår 2022/2023',
    ])
    expect(facts(named)).toEqual(facts(productNamed))
    expect(narrowestTableWidth(named)).toBeLessThanOrEqual(TEXT_WIDTH - ROOM)
  })
})

describe('yearHeading', () => {
  const broken = { start: '2022-11-01', end: '2023-10-31' }

  it('keeps the product\'s own names and every name whose words fit a column', () => {
    for (const [name, period] of [
      ['Räkenskapsår 2025', { start: '2025-01-01', end: '2025-12-31' }],
      ['Räkenskapsår 2022/2023', broken],
      ['2025', { start: '2025-01-01', end: '2025-12-31' }],
      ['2022/2023', broken],
      ['2022-11-01 till 2023-10-31', broken],
    ] as const) {
      expect(yearHeading(name, period)).toBe(name)
    }
  })

  it('heads a year whose name holds a wider word by the product\'s name for its dates', () => {
    expect(yearHeading('20221101-20231031', broken)).toBe('Räkenskapsår 2022/2023')
    expect(yearHeading(`2022-11-01${String.fromCharCode(0x2013)}2023-10-31`, broken)).toBe('Räkenskapsår 2022/2023')
    // Twelve capitals print far wider than the twelve letters of "Räkenskapsår".
    expect(yearHeading('RÄKENSKAPSÅR 2022/2023', broken)).toBe('Räkenskapsår 2022/2023')
    expect(yearHeading('Verksamhetsåret 2025', { start: '2025-01-01', end: '2025-12-31' })).toBe('Räkenskapsår 2025')
  })

  it('keeps the name of a year without dates', () => {
    expect(yearHeading('20221101-20231031', undefined)).toBe('20221101-20231031')
  })

  it.each([
    ['digits', '2022110120231031'],
    ['small letters', 'räkenskapsårsperiodens'],
    ['capitals', 'RÄKENSKAPSÅRSPERIODENS'],
    ['the widest capitals', 'MWMWMWMWMWMWMWMW'],
  ])('lets four years named with the longest word of %s it keeps fit beside the K3 rows with 100 px to spare', (_, letters) => {
    let word = ''
    for (const letter of letters) {
      if (yearHeading(word + letter, broken) !== word + letter) break
      word += letter
    }
    // The limit keeps a word some letters long, and never the whole run.
    expect(word.length).toBeGreaterThan(5)
    expect(word.length).toBeLessThan([...letters].length)
    const table = overview(
      generateK3IxbrlDocument(withYears(withBalanceSheetTotals(makeK3Input()), 4, 'broken', () => word)).xhtml,
    )
    expect(grid(table)[0].slice(1)).toEqual([word, word, word, word])
    expect(narrowestTableWidth(table)).toBeLessThanOrEqual(TEXT_WIDTH - ROOM)
  })
})
