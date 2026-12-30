/**
 * The own note texts (K3) the Noter step edits: what the editor starts from
 * must be the note's text without the principle paragraphs the report adds
 * after it, or a saved text would print them twice. The paragraphs are added
 * by the real applyK3Disclosures here, so a change to how the report adds
 * them fails this test and not the printed årsredovisning.
 */
import { describe, expect, it } from 'vitest'
import { cashFlowKronor } from '@/lib/bokslut/ixbrl/k3-cash-flow-kronor'
import { makeFullCashFlowStatement } from '@/lib/bokslut/ixbrl/__tests__/cash-flow-fixtures'
import type { buildArsredovisningData, K3BuildContext } from '../../build-data'
import { emptyAnnualReportProfile, type AnnualReportEligibilityResult } from '../../compliance-types'
import type { DisclosureFacts } from '../../disclosures'
import { keyRatioDefinitions } from '../../k3-key-ratios'
import { applyK3Disclosures } from '../../model'
import { applyNoteOverrides, normalizeNoteOverrides } from '../../note-overrides'
import type { NoteEntry } from '../../types'
import { NarrativeUpdateSchema } from '../../workflow-schemas'
import {
  editedNoteTextsPatch,
  noteTextPatch,
  ownNoteText,
  ownNoteTexts,
  principleParagraphs,
  storedNoteOverrides,
} from '../notes-questions'

type Report = Awaited<ReturnType<typeof buildArsredovisningData>>

const GENERATED = 'Årsredovisningen är upprättad enligt Årsredovisningslagen och BFNAR 2012:1 (K3).'

const facts: Omit<DisclosureFacts, 'publicCompany'> = {
  goodwill: 0,
  capitalizedDevelopment: 0,
  inventory: 25000,
  contractsInProgress: 40000,
  shareholderLoans: 0,
  ownShares: false,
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
  deferredTax: { balanceSheet: { liability: 0, asset: 0 }, basis: 'inputs' as const, computed: 0, access: { lockedThrough: null, year: null }, withoutTaxPlan: [], laterTaxPlan: [] },
})

const statement = makeFullCashFlowStatement()
const WITH_CASH_FLOW = { period_start: '2025-01-01', period_end: '2025-12-31', statement, kronor: cashFlowKronor(statement) }

