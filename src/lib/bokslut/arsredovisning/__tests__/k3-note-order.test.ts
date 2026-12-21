/**
 * The order of the notes (k3-note-order.ts): K3's by ÅRL 5 kap. 3 § and K3
 * 8.2, each note where the K3 element list puts its concept; K2's by the
 * posts the notes are about, going down the report.
 */
import { describe, expect, it } from 'vitest'
import { DISCLOSURE_REQUIREMENTS } from '../disclosures'
import { k3NoteOrder, k3NoteOrderRequirements, orderK2Notes, orderK3Notes } from '../k3-note-order'
import { statementNoteReferences } from '../note-references'
import { buildBrRows, buildRrRows, type StatementMapping } from '../statement-rows'
import type { NoteEntry } from '../types'
import { makeCompleteFixedAssetNoteInput, makeInput } from '@/lib/bokslut/ixbrl/__tests__/fixtures'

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
  'Periodiseringsfonder',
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
        'Uppskrivningar',
        'Nedskrivningar av anläggningstillgångar',
        'Finansiella leasingavtal',
        'Finansiella anläggningstillgångar',
        'Finansiella instrument värderade till verkligt värde',
        'Lån till ledande befattningshavare',
        'Upparbetad men ej fakturerad intäkt',
        'Aktiekapital',
        'Uppskrivningsfond',
        'Periodiseringsfonder',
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

describe('orderK2Notes: the K2 notes in the order of the posts (ÅRL 5 kap. 3 §)', () => {
  /** The fixture company with machines, a long-term loan and personnel costs, its statements as the report holds them. */
  const input = makeCompleteFixedAssetNoteInput()
  const mapping: StatementMapping = { rr: input.rr, br: input.br, totals: input.totals }
  const fixedAssets = input.noter.find((n) => n.title === 'Anläggningstillgångar')!.fixedAssets

  /** The notes buildK2Noter writes, in the order it writes them. */
  const K2_BUILDER_NOTES: NoteEntry[] = [
    note('Redovisnings- och värderingsprinciper'),
    note('Aktiekapital'),
    note('Avskrivningar'),
    { ...note('Anläggningstillgångar'), fixedAssets },
    note('Medelantal anställda'),
    note('Långfristiga skulder'),
    note('Ställda säkerheter'),
    note('Eventualförpliktelser'),
    note('Lån till ledande befattningshavare'),
    note('Koncernförhållanden'),
  ].map((entry, index) => ({ ...entry, number: index + 1 }))

  const titles = (notes: readonly NoteEntry[]) => notes.map((n) => n.title)

  it('principles first, then the notes in the order of their first line down the report, then the notes on no line', () => {
    const ordered = orderK2Notes(K2_BUILDER_NOTES, mapping)
    expect(titles(ordered)).toEqual([
      'Redovisnings- och värderingsprinciper',
      'Avskrivningar',
      // Resultaträkning: Personalkostnader.
      'Medelantal anställda',
      // Tillgångar: Maskiner och andra tekniska anläggningar.
      'Anläggningstillgångar',
      // Eget kapital och skulder: Aktiekapital, then the loan.
      'Aktiekapital',
      'Långfristiga skulder',
      // On no line, in the order they came in.
      'Ställda säkerheter',
      'Eventualförpliktelser',
      'Lån till ledande befattningshavare',
      'Koncernförhållanden',
    ])
    expect(ordered.map((n) => n.number)).toEqual(ordered.map((_n, index) => index + 1))
  })

  it('the Not column counts upwards going down the report', () => {
    const ordered = orderK2Notes(K2_BUILDER_NOTES, mapping)
    const references = statementNoteReferences(ordered, mapping)
    const rows = [...buildRrRows(mapping, references), ...Object.values(buildBrRows(mapping, references)).flat()]
    const downThePage = rows.flatMap((row) => row.notes ?? [])
    expect(downThePage).toEqual([3, 4, 5, 6])
    expect(downThePage).toEqual([...downThePage].sort((a, b) => a - b))
  })

  it('a note whose line is not printed stands with the notes on no line', () => {
    // No loan in the books: the long-term debt note (with a stated amount) is on no printed line.
    const plain = makeInput()
    const ordered = orderK2Notes(K2_BUILDER_NOTES, { rr: plain.rr, br: plain.br, totals: plain.totals })
    expect(titles(ordered).slice(-5)).toEqual([
      'Långfristiga skulder',
      'Ställda säkerheter',
      'Eventualförpliktelser',
      'Lån till ledande befattningshavare',
      'Koncernförhållanden',
    ])
  })

  it('without personalkostnader the medelantal note keeps its place, at Summa rörelsekostnader', () => {
    const { Personalkostnader: _personal, ...rr } = input.rr
    const ordered = orderK2Notes(K2_BUILDER_NOTES, { ...mapping, rr })
    expect(titles(ordered).indexOf('Medelantal anställda')).toBe(2)
  })

  it('gives the same order and numbers when the notes are ordered again', () => {
    const once = orderK2Notes([...K2_BUILDER_NOTES].reverse(), mapping)
    expect(orderK2Notes(once, mapping)).toEqual(once)
  })
})
