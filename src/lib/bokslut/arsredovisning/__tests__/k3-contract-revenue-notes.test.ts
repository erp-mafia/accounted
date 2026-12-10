/**
 * The notes on pågående arbeten of a K3 year (k3-contract-revenue-notes.ts):
 * the gross amounts netted per uppdrag under successiv vinstavräkning
 * (ÅRL 5 kap. 5 §, K3 23.27), from the register's year: its figures as
 * they stand when they tie to the books, its latest booking otherwise.
 */
import { describe, expect, it } from 'vitest'
import { roundOre } from '@/lib/money'
import type { ContractInput, ContractPosition } from '@/lib/bokslut/pagaende-arbeten/calculator'
import type { ContractRevenueYearFigures } from '@/lib/bokslut/pagaende-arbeten/register'
import { contractRevenueNotes } from '../k3-contract-revenue-notes'

const contract = (id: string, fakturerat: number): ContractInput => ({
  id,
  name: `Uppdrag ${id}`,
  kind: 'fast_pris',
  uppdragsinkomst: 1_000_000,
  beraknade_totala_utgifter: 800_000,
  nedlagda_utgifter: 400_000,
  fakturerat,
  innehallna_belopp: 0,
  tillforlitligt_utfall: true,
  fardigstallandegrad_metod: 'utgifter',
  angiven_fardigstallandegrad: null,
  ersattningsbara_utgifter: null,
  upparbetat_lopande: null,
  vasentligen_fullgjort: false,
})

const position = (id: string, upparbetad: number, fakturerat: number): ContractPosition => ({
  id,
  name: `Uppdrag ${id}`,
  fardigstallandegrad_procent: 50,
  upparbetad_intakt: upparbetad,
  netto: roundOre(upparbetad - fakturerat),
  befarad_forlust: 0,
  balanserade_utgifter: 0,
  fakturerat_skuld: 0,
})

/** Two uppdrag on 1620 (229 999,60 kr net) and one on 2450 (60 000 kr net). */
const UPPDRAG: Array<[string, number, number]> = [
  ['A', 500_000, 300_000],
  ['B', 100_000, 160_000],
  ['C', 80_000, 50_000.4],
]

const booked = (uppdrag = UPPDRAG, method: ContractRevenueYearFigures['method'] = 'successiv'): ContractRevenueYearFigures => ({
  method,
  balansdag: '2025-12-31',
  contracts: uppdrag.map(([id, , fakturerat]) => contract(id, fakturerat)),
  positions: uppdrag.map(([id, upparbetad, fakturerat]) => position(id, upparbetad, fakturerat)),
})

/** The posts as the register booked them (debit positive), and as the balance sheet prints them. */
const BOOKS: Record<string, number> = { UpparbetadEjFaktureradIntakt: 229_999.6, FaktureradEjUpparbetadIntakt: -60_000 }
const PRINTED: Record<string, number> = { UpparbetadEjFaktureradIntakt: 230_000, FaktureradEjUpparbetadIntakt: 60_000 }

const notesOf = (year: ContractRevenueYearFigures | null, books = BOOKS, current: ContractRevenueYearFigures | null = null) =>
  contractRevenueNotes({ booked: year, current, onBooks: (post) => books[post] ?? 0, printed: (post) => PRINTED[post] })

/** The text with the note's thousands separators (formatNoteKronor) as plain spaces. */
const plain = (text: string) => text.replace(/[  ]/g, ' ')

