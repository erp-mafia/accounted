/**
 * The note references of the resultaträkning and balansräkning
 * (note-references.ts): which line names which note, numbered as the notes
 * section numbers them, the medelantal reference with and without
 * personalkostnader, and the rows and column the PDF prints from them.
 */
import { describe, expect, it } from 'vitest'
import {
  makeCompleteFixedAssetNoteInput,
  makeInput,
  makeK3FixedAssetNoteInput,
} from '@/lib/bokslut/ixbrl/__tests__/fixtures'
import type { TrialBalanceRowLike } from '@/lib/bokslut/ixbrl/k2-mapper'
import { k2BrPostForAccount } from '@/lib/bokslut/ixbrl/k2-mapper'
import type { IxbrlArsredovisningInput } from '@/lib/bokslut/ixbrl/types'
import { buildFinancialFixedAssetsNote, buildTangibleImpairmentNote } from '../ledger-fixed-asset-notes'
import {
  applyNoteReferences,
  printedLongTermDebtPosts,
  printsNoteColumn,
  statementNoteReferences,
  type ReferencedNote,
} from '../note-references'
import { buildBrRows, buildRrRows, type StatementMapping } from '../statement-rows'
import type { ArsredovisningData, NoteEntry, StatementRow } from '../types'
import { k3NoteOrder } from '../k3-note-order'

const row = (account: string, name: string, debit: number, credit: number): TrialBalanceRowLike => ({
  account_number: account,
  account_name: name,
  closing_debit: debit,
  closing_credit: credit,
})

/** The statements of a fixture input, as the report holds them. */
function mappingOf(input: IxbrlArsredovisningInput, presentation?: 'k3'): StatementMapping {
  return { rr: input.rr, br: input.br, totals: input.totals, ...(presentation ? { presentation } : {}) }
}

/** A K2 note list as buildK2Noter writes it, numbered in order. */
function k2Notes(extra: { fixedAssets?: NoteEntry['fixedAssets'] } = {}): NoteEntry[] {
  const notes: Array<Omit<NoteEntry, 'number'>> = [
    { title: 'Redovisnings- och värderingsprinciper', body: 'K2.' },
    { title: 'Aktiekapital', body: 'Aktiekapital: 25 000 kr.' },
    { title: 'Avskrivningar', body: 'Inventarier: 5 år' },
    ...(extra.fixedAssets ? [{ title: 'Anläggningstillgångar', body: '', fixedAssets: extra.fixedAssets }] : []),
    { title: 'Medelantal anställda', body: 'Under räkenskapsåret har medeltalet anställda uppgått till 2.' },
    { title: 'Långfristiga skulder', body: 'Inga skulder förfaller till betalning senare än fem år efter balansdagen.' },
    { title: 'Ställda säkerheter', body: 'Inga.' },
    { title: 'Eventualförpliktelser', body: 'Inga.' },
    { title: 'Koncernförhållanden', body: 'Moderföretag: Moderbolaget AB.' },
  ]
  return notes.map((note, index) => ({ ...note, number: index + 1 }))
}

const numberOf = (notes: readonly ReferencedNote[], title: string) => notes.find((note) => note.title === title)?.number

/** Every printed row with a note reference, as "label: numbers". */
function referencedRows(rows: readonly StatementRow[]): string[] {
  return rows.filter((r) => r.notes).map((r) => `${r.label}: ${r.notes!.join(', ')}`)
}

