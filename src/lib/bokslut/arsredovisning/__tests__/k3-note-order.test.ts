/**
 * The order of the K3 notes (k3-note-order.ts): ÅRL 5 kap. 3 § and K3 8.2,
 * each note where the K3 element list puts its concept.
 */
import { describe, expect, it } from 'vitest'
import { DISCLOSURE_REQUIREMENTS } from '../disclosures'
import { k3NoteOrder, k3NoteOrderRequirements, orderK3Notes } from '../k3-note-order'
import type { NoteEntry } from '../types'

const note = (title: string): NoteEntry => ({ number: 0, title, body: `${title}.` })

/** The notes buildK3Noter writes, in the order it writes them. */
const BUILDER_NOTES = [
  'Redovisnings- och värderingsprinciper',
  'Aktiekapital',
  'Avskrivningar',
  'Anläggningstillgångar',
  'Nedskrivningar av anläggningstillgångar',
  'Finansiella anläggningstillgångar',
  'Upparbetad men ej fakturerad intäkt',
  'Fakturerad men ej upparbetad intäkt',
  'Medelantal anställda',
  'Långfristiga skulder',
  'Eventualförpliktelser',
  'Ställda säkerheter',
  'Koncernförhållanden',
]

/** The K3 requirements of the disclosure matrix that print a note when met. */
const PRINTABLE_MATRIX_NOTES = DISCLOSURE_REQUIREMENTS.filter(
  (r) =>
    r.placement === 'note' &&
    r.frameworks.includes('k3') &&
    !r.existing &&
    (r.render !== undefined || (r.renderNone !== undefined && r.renderNone !== null)),
)

describe('orderK3Notes', () => {
  it('puts every note in K3 8.2 order: principles, the resultaträkning, the balansräkning, then the other notes', () => {
    // The builder's notes, then the matrix's in the matrix's order, as model.ts hands them over.
    const ordered = orderK3Notes([...BUILDER_NOTES, ...PRINTABLE_MATRIX_NOTES.map((r) => r.title)].map(note))
    expect(ordered.map((n) => [n.number, n.title])).toEqual(
      [
        // a) Redovisnings- och värderingsprinciper
        'Redovisnings- och värderingsprinciper',
        'Avvikelser från redovisningsprinciper',
        'Byte av redovisningsprincip',
        'Jämförelsetal',
        'Första gången K3 tillämpas',
        'Avskrivningar',
        // c) the resultaträkning: the leasing costs, then medelantalet anställda in the note Personal, at Personalkostnader
        'Operationella leasingavtal',
        'Medelantal anställda',
        'Exceptionella intäkter och kostnader',
        // c) the balansräkning, in the order of its posts
        'Anläggningstillgångar',
        'Nedskrivningar av anläggningstillgångar',
        'Finansiella leasingavtal',
        'Finansiella anläggningstillgångar',
        'Finansiella instrument värderade till verkligt värde',
        'Lån till ledande befattningshavare',
        'Upparbetad men ej fakturerad intäkt',
        'Aktiekapital',
        'Uppskrivningsfond',
        'Långfristiga skulder',
        'Fakturerad men ej upparbetad intäkt',
        'Ställda säkerheter',
        'Eventualförpliktelser',
        'Åtaganden till förmån för koncernföretag m.fl.',
        // d) Övriga noter
        'Koncernförhållanden',
        'Transaktioner med närstående',
        'Väsentliga händelser efter balansdagen',
        'Ekonomiska arrangemang som inte redovisas i balansräkningen',
        'Rättelse av fel',
        'Nya uppgifter enligt prospekt eller upptagandedokument',
      ].map((title, index) => [index + 1, title]),
    )
  })

  it('has a place for every note the K3 matrix can print, and names only notes of the matrix', () => {
    const order = k3NoteOrder()
    expect(PRINTABLE_MATRIX_NOTES.filter((r) => !order.includes(r.title)).map((r) => r.id)).toEqual([])
    const matrixNotes = new Set(
      DISCLOSURE_REQUIREMENTS.filter((r) => r.placement === 'note' && r.frameworks.includes('k3')).map((r) => r.id),
    )
    expect(k3NoteOrderRequirements().filter((id) => !matrixNotes.has(id))).toEqual([])
    expect(new Set(order).size).toBe(order.length)
  })

  it('has a place for every note the K3 builder writes', () => {
    const order = k3NoteOrder()
    expect(BUILDER_NOTES.filter((title) => !order.includes(title))).toEqual([])
  })

  it('prints a note without a place last, in the order it came, and keeps the text of every note', () => {
    const given = [note('En ny not'), note('Medelantal anställda'), note('En annan ny not'), note('Redovisnings- och värderingsprinciper')]
    const ordered = orderK3Notes(given)
    expect(ordered.map((n) => [n.number, n.title, n.body])).toEqual([
      [1, 'Redovisnings- och värderingsprinciper', 'Redovisnings- och värderingsprinciper.'],
      [2, 'Medelantal anställda', 'Medelantal anställda.'],
      [3, 'En ny not', 'En ny not.'],
      [4, 'En annan ny not', 'En annan ny not.'],
    ])
    // The notes handed in are left as they were.
    expect(given.map((n) => n.number)).toEqual([0, 0, 0, 0])
  })

  it('gives the same order and numbers when the notes are ordered again', () => {
    const once = orderK3Notes([...BUILDER_NOTES].reverse().map(note))
    expect(orderK3Notes(once)).toEqual(once)
  })
})