/** The K3 report as the builder leaves it: own texts applied, then the matrix (build-data.ts, model.ts). */
function built(
  ownTexts: Record<string, string>,
  answers: K3BuildContext['answers'],
  kassaflodesanalys: unknown = { rows: [] },
): Report {
  const notes: NoteEntry[] = [
    { number: 1, title: 'Redovisnings- och värderingsprinciper', body: GENERATED },
    { number: 2, title: 'Medelantal anställda', body: '2' },
  ]
  const report = {
    accounting_framework: 'k3',
    company: { entity_type: 'aktiebolag' },
    forvaltningsberattelse: { description: 'Konsultverksamhet.' },
    noter: applyNoteOverrides(notes, ownTexts, 'k3'),
    disclosures: { omit_kassaflodesanalys: false, kassaflodesanalys_omission_confirmed: false },
    kassaflodesanalys,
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
    const paragraphs = principleParagraphs(report)
    // The two answered and the key ratio definitions, always last.
    expect(paragraphs).toHaveLength(3)
    expect(paragraphs[2]).toBe(keyRatioDefinitions())
    expect(principlesNote(report).body).not.toBe(GENERATED)
    expect(ownNoteText(principlesNote(report), paragraphs)).toEqual({ text: GENERATED, generated: GENERATED, own: false })
  })

  it('is the stored own text without the paragraphs, with the generated text to go back to', () => {
    const report = built({ redovisningsprinciper: 'Egen text om principerna.' }, TWO_PARAGRAPHS)
    expect(ownNoteText(principlesNote(report), principleParagraphs(report))).toEqual({
      text: 'Egen text om principerna.',
      generated: GENERATED,
      own: true,
    })
  })

  it('is the whole generated text when only the key ratio definitions are printed after it', () => {
    const report = built({}, {})
    const paragraphs = principleParagraphs(report)
    expect(paragraphs).toEqual([keyRatioDefinitions()])
    expect(ownNoteText(principlesNote(report), paragraphs)?.text).toBe(GENERATED)
  })

  it('is not offered for a note without a key or a text that does not end with its paragraphs', () => {
    const report = built({}, TWO_PARAGRAPHS)
    const paragraphs = principleParagraphs(report)
    expect(ownNoteText({ number: 2, title: 'Medelantal anställda', body: '2' }, paragraphs)).toBeNull()
    expect(ownNoteText({ ...principlesNote(report), body: GENERATED }, paragraphs)).toBeNull()
  })

  it('leaves out the kassaflödesanalys paragraph printed first, when the document keeps the statement', () => {
    const report = built({}, TWO_PARAGRAPHS, WITH_CASH_FLOW)
    const paragraphs = principleParagraphs(report)
    expect(paragraphs).toHaveLength(4)
    expect(paragraphs[0]).toMatch(/^Kassaflödesanalys: Kassaflödesanalysen är upprättad enligt indirekt metod\./)
    expect(principlesNote(report).body).toBe([GENERATED, ...paragraphs].join('\n\n'))
    expect(ownNoteText(principlesNote(report), paragraphs)).toEqual({ text: GENERATED, generated: GENERATED, own: false })
    const again = built({ redovisningsprinciper: `${GENERATED} Tillägg.` }, TWO_PARAGRAPHS, WITH_CASH_FLOW)
    expect(principlesNote(again).body).toBe(principlesNote(report).body.replace(GENERATED, `${GENERATED} Tillägg.`))
    expect(ownNoteTexts(again)).toEqual({ redovisningsprinciper: `${GENERATED} Tillägg.` })
  })

  it('saved back unchanged prints the note as before, without the paragraphs twice', () => {
    const first = built({}, TWO_PARAGRAPHS)
    const own = ownNoteText(principlesNote(first), principleParagraphs(first))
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

/** The own texts a patch stores, as the save normalizes them. */
function storedBy(patch: ReturnType<typeof editedNoteTextsPatch>): Record<string, string> {
  return normalizeNoteOverrides(NarrativeUpdateSchema.parse(patch ?? {}).note_overrides) as Record<string, string>
}

describe('the own texts the one-page view edits, several notes at a time', () => {
  it('start from each stored own text without the principle paragraphs printed after it', () => {
    const report = built({ redovisningsprinciper: 'Egen text om principerna.' }, TWO_PARAGRAPHS)
    expect(principlesNote(report).body).not.toBe('Egen text om principerna.')
    expect(ownNoteTexts(report)).toEqual({ redovisningsprinciper: 'Egen text om principerna.' })
    expect(ownNoteTexts(built({}, TWO_PARAGRAPHS))).toEqual({})
  })

  it('saved after an edit print the principle paragraphs once', () => {
    const own = built({ redovisningsprinciper: 'Egen text.' }, TWO_PARAGRAPHS)
    // The editor shows the loaded own text, and a sentence is added to it.
    const loaded = ownNoteTexts(own)
    const edited = editedNoteTextsPatch(loaded, loaded, { redovisningsprinciper: `${loaded.redovisningsprinciper} Tillägg.` })
    expect(principlesNote(built(storedBy(edited), TWO_PARAGRAPHS)).body).toBe(
      principlesNote(own).body.replace('Egen text.', 'Egen text. Tillägg.'),
    )
    // A first own text, written over the generated one the editor shows.
    const generated = built({}, TWO_PARAGRAPHS)
    const shown = ownNoteText(principlesNote(generated), principleParagraphs(generated))?.generated
    const first = editedNoteTextsPatch({}, ownNoteTexts(generated), { redovisningsprinciper: `${shown} Tillägg.` })
    expect(principlesNote(built(storedBy(first), TWO_PARAGRAPHS)).body).toBe(
      principlesNote(generated).body.replace(GENERATED, `${GENERATED} Tillägg.`),
    )
  })

  it('change only the notes edited and send every other stored text back as stored', () => {
    const loaded = { redovisningsprinciper: 'Som sidan läste den' }
    // Since the page read its texts another tab saved a principle text, and
    // the legacy text the K3 questions read is on no note of the page.
    const stored = { redovisningsprinciper: 'Från en annan flik', vasentliga_handelser_efter_balansdagen: 'Äldre text' }
    expect(editedNoteTextsPatch(stored, loaded, { ...loaded })).toBeNull()
    expect(editedNoteTextsPatch(stored, loaded, { redovisningsprinciper: 'Ny princip' })).toEqual({
      note_overrides: { redovisningsprinciper: 'Ny princip', vasentliga_handelser_efter_balansdagen: 'Äldre text' },
    })
    expect(
      editedNoteTextsPatch({}, {}, { redovisningsprinciper: 'Ny princip', vasentliga_handelser_efter_balansdagen: 'Ny text' }),
    ).toEqual({
      note_overrides: { redovisningsprinciper: 'Ny princip', vasentliga_handelser_efter_balansdagen: 'Ny text' },
    })
  })

  it('go back to the generated text for a note whose own text was reset or blanked', () => {
    const stored = { redovisningsprinciper: 'Egen princip', vasentliga_handelser_efter_balansdagen: 'Äldre text' }
    const loaded = { redovisningsprinciper: 'Egen princip' }
    const reset = editedNoteTextsPatch(stored, loaded, {})
    expect(reset).toEqual({
      note_overrides: { redovisningsprinciper: null, vasentliga_handelser_efter_balansdagen: 'Äldre text' },
    })
    expect(editedNoteTextsPatch(stored, loaded, { redovisningsprinciper: '   ' })).toEqual(reset)
    expect(NarrativeUpdateSchema.safeParse(reset).success).toBe(true)
    expect(storedBy(reset)).toEqual({ vasentliga_handelser_efter_balansdagen: 'Äldre text' })
  })

  it('are left out of a save that changed none, like every field a save does not send', () => {
    // The one-page view sends the own texts, the dividend and its text only
    // when edited there: the route writes only the fields the schema keeps,
    // so a field left out must stay out, never come back as a cleared one.
    expect(Object.keys(NarrativeUpdateSchema.parse({ description: 'Konsultverksamhet.' }))).toEqual(['description'])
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