describe('statementNoteReferences', () => {
  it('names each note on its lines, numbered as the notes section numbers it', () => {
    const input = makeCompleteFixedAssetNoteInput()
    const fixedAssets = input.noter.find((note) => note.title === 'Anläggningstillgångar')!.fixedAssets
    const notes = k2Notes({ fixedAssets })
    const references = statementNoteReferences(notes, mappingOf(input))
    expect(references).toEqual({
      Personalkostnader: [numberOf(notes, 'Medelantal anställda')],
      Aktiekapital: [numberOf(notes, 'Aktiekapital')],
      MaskinerAndraTekniskaAnlaggningar: [numberOf(notes, 'Anläggningstillgångar')],
      OvrigaLangfristigaSkulderKreditinstitut: [numberOf(notes, 'Långfristiga skulder')],
    })
    // The numbers are the headings': Not 2 Aktiekapital, Not 4 Anläggningstillgångar, ...
    expect(references.Aktiekapital).toEqual([2])
    expect(references.MaskinerAndraTekniskaAnlaggningar).toEqual([4])
    expect(references.Personalkostnader).toEqual([5])
    expect(references.OvrigaLangfristigaSkulderKreditinstitut).toEqual([6])
  })

  it('gives no reference to a note on no line: principles, avskrivningar, säkerheter, eventualförpliktelser, koncern', () => {
    const notes = k2Notes()
    const referenced = new Set(Object.values(statementNoteReferences(notes, mappingOf(makeInput()))).flat())
    for (const title of [
      'Redovisnings- och värderingsprinciper',
      'Avskrivningar',
      'Ställda säkerheter',
      'Eventualförpliktelser',
      'Koncernförhållanden',
    ]) {
      expect(referenced.has(numberOf(notes, title)!)).toBe(false)
    }
  })

  it('refers only to lines the statements print: no långfristiga skulder, no reference to their note', () => {
    const notes = k2Notes()
    const references = statementNoteReferences(notes, mappingOf(makeInput()))
    expect(Object.values(references).flat()).not.toContain(numberOf(notes, 'Långfristiga skulder'))
    expect(Object.keys(references).sort()).toEqual(['Aktiekapital', 'Personalkostnader'])
  })

  it('follows the numbers the notes carry, whatever their order in the list', () => {
    const notes = k2Notes().map((note) => ({ ...note, number: note.number + 10 })).reverse()
    expect(statementNoteReferences(notes, mappingOf(makeInput()))).toEqual({
      Personalkostnader: [numberOf(notes, 'Medelantal anställda')],
      Aktiekapital: [numberOf(notes, 'Aktiekapital')],
    })
    expect(numberOf(notes, 'Aktiekapital')).toBe(12)
  })

  it('lists every note on one line, in note order', () => {
    const input = makeCompleteFixedAssetNoteInput()
    const notes: ReferencedNote[] = [
      { number: 7, title: 'Nedskrivningar av anläggningstillgångar', posts: ['MaskinerAndraTekniskaAnlaggningar'] },
      { number: 3, title: 'Anläggningstillgångar', fixedAssets: input.noter.find((n) => n.title === 'Anläggningstillgångar')!.fixedAssets },
    ]
    expect(statementNoteReferences(notes, mappingOf(input)).MaskinerAndraTekniskaAnlaggningar).toEqual([3, 7])
  })

  it('K3: the same notes on the K3 statements', () => {
    const input = makeK3FixedAssetNoteInput()
    const notes = input.noter.map((note) => ({ ...note }))
    const references = statementNoteReferences(notes, mappingOf(input, 'k3'))
    const anlaggning = numberOf(notes, 'Anläggningstillgångar')
    expect(references.Personalkostnader).toEqual([numberOf(notes, 'Medelantal anställda')])
    expect(references.BalanseradeUtgifterUtvecklingsarbetenLiknandeArbeten).toEqual([anlaggning])
    expect(references.InventarierVerktygInstallationer).toEqual([anlaggning])
  })

  it('every note of the K3 order is either on a line or deliberately on none', () => {
    // The notes on a line; every other note of the order stands on none.
    const onALine = new Set([
      'Medelantal anställda',
      'Anläggningstillgångar',
      'Nedskrivningar av anläggningstillgångar',
      'Finansiella anläggningstillgångar',
      'Aktiekapital',
      'Uppskrivningsfond',
      'Långfristiga skulder',
    ])
    const input = makeCompleteFixedAssetNoteInput()
    const mapping: StatementMapping = {
      ...mappingOf(input),
      br: { ...input.br, Uppskrivningsfond: { current: 10_000, previous: 0 } },
    }
    for (const title of k3NoteOrder()) {
      const note: ReferencedNote = {
        number: 1,
        title,
        fixedAssets: input.noter.find((n) => n.title === 'Anläggningstillgångar')!.fixedAssets,
        posts: ['MaskinerAndraTekniskaAnlaggningar'],
      }
      const referenced = Object.keys(statementNoteReferences([note], mapping)).length > 0
      expect([title, referenced]).toEqual([title, onALine.has(title)])
    }
  })
})

