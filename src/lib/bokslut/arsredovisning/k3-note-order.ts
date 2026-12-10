import { DISCLOSURE_REQUIREMENTS } from './disclosures'
import { ACCRUED_REVENUE_NOTE_TITLE, BILLED_IN_ADVANCE_NOTE_TITLE } from './k3-contract-revenue-notes'
import type { NoteEntry } from './types'

/**
 * The order of the notes in a K3 årsredovisning, defined once. build-data.ts
 * puts the notes it builds in this order, and model.ts (applyK3Disclosures)
 * slots the disclosure matrix's notes into it. The K3 PDF and the K3 iXBRL
 * document print the notes as the report holds them, numbered from 1.
 *
 * ÅRL 5 kap. 3 §: "Om inte något annat följer av kravet i 2 kap. 2 § på
 * överskådlighet, ska noter som avser enskilda poster i balansräkningen eller
 * resultaträkningen läggas fram i samma ordning som posterna."
 *
 * K3 (BFNAR 2012:1) 8.2: "Noterna ska normalt presenteras i följande
 * ordning: a) Redovisningsprinciper och värderingsprinciper.
 * b) Uppskattningar och bedömningar. c) Noter till enskilda poster i enlighet
 * med 5 kap. 3 § årsredovisningslagen (1995:1554). d) Övriga noter."
 *
 * Within each part a note stands where the K3 element list (K3 aktiebolag
 * 2021-10-31, rev 2026-08-31, sheet Noter) puts its concept: the
 * redovisningsprinciper, the notes on the resultaträkning, the notes on the
 * balansräkning, then the övriga upplysningar. The K3 examples on
 * taxonomier.se (Exempel 1a, 1b and 1c, rev 2024-02-14) number their notes
 * the same way: medelantalet anställda in the note Personal, at
 * Personalkostnader, before the notes on the balansräkning; the upplysningar
 * om aktiekapital at Aktiekapital; ställda säkerheter and
 * eventualförpliktelser after the notes on the balansräkning's posts;
 * väsentliga händelser efter räkenskapsårets slut among the last. A mindre
 * företag gives no uppskattningar och bedömningar (K3 8.4 and 8.5 are for a
 * större företag), so part b holds no note here.
 *
 * A note the disclosure matrix prints is named by its requirement
 * (disclosures/k3-mindre.ts) and carries the requirement's title; a note
 * build-data.ts builds is named by its title.
 */
type K3NoteSlot = { note: string } | { requirement: string }

const K3_NOTE_ORDER: readonly K3NoteSlot[] = [
  // a) Redovisnings- och värderingsprinciper, in the element list's order
  // under RedovisningsprinciperAbstract.
  { note: 'Redovisnings- och värderingsprinciper' }, // RedovisningsVarderingsprinciper
  { requirement: 'not.avvikelser' }, // RedovisningsprinciperAvvikelserGrundlaggandePrinciper
  { requirement: 'not.principbyte' }, // RedovisningsprinciperByteRedovisningsprincip
  { requirement: 'not.jamforelsetal' }, // the rows on jämförelsesiffror, RedovisningsprinciperBristandeJamforbarhetAndradePrinciper
  { requirement: 'not.forsta_k3_aret' }, // RedovisningsprinciperUpplysningForstaTillampningK3
  // The avskrivningsprinciper per post: the Avskrivningsprincip...Tuple of
  // RedovisningsprinciperImmateriellaAnlaggningstillgangar and
  // RedovisningsprinciperMateriellaAnlaggningstillgangar (Exempel 1a gives
  // the nyttjandeperioder in its Not 1).
  { note: 'Avskrivningar' },

  // c) Upplysningar till resultaträkningen.
  { requirement: 'not.operationella_leasingavtal' }, // NotOperationellaLeasingavtalLeasetagare
  { note: 'Medelantal anställda' }, // MedelantaletAnstallda, in NotPersonal
  { requirement: 'not.exceptionella_poster' }, // NotExceptionellaIntakterKostnader

  // c) Upplysningar till balansräkningen. A note on more than one post
  // stands at its first.
  { note: 'Anläggningstillgångar' }, // the immateriella and materiella posts
  { note: 'Nedskrivningar av anläggningstillgångar' }, // the same posts
  { requirement: 'not.finansiella_leasingavtal' }, // NotFinansiellaLeasingavtalLeasetagare
  { note: 'Finansiella anläggningstillgångar' }, // from NotAndelarKoncernforetag
  { requirement: 'not.verkligt_varde' }, // NotFinansiellaInstrumentVarderadeVerkligtVarde
  { requirement: 'not.lan_ledande' }, // NotLanSakerheterAtagandenFormanLedandeBefattningshavare
  { note: ACCRUED_REVENUE_NOTE_TITLE }, // NotUpparbetadEjFaktureradIntakt
  { note: 'Aktiekapital' }, // NotUpplysningAktiekapital
  { requirement: 'not.uppskrivningsfond' }, // NotUppskrivningsfond
  { note: 'Långfristiga skulder' }, // NotLangfristigaSkulder
  { note: BILLED_IN_ADVANCE_NOTE_TITLE }, // NotFaktureradEjUpparbetadIntakt
  // The notes on no single post close the notes on the balansräkning, in
  // the order of ÅRL 5 kap. 14, 15 and 16 §§: NotStalldaSakerheter,
  // NotEventualforpliktelser, then the åtaganden for koncernföretag m.fl.
  { note: 'Ställda säkerheter' },
  { note: 'Eventualförpliktelser' },
  { requirement: 'not.koncernataganden' },

  // d) Övriga noter (Övriga upplysningar).
  { note: 'Koncernförhållanden' }, // NotUpplysningModerforetag
  { requirement: 'not.narstaende_publikt' }, // NotTransaktionerNarstaende
  { requirement: 'not.handelser_efter_balansdagen' }, // NotVasentligaHandelserRakenskapsaretsSlut
  { requirement: 'not.arrangemang' }, // NotEkonomiskaArrangemangInteRedovisasBalansrakningen
  { requirement: 'not.rattelse' }, // NotRattelseFel
  // ÅRL 5 kap. 18 a § has no concept of its own in the element list: last,
  // where NotAndraOvrigaUpplysningar stands.
  { requirement: 'not.mtf_prospekt' },
]

/** The title of each note in K3's order. A requirement the matrix does not hold as a note has no place. */
export function k3NoteOrder(): string[] {
  return K3_NOTE_ORDER.flatMap((slot) => {
    if ('note' in slot) return [slot.note]
    const requirement = DISCLOSURE_REQUIREMENTS.find((r) => r.id === slot.requirement && r.placement === 'note')
    return requirement ? [requirement.title] : []
  })
}

/** The requirement ids the order names, for the test that each is a note of the matrix. */
export function k3NoteOrderRequirements(): string[] {
  return K3_NOTE_ORDER.flatMap((slot) => ('requirement' in slot ? [slot.requirement] : []))
}

/**
 * The K3 notes in K3's order (k3NoteOrder), numbered from 1. Notes of one
 * place keep the order they came in, and a note without a place comes last,
 * so a note added to the builder or the matrix without a place here is still
 * printed.
 */
export function orderK3Notes(notes: readonly NoteEntry[]): NoteEntry[] {
  const order = k3NoteOrder()
  const place = (note: NoteEntry) => {
    const index = order.indexOf(note.title)
    return index === -1 ? order.length : index
  }
  return notes
    .map((note, index) => ({ note, index, place: place(note) }))
    .sort((a, b) => a.place - b.place || a.index - b.index)
    .map(({ note }, index) => ({ ...note, number: index + 1 }))
}
