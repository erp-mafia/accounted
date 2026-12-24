/**
 * The note on finansiella anläggningstillgångar in the iXBRL document, K2
 * and K3: the redovisat värde repeats the balance sheet post, so it is
 * tagged in the note too (Tillämpningsanvisning iXBRL 2.7.2), with the
 * post's own value (2.7.1).
 */
import { describe, expect, it } from 'vitest'
import { buildFinancialFixedAssetsNote } from '@/lib/bokslut/arsredovisning/ledger-fixed-asset-notes'
import { generateK2IxbrlDocument } from '../document/k2-document'
import { generateK3IxbrlDocument } from '../document/k3-document'
import { makeInput, makeK3Input } from './fixtures'

const row = (account_number: string, account_name: string, opening: number, debit: number, credit: number) => {
  const closing = opening + debit - credit
  return {
    account_number,
    account_name,
    opening_debit: Math.max(0, opening),
    opening_credit: Math.max(0, -opening),
    period_debit: debit,
    period_credit: credit,
    closing_debit: Math.max(0, closing),
    closing_credit: Math.max(0, -closing),
  }
}

const ROWS = [
  row('1350', 'Andelar i börsnoterade företag', 0, 25_000, 0),
  row('1385', 'Kapitalförsäkring', 100_000, 0, 90_000),
  row('1389', 'Ackumulerade nedskrivningar', 0, 0, 1_500),
]

const DOCUMENTS = {
  k2: { make: makeInput, generate: generateK2IxbrlDocument, underK3: false },
  k3: { make: makeK3Input, generate: generateK3IxbrlDocument, underK3: true },
}

function generate(framework: 'k2' | 'k3', opts: { receivables?: number; body?: (text: string) => string } = {}) {
  const { make, generate: document, underK3 } = DOCUMENTS[framework]
  const input = make()
  const note = buildFinancialFixedAssetsNote(ROWS, input.noter.length + 1, { underK3 })
  if (!note) throw new Error('the year has finansiella anläggningstillgångar')
  const body = opts.body ? opts.body(note.body) : note.body
  input.noter = [...input.noter, { number: note.number, title: note.title, body, financialPosts: note.posts }]
  input.br.AndraLangfristigaVardepappersinnehav = { current: 25_000, previous: null }
  input.br.AndraLangfristigaFordringar = { current: opts.receivables ?? 8_500, previous: null }
  const { xhtml, warnings } = document(input)
  const noteHtml = xhtml.slice(xhtml.indexOf(`id="not-${note.number}"`))
  return { note: noteHtml, warnings: warnings.filter((warning) => warning.includes('Finansiella anläggningstillgångar')) }
}

/** The facts of a concept in the markup: context and value. */
const facts = (html: string, concept: string) =>
  [...html.matchAll(new RegExp(`<ix:nonFraction ([^>]*name="se-gen-base:${concept}"[^>]*)>([^<]*)</ix:nonFraction>`, 'g'))].map((match) => ({
    context: /contextRef="([^"]+)"/.exec(match[1])?.[1],
    value: match[2],
  }))

describe.each(['k2', 'k3'] as const)('%s: the note on finansiella anläggningstillgångar', (framework) => {
  it("tags each post's redovisat värde as the balance sheet post, and leaves the other rows as text", () => {
    const { note, warnings } = generate(framework)
    expect(facts(note, 'AndraLangfristigaVardepappersinnehav')).toEqual([{ context: 'balans0', value: '25 000' }])
    expect(facts(note, 'AndraLangfristigaFordringar')).toEqual([{ context: 'balans0', value: '8 500' }])
    expect(note).toMatch(/Utgående redovisat värde: <ix:nonFraction [^>]*>8 500<\/ix:nonFraction> kr<\/p>/)
    expect(note.replace(/\u00a0/g, ' ')).toContain('Utgående anskaffningsvärde: 10 000 kr<br/>')
    expect(warnings).toEqual([])
  })

  it('leaves an amount that is not the post untagged and says so', () => {
    // Also a figure the printed one begins with.
    for (const receivables of [9_000, 850]) {
      const { note, warnings } = generate(framework, { receivables })
      expect(facts(note, 'AndraLangfristigaFordringar')).toEqual([])
      expect(facts(note, 'AndraLangfristigaVardepappersinnehav')).toHaveLength(1)
      expect(warnings).toHaveLength(1)
      expect(warnings[0]).toContain('Andra långfristiga fordringar')
    }
  })

  it("prints the user's own text as it stands", () => {
    const { note, warnings } = generate(framework, { body: () => 'Bolaget äger en kapitalförsäkring på 8 500 kr.' })
    expect(note).toContain('<p>Bolaget äger en kapitalförsäkring på 8 500 kr.</p>')
    expect(facts(note, 'AndraLangfristigaFordringar')).toEqual([])
    expect(warnings).toEqual([])
  })
})
