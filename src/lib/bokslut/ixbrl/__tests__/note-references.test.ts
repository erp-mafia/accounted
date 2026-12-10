/**
 * The Not column of the iXBRL document's resultaträkning and balansräkning
 * (IxbrlArsredovisningInput.noteReferences, note-references.ts): a column
 * between the post and its amounts with the numbers of the notes on the
 * line, each a link to its note's heading. It is presentation only: the
 * document tags the same facts with the column as without it.
 */
import { describe, expect, it } from 'vitest'
import { statementNoteReferences } from '@/lib/bokslut/arsredovisning/note-references'
import { generateK2IxbrlDocument } from '../document/k2-document'
import { generateK3IxbrlDocument } from '../document/k3-document'
import type { IxbrlArsredovisningInput } from '../types'
import {
  makeCompleteFixedAssetNoteInput,
  makeCompleteK3Input,
  makeInput,
  makeK3FixedAssetNoteInput,
} from './fixtures'

/** A tagged fact as a comparable record: element, concept, context, attributes and value. */
interface Fact {
  tag: string
  name: string
  contextRef: string
  attrs: string
  value: string
}

function attr(attrs: string, name: string): string {
  return attrs.match(new RegExp(`\\s${name}="([^"]*)"`))?.[1] ?? ''
}

/** Every ix fact of a document (nonFraction, nonNumeric, tuple), sorted; continuations are part of their fact's text. */
function ixFacts(xhtml: string): Fact[] {
  const token = /<(\/?)ix:(nonFraction|nonNumeric|tuple|continuation)\b([^>]*?)(\/?)>/g
  const stack: Array<{ tag: string; attrs: string; start: number }> = []
  const facts: Fact[] = []
  const record = (tag: string, attrs: string, inner: string): Fact => ({
    tag,
    name: attr(attrs, 'name'),
    contextRef: attr(attrs, 'contextRef'),
    attrs: ['unitRef', 'decimals', 'scale', 'format', 'sign', 'tupleRef', 'order', 'continuedAt']
      .map((name) => `${name}=${attr(attrs, name)}`)
      .join(';'),
    value: inner.split(/<[^>]*>/).join('').replace(/\s+/g, ' ').trim(),
  })
  let match: RegExpExecArray | null
  while ((match = token.exec(xhtml))) {
    const [whole, closing, tag, attrs, selfClosing] = match
    if (closing) {
      const open = stack.pop()
      if (!open || open.tag !== tag) throw new Error(`unbalanced ix:${tag}`)
      if (tag !== 'continuation') facts.push(record(tag, open.attrs, xhtml.slice(open.start, match.index)))
    } else if (selfClosing) {
      if (tag !== 'continuation') facts.push(record(tag, attrs, ''))
    } else {
      stack.push({ tag, attrs, start: match.index + whole.length })
    }
  }
  expect(stack).toEqual([])
  return facts.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
}

/** The input with its statements' note references, read as build-input.ts reads them. */
function withReferences(input: IxbrlArsredovisningInput, presentation?: 'k3'): IxbrlArsredovisningInput {
  const noteReferences = statementNoteReferences(input.noter, {
    rr: input.rr,
    br: input.br,
    totals: input.totals,
    ...(presentation ? { presentation } : {}),
  })
  return { ...input, noteReferences }
}

/** The rows of the document's statement tables (the tables whose head row names the statement). */
function statementTables(xhtml: string): string[] {
  return [...xhtml.matchAll(/<table>(<tr><th>(?:Resultaträkning|Balansräkning)[\s\S]*?)<\/table>/g)].map((m) => m[1])
}

const DOCUMENTS = [
  ['K2', () => makeInput(), generateK2IxbrlDocument, undefined],
  ['K2 with the anläggningstillgångar note and a long-term loan', () => makeCompleteFixedAssetNoteInput(), generateK2IxbrlDocument, undefined],
  ['K3', () => makeCompleteK3Input(), generateK3IxbrlDocument, 'k3'],
  ['K3 with the anläggningstillgångar note', () => makeK3FixedAssetNoteInput(), generateK3IxbrlDocument, 'k3'],
] as const

describe('the Not column in the iXBRL statements', () => {
  it.each(DOCUMENTS)('%s: tags exactly the same facts with the column as without it', (_name, make, generate, presentation) => {
    const before = ixFacts(generate(make()).xhtml)
    const input = withReferences(make(), presentation)
    expect(Object.keys(input.noteReferences ?? {}).length).toBeGreaterThan(0)
    const after = ixFacts(generate(input).xhtml)
    expect(after.length).toBe(before.length)
    expect(after).toEqual(before)
  })

  it('K2: a Not column between the post and the amounts, each number a link to its note heading', () => {
    const input = withReferences(makeCompleteFixedAssetNoteInput())
    const { xhtml } = generateK2IxbrlDocument(input)
    const tables = statementTables(xhtml)
    expect(tables).toHaveLength(3)
    for (const table of tables) {
      expect(table).toMatch(/^<tr><th>[^<]+<\/th><th class="num note">Not<\/th><th class="num">/)
      // Every rubrik spans the four columns, every row with amounts has four cells.
      expect(table).not.toContain('colspan="3"')
      for (const row of table.match(/<tr(?: class="[^"]*")?>(?!<th colspan)[\s\S]*?<\/tr>/g) ?? []) {
        expect(row.match(/<t[hd][ >]/g)).toHaveLength(4)
      }
    }
    const medelantal = input.noter.find((note) => note.title === 'Medelantal anställda')!.number
    const anlaggning = input.noter.find((note) => note.title === 'Anläggningstillgångar')!.number
    const longTerm = input.noter.find((note) => note.title === 'Långfristiga skulder')!.number
    const cellOf = (label: string) =>
      xhtml.match(new RegExp(`<th scope="row"[^>]*>${label}</th><td class="num note">(.*?)</td>`))?.[1]
    expect(cellOf('Personalkostnader')).toBe(`<a href="#not-${medelantal}">${medelantal}</a>`)
    expect(cellOf('Maskiner och andra tekniska anläggningar')).toBe(`<a href="#not-${anlaggning}">${anlaggning}</a>`)
    expect(cellOf('Övriga skulder till kreditinstitut')).toBe(`<a href="#not-${longTerm}">${longTerm}</a>`)
    expect(cellOf('Kundfordringar')).toBe('')
    // The numbers are the note headings': Not N with the anchor the link names.
    for (const number of [medelantal, anlaggning, longTerm]) {
      const title = input.noter.find((note) => note.number === number)!.title
      expect(xhtml).toContain(`<h3 id="not-${number}">Not ${number} ${title}</h3>`)
    }
  })

  it('K3: the same column, and the same numbers as the note headings', () => {
    const input = withReferences(makeK3FixedAssetNoteInput(), 'k3')
    const { xhtml } = generateK3IxbrlDocument(input)
    expect(xhtml).toContain('<th class="num note">Not</th>')
    const anlaggning = input.noter.find((note) => note.title === 'Anläggningstillgångar')!.number
    expect(xhtml).toMatch(
      new RegExp(`>Inventarier, verktyg och installationer</th><td class="num note"><a href="#not-${anlaggning}">${anlaggning}</a></td>`),
    )
    expect(xhtml).toContain(`<h3 id="not-${anlaggning}">Not ${anlaggning} Anläggningstillgångar</h3>`)
  })

  it('without references (a version locked before the column) the statements print their three columns', () => {
    const { xhtml } = generateK2IxbrlDocument(makeInput())
    expect(xhtml).not.toContain('class="num note"')
    for (const table of statementTables(xhtml)) expect(table).not.toContain('colspan="4"')
  })
})
