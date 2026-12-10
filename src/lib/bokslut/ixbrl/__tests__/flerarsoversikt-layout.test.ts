/**
 * The flerårsöversikt table of the K2 and K3 iXBRL documents, laid out as the
 * PDFs and the screens print it (flerarsoversikt-table.ts): one row per key
 * figure under its heading, one column per year, the newest year first, each
 * column tagged in its own contexts (column n in period<n> and balans<n>).
 *
 * The facts are pinned as the document tagged them before the PDFs took the
 * same layout from the same definition: as many, in the same order, each with
 * the same concept, context, unit, decimals, scale, sign and shown value.
 */
import { describe, expect, it } from 'vitest'
import { generateK2IxbrlDocument } from '../document/k2-document'
import { generateK3IxbrlDocument } from '../document/k3-document'
import type { IxbrlArsredovisningInput } from '../types'
import { makeInput, makeK3Input } from './fixtures'

const MINUS = String.fromCharCode(0x2212)

/** The flerårsöversikt table of a document. */
function overview(xhtml: string): string {
  const start = xhtml.indexOf('<table><tr><th>Flerårsöversikt')
  expect(start).toBeGreaterThan(0)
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