describe('contractRevenueNotes', () => {
  it('gives each netted post a note of the gross amounts behind it, the redovisat värde as the balance sheet prints it', () => {
    const { notes, errors } = notesOf(booked())
    expect(errors).toEqual([])
    expect(notes.map((note) => note.title)).toEqual(['Upparbetad men ej fakturerad intäkt', 'Fakturerad men ej upparbetad intäkt'])
    const [accrued, billed] = notes
    expect(accrued.figures?.rows).toEqual([
      { kind: 'amount', label: 'Upparbetad intäkt', concept: 'UpparbetadEjFaktureradIntaktUpparbetat', amount: 580_000 },
      { kind: 'amount', label: 'Fakturerat belopp', concept: 'UpparbetadEjFaktureradIntaktFakturerat', amount: 350_000.4, deducted: true },
      { kind: 'amount', label: 'Redovisat värde', concept: 'UpparbetadEjFaktureradIntakt', amount: 230_000, sum: true },
    ])
    expect(accrued.figures?.commentConcept).toBe('NotUpparbetadEjFaktureradIntaktKommentar')
    expect(plain(accrued.body)).toBe(
      [
        'Upparbetad intäkt: 580 000 kr',
        'Fakturerat belopp: −350 000 kr',
        'Redovisat värde: 230 000 kr',
        '',
        'Enligt K3 punkt 23.27 har den upparbetade intäkten på varje uppdrag minskats med det belopp som fakturerats på uppdraget. ' +
          'Kvittningen påverkar inte resultatet. ' +
          'Utan den hade både tillgångarna och skulderna varit högre med det fakturerade beloppet ovan.',
      ].join('\n'),
    )
    expect(billed.figures?.rows).toEqual([
      { kind: 'amount', label: 'Fakturerat belopp', concept: 'FaktureradEjUpparbetadIntaktFakturerat', amount: 160_000 },
      { kind: 'amount', label: 'Upparbetad intäkt', concept: 'FaktureradEjUpparbetadIntaktUpparbetat', amount: 100_000, deducted: true },
      { kind: 'amount', label: 'Redovisat värde', concept: 'FaktureradEjUpparbetadIntakt', amount: 60_000, sum: true },
    ])
    expect(billed.figures?.comment).toBe(
      'Enligt K3 punkt 23.27 har den upparbetade intäkten på varje uppdrag minskats med det belopp som fakturerats på uppdraget. ' +
        'På uppdragen i noten är det fakturerade beloppet större än den upparbetade intäkten. ' +
        'Kvittningen påverkar inte resultatet. ' +
        'Utan den hade både tillgångarna och skulderna varit högre med den upparbetade intäkten ovan.',
    )
    expect(billed.figures?.commentConcept).toBe('NotFaktureradEjUpparbetadIntaktKommentar')
  })

  it('writes no note for a post with nothing netted on it', () => {
    const { notes, errors } = notesOf(booked([['A', 500_000, 300_000]]), { UpparbetadEjFaktureradIntakt: 200_000 })
    expect(errors).toEqual([])
    expect(notes.map((note) => note.title)).toEqual(['Upparbetad men ej fakturerad intäkt'])
  })

  it('writes none without a year in the register, nor under the färdigställandemetod, which nets nothing', () => {
    expect(notesOf(null)).toEqual({ notes: [], errors: [], year: null })
    const fardigstallande = booked(UPPDRAG, 'fardigstallande')
    expect(notesOf(fardigstallande)).toEqual({ notes: [], errors: [], year: fardigstallande })
  })

  it('gives the figures as they stand when they tie to the books: a restatement that leaves each net unchanged books nothing', () => {
    // Uppdrag A worked and invoiced 50 000 kr more each: the same net.
    const restated = booked([
      ['A', 550_000, 350_000],
      ['B', 100_000, 160_000],
      ['C', 80_000, 50_000.4],
    ])
    const { notes, errors, year } = notesOf(booked(), BOOKS, restated)
    expect(errors).toEqual([])
    expect(year).toBe(restated)
    expect(notes[0].figures?.rows.map((row) => (row.kind === 'amount' ? row.amount : null))).toEqual([630_000, 400_000.4, 230_000])
    expect(notes[1].figures?.rows.map((row) => (row.kind === 'amount' ? row.amount : null))).toEqual([160_000, 100_000, 60_000])
  })

  it('keeps the successiv booking while a change to the färdigställandemetod is not booked, and writes none once it is', () => {
    // The färdigställandemetod nets nothing on 1620 and 2450.
    const changed = booked(
      UPPDRAG.map(([id, , fakturerat]) => [id, fakturerat, fakturerat] as [string, number, number]),
      'fardigstallande',
    )
    const year = booked()
    const unbooked = notesOf(year, BOOKS, changed)
    expect(unbooked.year).toBe(year)
    expect(unbooked.errors).toEqual([])
    expect(unbooked.notes).toHaveLength(2)
    // Booked: 1620 and 2450 cleared.
    expect(notesOf(year, {}, changed)).toEqual({ notes: [], errors: [], year: changed })
  })

  it('keeps the booking when the figures as they stand do not tie to the books', () => {
    // Restated with a new net, not booked: the books still hold the booking.
    const restated = booked([
      ['A', 600_000, 300_000],
      ['B', 100_000, 160_000],
      ['C', 80_000, 50_000.4],
    ])
    const year = booked()
    const result = notesOf(year, BOOKS, restated)
    expect(result.errors).toEqual([])
    expect(result.year).toBe(year)
    expect(result.notes[0].figures?.rows.map((row) => (row.kind === 'amount' ? row.amount : null))).toEqual([580_000, 350_000.4, 230_000])
  })

  it('gives the figures as they stand when nothing is booked, and stops the document while the books lack them', () => {
    const { notes, errors } = notesOf(null, {}, booked())
    expect(notes.map((note) => note.title)).toEqual(['Upparbetad men ej fakturerad intäkt', 'Fakturerad men ej upparbetad intäkt'])
    expect(errors).toEqual([
      'Upparbetad men ej fakturerad intäkt: balansräkningen tar upp 0 kr men registret över pågående arbeten anger 230000 kr. ' +
        'Noten ska ange bruttobeloppen bakom hela posten (ÅRL 5 kap. 5 §, K3 punkt 23.27): bokför året i registret igen, eller rätta det som bokförts på posten utanför registret.',
      'Fakturerad men ej upparbetad intäkt: balansräkningen tar upp 0 kr men registret över pågående arbeten anger 60000 kr. ' +
        'Noten ska ange bruttobeloppen bakom hela posten (ÅRL 5 kap. 5 §, K3 punkt 23.27): bokför året i registret igen, eller rätta det som bokförts på posten utanför registret.',
    ])
  })

  it('stops the document when the post holds other than the register booked, the note at the register\'s figures', () => {
    // A manual posting on 1620 beside the register's, or its booking reversed since.
    const { notes, errors } = notesOf(booked(), { ...BOOKS, UpparbetadEjFaktureradIntakt: 254_999.6 })
    expect(errors).toEqual([
      'Upparbetad men ej fakturerad intäkt: balansräkningen tar upp 255000 kr men registret över pågående arbeten anger 230000 kr. ' +
        'Noten ska ange bruttobeloppen bakom hela posten (ÅRL 5 kap. 5 §, K3 punkt 23.27): bokför året i registret igen, eller rätta det som bokförts på posten utanför registret.',
    ])
    expect(notes[0].figures?.rows[2]).toEqual({
      kind: 'amount',
      label: 'Redovisat värde',
      concept: 'UpparbetadEjFaktureradIntakt',
      amount: 229_999.6,
      sum: true,
    })
  })
})
