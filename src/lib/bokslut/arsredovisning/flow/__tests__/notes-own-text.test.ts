/**
 * The own note texts (K3) the Noter step edits: what the editor starts from
 * must be the note's text without the principle paragraphs the report adds
 * after it, or a saved text would print them twice. The paragraphs are added
 * by the real applyK3Disclosures here, so a change to how the report adds
 * them fails this test and not the printed årsredovisning.
 */
import { describe, expect, it } from 'vitest'
import type { buildArsredovisningData, K3BuildContext } from '../../build-data'
import { emptyAnnualReportProfile, type AnnualReportEligibilityResult } from '../../compliance-types'
import type { DisclosureFacts } from '../../disclosures'
import { applyK3Disclosures } from '../../model'
import { applyNoteOverrides } from '../../note-overrides'
import type { NoteEntry } from '../../types'
import { NarrativeUpdateSchema } from '../../workflow-schemas'
import { noteTextPatch, ownNoteText, principleParagraphs, storedNoteOverrides } from '../notes-questions'

type Report = Awaited<ReturnType<typeof buildArsredovisningData>>

const GENERATED = 'Årsredovisningen är upprättad enligt Årsredovisningslagen och BFNAR 2012:1 (K3).'

const facts: Omit<DisclosureFacts, 'publicCompany'> = {
  goodwill: 0,
  capitalizedDevelopment: 0,
  inventory: 25000,
  contractsInProgress: 40000,
  shareholderLoans: 0,
  ownShares: false,
  deferredTaxInBooks: { asset: 0, liability: 0, expense: 0 },
  buildingAssets: false,
  componentAssets: false,
  financialFixedAssets: false,
  fixedAssetsInLedger: false,
  fixedAssetNoteFromRegister: false,
  fairValueReserve: false,
  revaluationReserveChanged: false,
  equityKinds: [],
  equityUnclassified: [],
  equityBelowHalfShareCapital: false,
}

const eligibility: AnnualReportEligibilityResult = {
  k2_eligible: false,
  digital_filing_eligible: false,
  size_classification: 'smaller',
  k2_relief_rule: 'eligible',
  issues: [],
  digital_issues: [],
}

const profile = {
  ...emptyAnnualReportProfile('company-1', 'period-1'),
  is_public_limited_company: false,
  securities_traded_on_regulated_market: false,
}

const context = (answers: K3BuildContext['answers']): K3BuildContext => ({
  facts,
  answers,
  previousYear: { fiscal_period_id: 'fp-2025', framework: 'k3', source: 'election', reliable: true },
})

/** The K3 report as the builder leaves it: own texts applied, then the matrix (build-data.ts, model.ts). */
function built(ownTexts: Record<string, string>, answers: K3BuildContext['answers']): Report {
  const notes: NoteEntry[] = [
    { number: 1, title: 'Redovisnings- och värderingsprinciper', body: GENERATED },
    { number: 2, title: 'Medelantal anställda', body: '2' },
  ]
  const report = {
    accounting_framework: 'k3',
    company: { entity_type: 'aktiebolag' },
    forvaltningsberattelse: { description: 'Konsultverksamhet.' },
    noter: applyNoteOverrides(notes, ownTexts),
    disclosures: { omit_kassaflodesanalys: false, kassaflodesanalys_omission_confirmed: false },
    kassaflodesanalys: { rows: [] },
    warnings: [],
  } as unknown as Report
  applyK3Disclosures(report, context(answers), eligibility, profile, 'not_first')
  return report
}

const TWO_PARAGRAPHS: K3BuildContext['answers'] = {
  'pr.varulager': { choice: 'fifo' },
  'pr.intakter_uppdrag': { choice: 'fardigstallande' },
}

function principlesNote(report: Report): NoteEntry {
  const note = report.noter.find((entry) => entry.key === 'redovisningsprinciper')
  if (!note) throw new Error('note 1 missing')
  return note
}

