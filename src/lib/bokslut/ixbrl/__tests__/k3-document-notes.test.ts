/**
 * The notes of the K3 iXBRL document: printed in the report's order with its
 * numbers (k3-note-order.ts, ÅRL 5 kap. 3 §, K3 8.2), and the Aktiekapital
 * note's amount tagged from the share capital the K3 build hands over, as
 * the K2 document tags it.
 */
import { describe, expect, it } from 'vitest'
import { generateK3IxbrlDocument } from '../document/k3-document'
import { orderK3Notes } from '@/lib/bokslut/arsredovisning/k3-note-order'
import { makeK3Input } from './fixtures'

const AKTIEKAPITAL_NOTE = {
  number: 0,
  title: 'Aktiekapital',
  body: 'Aktiekapital: 25 000 kr. Antal aktier: 250. Kvotvärde per aktie: 100 kr.',
}

/** makeK3Input with the Aktiekapital note where the K3 builder writes it (second), in K3's order. */
function withShareCapitalNote() {
  const input = makeK3Input()
  input.noter = orderK3Notes([input.noter[0], AKTIEKAPITAL_NOTE, ...input.noter.slice(1)])
  input.disclosures.aktiekapitalNot = { aktiekapital: 25_000, antalAktier: 250 }
  return input
}

/** The Aktiekapital facts at the balance sheet date, by displayed value. */
function aktiekapitalFacts(xhtml: string): string[] {
  return [...xhtml.matchAll(/<ix:nonFraction ([^>]*)>([^<]*)<\/ix:nonFraction>/g)]
    .filter((match) => match[1].includes('name="se-gen-base:Aktiekapital"') && match[1].includes('contextRef="balans0"'))
    .map((match) => match[2])
}

describe('the notes of the K3 iXBRL document', () => {
  it('prints the notes in the report\'s order with its numbers', () => {
    const { xhtml } = generateK3IxbrlDocument(withShareCapitalNote())
    const headings = [...xhtml.matchAll(/<h3 id="not-(\d+)">Not (\d+) ([^<]*)<\/h3>/g)].map((match) => [
      Number(match[1]),
      Number(match[2]),
      match[3],
    ])
    expect(headings).toEqual(
      [
        'Redovisnings- och värderingsprinciper',
        'Medelantal anställda',
        'Aktiekapital',
        'Långfristiga skulder',
        'Ställda säkerheter',
        'Eventualförpliktelser',
        'Koncernförhållanden',
      ].map((title, index) => [index + 1, index + 1, title]),
    )
  })

  it('tags the Aktiekapital note\'s amount, which repeats the balance sheet fact', () => {
    const { xhtml, warnings } = generateK3IxbrlDocument(withShareCapitalNote())
    const without = makeK3Input()
    without.noter = orderK3Notes([without.noter[0], AKTIEKAPITAL_NOTE, ...without.noter.slice(1)])
    const before = aktiekapitalFacts(generateK3IxbrlDocument(without).xhtml)
    const facts = aktiekapitalFacts(xhtml)
    expect(facts).toHaveLength(before.length + 1)
    expect(new Set(facts)).toEqual(new Set(['25 000']))
    expect(xhtml).toMatch(/Antal aktier: 250\. Kvotvärde per aktie: 100 kr\./)
    expect(warnings.some((warning) => warning.includes('Aktiekapitalet i noten'))).toBe(false)
  })
})