describe('medelantal anställda', () => {
  const notes = k2Notes()
  const medelantal = numberOf(notes, 'Medelantal anställda')!
  // The fixture's 7010 Löner and 7510 Arbetsgivaravgifter, in both years, moved to other costs.
  const withoutPersonnel = (input: IxbrlArsredovisningInput): StatementMapping => {
    const { Personalkostnader, ...rr } = input.rr
    return {
      ...mappingOf(input),
      rr: {
        ...rr,
        OvrigaExternaKostnader: {
          current: input.rr.OvrigaExternaKostnader.current + Personalkostnader.current,
          previous: (input.rr.OvrigaExternaKostnader.previous ?? 0) + (Personalkostnader.previous ?? 0),
        },
      },
    }
  }

  it('stands at Personalkostnader', () => {
    expect(statementNoteReferences(notes, mappingOf(makeInput())).Personalkostnader).toEqual([medelantal])
  })

  it('without personalkostnader, stands at the first rörelsekostnad the resultaträkning prints', () => {
    const mapping = withoutPersonnel(makeInput())
    const references = statementNoteReferences(notes, mapping)
    expect(references.Personalkostnader).toBeUndefined()
    // Råvaror och förnödenheter (4310) is the first cost line printed.
    expect(references.RavarorFornodenheterKostnader).toEqual([medelantal])
    expect(referencedRows(buildRrRows(mapping, references))).toEqual([`Råvaror och förnödenheter: ${medelantal}`])
  })

  it('without personalkostnader or råvaror, at the next cost line printed', () => {
    const base = withoutPersonnel(makeInput())
    const { RavarorFornodenheterKostnader: _ravaror, ...rr } = base.rr
    const mapping = { ...base, rr }
    expect(statementNoteReferences(notes, mapping).OvrigaExternaKostnader).toEqual([medelantal])
  })

  it('with no rörelsekostnad printed at all, at Summa rörelsekostnader', () => {
    const input = makeInput()
    const costs = [
      'RavarorFornodenheterKostnader',
      'HandelsvarorKostnader',
      'OvrigaExternaKostnader',
      'Personalkostnader',
      'AvskrivningarNedskrivningarMateriellaImmateriellaAnlaggningstillgangar',
      'NedskrivningarOmsattningstillgangarUtoverNormalaNedskrivningar',
      'OvrigaRorelsekostnader',
    ]
    const rr = Object.fromEntries(Object.entries(input.rr).filter(([concept]) => !costs.includes(concept)))
    const references = statementNoteReferences(notes, { ...mappingOf(input), rr })
    expect(references.Rorelsekostnader).toEqual([medelantal])
    expect(referencedRows(buildRrRows({ ...mappingOf(input), rr }, references))).toEqual([
      `Summa rörelsekostnader: ${medelantal}`,
    ])
  })
})

describe('the ledger notes name their posts', () => {
  const ledgerRow = (account: string, name: string, opening: number, periodCredit: number) => ({
    account_number: account,
    account_name: name,
    opening_debit: opening > 0 ? opening : 0,
    opening_credit: opening < 0 ? -opening : 0,
    period_debit: 0,
    period_credit: periodCredit,
    closing_debit: opening > 0 ? opening : 0,
    closing_credit: (opening < 0 ? -opening : 0) + periodCredit,
  })

  it('nedskrivningar booked outside the register: the posts of the write-down accounts', () => {
    const note = buildTangibleImpairmentNote(
      [ledgerRow('1228', 'Ackumulerade nedskrivningar på inventarier', 0, 7_000)],
      4,
      new Map(),
      (account) => k2BrPostForAccount(account, 'aktiebolag'),
    )
    expect(note?.posts).toEqual(['InventarierVerktygInstallationer'])
  })

  it('finansiella anläggningstillgångar: the posts of its blocks', () => {
    const note = buildFinancialFixedAssetsNote([ledgerRow('1380', 'Andra långfristiga fordringar', 50_000, 0)], 5)
    expect(note?.posts).toEqual(['AndraLangfristigaFordringar'])
  })
})