describe('the text the own-text editor starts from', () => {
  it('is the generated text without the principle paragraphs printed after it', () => {
    const report = built({}, TWO_PARAGRAPHS)
    const paragraphs = principleParagraphs(report.k3_disclosures)
    expect(paragraphs).toHaveLength(2)
    expect(principlesNote(report).body).not.toBe(GENERATED)
    expect(ownNoteText(principlesNote(report), paragraphs)).toEqual({ text: GENERATED, generated: GENERATED, own: false })
  })

  it('is the stored own text without the paragraphs, with the generated text to go back to', () => {
    const report = built({ redovisningsprinciper: 'Egen text om principerna.' }, TWO_PARAGRAPHS)
    expect(ownNoteText(principlesNote(report), principleParagraphs(report.k3_disclosures))).toEqual({
      text: 'Egen text om principerna.',
      generated: GENERATED,
      own: true,
    })
  })

  it('is the whole text when no paragraph is printed after it', () => {
    const report = built({}, {})
    const paragraphs = principleParagraphs(report.k3_disclosures)
    expect(paragraphs).toEqual([])
    expect(ownNoteText(principlesNote(report), paragraphs)?.text).toBe(GENERATED)
  })

  it('is not offered for a note without a key or a text that does not end with its paragraphs', () => {
    const report = built({}, TWO_PARAGRAPHS)
    const paragraphs = principleParagraphs(report.k3_disclosures)
    expect(ownNoteText({ number: 2, title: 'Medelantal anställda', body: '2' }, paragraphs)).toBeNull()
    expect(ownNoteText({ ...principlesNote(report), body: GENERATED }, paragraphs)).toBeNull()
  })

  it('saved back unchanged prints the note as before, without the paragraphs twice', () => {
    const first = built({}, TWO_PARAGRAPHS)
    const own = ownNoteText(principlesNote(first), principleParagraphs(first.k3_disclosures))
    const again = built({ redovisningsprinciper: `${own?.text} Tillägg.` }, TWO_PARAGRAPHS)
    expect(principlesNote(again).body).toBe(principlesNote(first).body.replace(GENERATED, `${GENERATED} Tillägg.`))
  })
})

describe('the save of one own text', () => {
  it('sends every stored text back, the legacy one included, and changes only its own', () => {
    const stored = { redovisningsprinciper: 'Egen princip', vasentliga_handelser_efter_balansdagen: 'Äldre text' }
    const patch = noteTextPatch(stored, 'redovisningsprinciper', 'Ny princip')
    expect(patch).toEqual({
      note_overrides: { redovisningsprinciper: 'Ny princip', vasentliga_handelser_efter_balansdagen: 'Äldre text' },
    })
    expect(NarrativeUpdateSchema.safeParse(patch).success).toBe(true)
  })

  it('goes back to the generated text on a blank text or null', () => {
    const stored = { redovisningsprinciper: 'Egen princip' }
    expect(noteTextPatch(stored, 'redovisningsprinciper', '  ')).toEqual({ note_overrides: { redovisningsprinciper: null } })
    expect(noteTextPatch({}, 'redovisningsprinciper', null)).toEqual({ note_overrides: { redovisningsprinciper: null } })
    expect(NarrativeUpdateSchema.safeParse(noteTextPatch({}, 'redovisningsprinciper', null)).success).toBe(true)
  })
})

describe('the stored own texts read before that save', () => {
  it('reads the map the narrative route answers', () => {
    const stored = { redovisningsprinciper: 'Egen princip', vasentliga_handelser_efter_balansdagen: 'Äldre text' }
    expect(storedNoteOverrides({ data: { note_overrides: stored, description: 'Bolaget' } })).toEqual(stored)
  })

  it('holds none when no narrative is stored, or one without the map', () => {
    expect(storedNoteOverrides({ data: null })).toEqual({})
    expect(storedNoteOverrides({ data: { description: 'Bolaget' } })).toEqual({})
    expect(storedNoteOverrides({ data: { note_overrides: null } })).toEqual({})
    expect(storedNoteOverrides({ data: { note_overrides: { redovisningsprinciper: null } } })).toEqual({})
  })

  it('is null for an answer that cannot be read, so the save is never made from an empty map', () => {
    // A body cut short parses to nothing: sent on as no stored texts, the
    // save of one note would remove the others.
    expect(storedNoteOverrides(null)).toBeNull()
    expect(storedNoteOverrides(undefined)).toBeNull()
    expect(storedNoteOverrides('')).toBeNull()
    expect(storedNoteOverrides({})).toBeNull()
    expect(storedNoteOverrides({ error: 'x' })).toBeNull()
    expect(storedNoteOverrides({ data: 'x' })).toBeNull()
    expect(storedNoteOverrides({ data: [] })).toBeNull()
    expect(storedNoteOverrides({ data: { note_overrides: 'x' } })).toBeNull()
    expect(storedNoteOverrides({ data: { note_overrides: ['x'] } })).toBeNull()
    expect(storedNoteOverrides({ data: { note_overrides: { redovisningsprinciper: 5 } } })).toBeNull()
  })
})