describe('applyNoteReferences and the Not column', () => {
  function report(input: IxbrlArsredovisningInput, noter: NoteEntry[]): ArsredovisningData {
    const br = buildBrRows(mappingOf(input))
    return {
      noter,
      resultatrakning: buildRrRows(mappingOf(input)),
      balansrakning: {
        assets: br.assets,
        total_assets: input.totals.tillgangar.current,
        total_assets_previous: input.totals.tillgangar.previous,
        equity_liabilities: br.equityLiabilities,
        total_equity_liabilities: input.totals.egetKapitalSkulder.current,
        total_equity_liabilities_previous: input.totals.egetKapitalSkulder.previous,
      },
    } as ArsredovisningData
  }

  it('puts the note numbers on the rows, and leaves every other row as it was', () => {
    const input = makeCompleteFixedAssetNoteInput()
    const notes = k2Notes({ fixedAssets: input.noter.find((n) => n.title === 'Anläggningstillgångar')!.fixedAssets })
    const data = report(input, notes)
    const before = structuredClone(data)
    applyNoteReferences(data, { mapping: mappingOf(input) })
    expect(referencedRows(data.resultatrakning)).toEqual(['Personalkostnader: 5'])
    expect(referencedRows(data.balansrakning.assets)).toEqual(['Maskiner och andra tekniska anläggningar: 4'])
    expect(referencedRows(data.balansrakning.equity_liabilities)).toEqual([
      'Aktiekapital: 2',
      'Övriga skulder till kreditinstitut: 6',
    ])
    // Each number names a note that has it as its heading.
    for (const r of [...data.resultatrakning, ...data.balansrakning.assets, ...data.balansrakning.equity_liabilities]) {
      for (const number of r.notes ?? []) expect(data.noter.some((note) => note.number === number)).toBe(true)
    }
    const withoutNotes = (rows: StatementRow[]) => rows.map(({ notes: _notes, ...rest }) => rest)
    expect(withoutNotes(data.resultatrakning)).toEqual(before.resultatrakning)
    expect(withoutNotes(data.balansrakning.assets)).toEqual(before.balansrakning.assets)
    expect(withoutNotes(data.balansrakning.equity_liabilities)).toEqual(before.balansrakning.equity_liabilities)
  })

  it('prints the column only when a line names a note: a version saved before it prints without', () => {
    const input = makeInput()
    const data = report(input, k2Notes())
    const rows = (d: ArsredovisningData) => [...d.resultatrakning, ...d.balansrakning.assets, ...d.balansrakning.equity_liabilities]
    expect(printsNoteColumn(rows(data))).toBe(false)
    applyNoteReferences(data, { mapping: mappingOf(input) })
    expect(printsNoteColumn(rows(data))).toBe(true)
  })
})

describe('printedLongTermDebtPosts', () => {
  it('none when the balansräkning has no långfristiga skulder', () => {
    expect(printedLongTermDebtPosts(mappingOf(makeInput()))).toEqual([])
  })

  it('the posts under the rubrik that have an amount in either year', () => {
    const loan = (amount: number) => [row('1930', 'Bank', amount, 0), row('2350', 'Banklån', 0, amount)]
    expect(printedLongTermDebtPosts(mappingOf(makeInput({ current: loan(50_000) })))).toEqual([
      'OvrigaLangfristigaSkulderKreditinstitut',
    ])
    // Paid off this year, still in the jämförelseår: the rubrik prints.
    expect(printedLongTermDebtPosts(mappingOf(makeInput({ previous: loan(50_000) })))).toEqual([
      'OvrigaLangfristigaSkulderKreditinstitut',
    ])
  })
})
