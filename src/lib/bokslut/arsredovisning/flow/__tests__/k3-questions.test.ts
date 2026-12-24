import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import sv from '@/messages/sv.json'
import {
  DISCLOSURE_REQUIREMENTS,
  K3_EDITOR_CODES,
  disclosureIssues,
  evaluateDisclosures,
  evaluateK2Disclosures,
  type DisclosureAnswers,
  type DisclosureEvaluation,
  type DisclosureFacts,
} from '../../disclosures'
import { editableDisclosures, k3QuestionStep } from '../../disclosures/editor-model'
import type { buildArsredovisningData, K3BuildContext } from '../../build-data'
import { emptyAnnualReportProfile } from '../../compliance-types'
import { applyK3Disclosures } from '../../model'
import { DEPARTURES_CHANGED_ON_ONE_PAGE } from '../../disclosures/k3-mindre'
import { PREVIOUS_YEAR_EQUITY_STATED_ON_ONE_PAGE } from '../../balance-file-equity'
import { balanceFileEquityIssues, type BalanceFileEquityPost, type EquitySpecification } from '../../equity-specification'
import type { ArsredovisningData } from '../../types'
import { NarrativeUpdateSchema } from '../../workflow-schemas'
import { fingerprintOf } from '../fingerprint'
import { flowStepAnswering, inFlowTerms, issuesByFlowStep } from '../issues'
import {
  K3_NOTE_CONFIRMATIONS,
  K3_SOURCE_HREFS,
  k3AnswerFieldsSave,
  k3AnswerOnScreen,
  k3AnswersByStep,
  k3DeviationSource,
  k3EquityEntries,
  k3LeasingSource,
  k3NoteBlockKeys,
  k3NoteConfirmation,
  k3NoteQuestionPlaces,
  k3PreviousEquityPatch,
  k3QuestionAnchor,
  k3QuestionFor,
  k3QuestionInNote,
  k3QuestionSource,
  k3Questions,
  k3TextShown,
  k3StatedRowsKey,
  k3TextsNotAsked,
} from '../k3-questions'
import { flowStepContent } from '../state'

const SRC = join(__dirname, '..', '..', '..', '..', '..')

function facts(overrides: Partial<DisclosureFacts> = {}): DisclosureFacts {
  return {
    goodwill: 0,
    capitalizedDevelopment: 0,
    inventory: 0,
    contractsInProgress: 0,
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
    publicCompany: false,
    ...overrides,
  }
}

const UNCLASSIFIED = {
  journal_entry_id: 'e1',
  voucher: 'A12',
  entry_date: '2026-03-01',
  description: null,
  amount: -5000,
  concepts: ['BalanseratResultat'],
}

/** Every fact that opens a requirement, and the answers given. */
function evaluate(answers: DisclosureAnswers = {}): DisclosureEvaluation[] {
  return evaluateDisclosures({
    framework: 'k3',
    size: 'smaller',
    facts: facts({
      goodwill: 1,
      capitalizedDevelopment: 1,
      inventory: 1,
      contractsInProgress: 1,
      ownShares: true,
      fixedAssetsInLedger: true,
      revaluationReserveChanged: true,
      revaluedInYear: true,
      equityBelowHalfShareCapital: true,
      publicCompany: true,
      equityUnclassified: [UNCLASSIFIED],
    }),
    answers,
    firstYear: 'not_first',
  })
}

/** What the two steps ask between them: their questions and the two note confirmations. */
function askedByTheSteps(evaluations: readonly DisclosureEvaluation[]) {
  return {
    directorsReport: k3Questions(evaluations, 'management_report'),
    notes: [
      ...k3Questions(evaluations, 'principles'),
      ...k3Questions(evaluations, 'note'),
      ...Object.keys(K3_NOTE_CONFIRMATIONS).flatMap((key) => {
        const confirmation = k3NoteConfirmation(evaluations, key as keyof typeof K3_NOTE_CONFIRMATIONS)
        return confirmation ? [confirmation] : []
      }),
    ],
  }
}

describe('the K3 questions of the nine steps', () => {
  it('asks each question of the K3 editor once, in the step that prints its answer', () => {
    const evaluations = evaluate()
    const { directorsReport, notes } = askedByTheSteps(evaluations)
    const ids = [...directorsReport, ...notes].map((evaluation) => evaluation.id)
    expect(new Set(ids).size).toBe(ids.length)
    expect(new Set(ids)).toEqual(new Set(editableDisclosures(evaluations).map((evaluation) => evaluation.id)))
    expect(directorsReport.every((evaluation) => evaluation.placement === 'management_report')).toBe(true)
    expect(notes.every((evaluation) => evaluation.placement !== 'management_report')).toBe(true)
    // An open one leads to the step that asks it.
    for (const evaluation of directorsReport) expect(flowStepAnswering(evaluation)).toBe('directors_report')
    for (const evaluation of notes) expect(flowStepAnswering(evaluation)).toBe('notes')
  })

  it('sends every open K3 question to a step that asks it, the equity classification to Förvaltningsberättelse', () => {
    const evaluations = evaluate()
    const { directorsReport, notes } = askedByTheSteps(evaluations)
    const asked = new Map([
      ...directorsReport.map((evaluation) => [evaluation.code, 'directors_report'] as const),
      ...notes.map((evaluation) => [evaluation.code, 'notes'] as const),
    ])
    const open = disclosureIssues(evaluations).filter((issue) => K3_EDITOR_CODES.has(issue.code))
    expect(open.length).toBeGreaterThan(20)
    for (const issue of open) {
      expect(flowStepAnswering(issue)).toBe(issue.code === 'AR-K3-EQUITY-UNCLASSIFIED' ? 'directors_report' : asked.get(issue.code))
    }
    // The step of a requirement follows where it prints, for every one the editor answers.
    for (const requirement of DISCLOSURE_REQUIREMENTS.filter((r) => K3_EDITOR_CODES.has(r.code))) {
      expect(flowStepAnswering(requirement)).toBe(k3QuestionStep(requirement.placement))
    }
  })

  it('asks the K3 confirmations on ställda säkerheter and eventualförpliktelser only with the question of the same note', () => {
    const evaluations = evaluate()
    const noteIds = k3Questions(evaluations, 'note').map((evaluation) => evaluation.id)
    for (const [key, id] of Object.entries(K3_NOTE_CONFIRMATIONS)) {
      expect(noteIds).not.toContain(id)
      const confirmation = k3NoteConfirmation(evaluations, key as keyof typeof K3_NOTE_CONFIRMATIONS)
      expect(confirmation?.id).toBe(id)
      expect(confirmation?.producer).toBe('confirmed')
      expect(confirmation?.title).toBe(key === 'securities_pledged' ? 'Ställda säkerheter' : 'Eventualförpliktelser')
    }
    // A K2 year has none of them.
    expect(k3Questions(undefined, 'note')).toEqual([])
    expect(k3NoteConfirmation(undefined, 'securities_pledged')).toBeNull()
  })

  /** The notes the model prints for these answers, and the note questions the Noter step asks. */
  function k3Notes(answers: DisclosureAnswers) {
    const report = {
      accounting_framework: 'k3',
      company: { entity_type: 'aktiebolag' },
      forvaltningsberattelse: { description: 'Konsultverksamhet.' },
      noter: [
        { number: 1, title: 'Redovisnings- och värderingsprinciper', body: 'Upprättad enligt K3.', key: 'redovisningsprinciper' },
        { number: 2, title: 'Medelantal anställda', body: '2' },
      ],
      disclosures: { omit_kassaflodesanalys: false, kassaflodesanalys_omission_confirmed: false },
      kassaflodesanalys: { rows: [] },
      warnings: [],
    } as unknown as Awaited<ReturnType<typeof buildArsredovisningData>>
    const context = {
      facts: facts(),
      answers,
      previousYear: { fiscal_period_id: 'fp-2025', framework: 'k3', source: 'election', reliable: true },
      deferredTax: {
        balanceSheet: { liability: 0, asset: 0 },
        basis: 'inputs',
        computed: 0,
        access: { lockedThrough: null, year: null },
        withoutTaxPlan: [],
        laterTaxPlan: [],
      },
    } as unknown as K3BuildContext
    const evaluations = applyK3Disclosures(
      report,
      context,
      { k2_eligible: false, digital_filing_eligible: false, size_classification: 'smaller', k2_relief_rule: 'eligible', issues: [], digital_issues: [] },
      { ...emptyAnnualReportProfile('company-1', 'period-1'), is_public_limited_company: false },
      'not_first',
    )
    return { noter: report.noter, asked: k3Questions(evaluations, 'note') }
  }

  it("asks a note's question in the note the model prints it as, as a K2 note's, and the rest apart", () => {
    const EVENTS = 'not.handelser_efter_balansdagen'
    const { noter, asked } = k3Notes({ [EVENTS]: { applies: true, text: 'Ett nytt hyresavtal.' }, 'not.lan_ledande': { applies: false } })
    const places = k3NoteQuestionPlaces(asked, noter, [])
    // The events note prints the answer and carries its question; the books' notes carry none.
    const events = noter.findIndex((note) => note.title === 'Väsentliga händelser efter balansdagen')
    expect(events).toBeGreaterThan(-1)
    expect(places.inNotes.map((evaluation) => evaluation?.id ?? null)).toEqual(noter.map((_, index) => (index === events ? EVENTS : null)))
    expect(places.inNotes[events]).toBe(k3QuestionInNote(asked, noter[events]))
    expect(places.standIns).toEqual([])
    const apart = places.apart.map((evaluation) => evaluation.id)
    expect(apart).not.toContain(EVENTS)
    // A Nej that prints nothing, and a question not answered, are asked apart.
    expect(apart).toContain('not.lan_ledande')
    expect(apart).toContain('not.principbyte')
    expect(apart.length + 1).toBe(asked.length)
    // A note of the same title with another text is not the answer's.
    expect(k3QuestionInNote(asked, { title: 'Väsentliga händelser efter balansdagen', body: 'Annat.' })).toBeNull()

    // Typed in where it was asked apart: the save that prints its note leaves it there until the step is left.
    const held = k3NoteQuestionPlaces(asked, noter, [
      { id: 'not.lan_ledande', note: null },
      { id: EVENTS, note: null },
    ])
    expect(held.inNotes.every((evaluation) => evaluation === null)).toBe(true)
    expect(held.apart.map((evaluation) => evaluation.id)).toEqual(asked.map((evaluation) => evaluation.id))
    // Typed in under its note, or only other questions typed in: each stays where it is.
    const eventsNote = { key: k3NoteBlockKeys(noter)[events], number: noter[events].number, title: noter[events].title, index: events }
    expect(k3NoteQuestionPlaces(asked, noter, [{ id: EVENTS, note: eventsNote }])).toEqual(places)
    expect(k3NoteQuestionPlaces(asked, noter, [{ id: 'not.lan_ledande', note: null }])).toEqual(places)

    // Typed in under its note, its text cleared: the note no longer prints, and the question keeps the note's place.
    const cleared = k3Notes({ [EVENTS]: { applies: true }, 'not.lan_ledande': { applies: false } })
    expect(cleared.noter.some((note) => note.title === noter[events].title)).toBe(false)
    const kept = k3NoteQuestionPlaces(cleared.asked, cleared.noter, [{ id: EVENTS, note: eventsNote }])
    expect(kept.standIns.map(({ evaluation, ...place }) => [evaluation.id, place])).toEqual([[EVENTS, eventsNote]])
    expect(kept.apart.map((evaluation) => evaluation.id)).not.toContain(EVENTS)
    // Not typed in, it is asked apart, as before.
    expect(k3NoteQuestionPlaces(cleared.asked, cleared.noter, []).apart.map((evaluation) => evaluation.id)).toContain(EVENTS)
    // Its note printed with another text: the question stays in the note's block.
    const otherwise = noter.map((note, index) => (index === events ? { ...note, body: 'Annat.' } : note))
    const stays = k3NoteQuestionPlaces(asked, otherwise, [{ id: EVENTS, note: eventsNote }])
    expect(stays.inNotes[events]?.id).toBe(EVENTS)
    expect(stays.standIns).toEqual([])
  })

  it('keys each note block by its title, so a note keeps its block when the numbers before it move', () => {
    expect(k3NoteBlockKeys([{ title: 'A' }, { title: 'B' }, { title: 'A' }])).toEqual(['A#0', 'B#0', 'A#1'])
    expect(k3NoteBlockKeys([{ title: 'B' }, { title: 'A' }])).toEqual(['B#0', 'A#0'])
  })

  it('shows a text field where the answer takes a text, and only there', () => {
    const evaluations = evaluate()
    const byId = (id: string) => evaluations.find((evaluation) => evaluation.id === id) as DisclosureEvaluation
    const events = byId('not.handelser_efter_balansdagen')
    expect(events.applicability).toBe('ask')
    expect(k3TextShown(events, {})).toBe(false)
    expect(k3TextShown(events, { applies: false, text: 'Kvar sedan förut.' })).toBe(false)
    expect(k3TextShown(events, { applies: true })).toBe(true)
    // A choice with a text of its own takes none; one without takes the person's.
    const departures = byId('not.avvikelser')
    expect(k3TextShown(departures, { applies: true, choice: 'grundlaggande_princip' })).toBe(true)
    expect(k3TextShown(departures, { applies: true, choice: 'allmant_rad' })).toBe(false)
    expect(k3TextShown(departures, { applies: true })).toBe(false)
    // A confirmation takes no text.
    expect(k3TextShown(byId('not.stallda_sakerheter_k3'), { confirmed: true })).toBe(false)
  })

  it('leads an answer that stops the document to its question, to be changed there', () => {
    const evaluations = evaluate({ 'not.avvikelser': { applies: true, choice: 'allmant_rad', text: 'Skälen.' } })
    const { notes } = askedByTheSteps(evaluations)
    const departures = k3QuestionFor(notes, 'AR-K3-NOTE-DEPARTURES-UNSUPPORTED')
    expect(departures?.id).toBe('not.avvikelser')
    expect(departures?.status).toBe('unsupported')
    expect(k3QuestionFor(notes, 'AR-K3-NOTE-FIXED-ASSETS')).toBeNull()
    expect(k3QuestionAnchor('not.avvikelser')).toBe('ar-flow-k3-not-avvikelser')
    // The fixed-asset note has no question: it is resolved in the asset register it is made from.
    expect(k3DeviationSource('AR-K3-NOTE-FIXED-ASSETS')).toEqual({ source: 'asset_register', href: '/assets' })
    expect(k3DeviationSource('AR-K3-NOTE-DEPARTURES-UNSUPPORTED')).toBeNull()
  })

  it('links a question to the page that keeps its subject, only while that page is switched on', () => {
    expect(k3QuestionSource('pr.intakter_uppdrag', { contractRevenue: false })).toBeNull()
    expect(k3QuestionSource('pr.intakter_uppdrag', { contractRevenue: true })).toEqual({
      source: 'contract_revenue',
      href: '/bookkeeping/year-end/pagaende-arbeten',
    })
    expect(k3QuestionSource('pr.utveckling', { contractRevenue: false })?.href).toBe('/settings/bookkeeping')
    expect(k3QuestionSource('pr.goodwill', { contractRevenue: false })?.href).toBe('/assets')
    expect(k3QuestionSource('fb.agare', { contractRevenue: true })).toBeNull()
    expect(k3LeasingSource({ financeLease: false })).toBeNull()
    expect(k3LeasingSource({ financeLease: true })).toBe('/bookkeeping/year-end/leasing')
    // Each is a page of the app.
    for (const href of Object.values(K3_SOURCE_HREFS)) {
      expect(existsSync(join(SRC, 'app', '(dashboard)', ...href.split('/').filter(Boolean), 'page.tsx'))).toBe(true)
    }
  })

  it('saves only what the step changed in an answer, through the narrative route', () => {
    expect(k3AnswerOnScreen({ applies: true, text: 'Text.' }, { applies: false }, undefined)).toEqual({
      applies: false,
      text: 'Text.',
    })
    expect(k3AnswerOnScreen({ applies: true, text: 'Text.' }, undefined, 'Ny text.')).toEqual({ applies: true, text: 'Ny text.' })
    // A Nej sends the Nej alone; a field emptied, and a confirmation taken back, clear their field.
    const save = k3AnswerFieldsSave({
      'fb.agare': { applies: false },
      'fb.agarstruktur': { text: '  ' },
      'not.handelser_efter_balansdagen': { applies: true, text: 'Ett nytt hyresavtal.' },
      'not.stallda_sakerheter_k3': { confirmed: false },
      'pr.varulager': { choice: 'fifo' },
    })
    expect(save).toEqual({
      disclosure_answer_fields: {
        'fb.agare': { applies: false },
        'fb.agarstruktur': { text: null },
        'not.handelser_efter_balansdagen': { applies: true, text: 'Ett nytt hyresavtal.' },
        'not.stallda_sakerheter_k3': { confirmed: null },
        'pr.varulager': { choice: 'fifo' },
      },
    })
    expect(NarrativeUpdateSchema.safeParse(save).success).toBe(true)
  })

  it("saves only the comparison year's posts changed in the step, and takes away only the rows it showed", () => {
    const posts: BalanceFileEquityPost[] = [
      { concept: 'BalanseratResultat', label: 'Balanserat resultat', unexplained: -5000, unexplained_exact: -5000 },
      { concept: 'Aktiekapital', label: 'Aktiekapital', unexplained: 5000, unexplained_exact: 5000 },
    ]
    // Ändrad redovisningsprincip changed to utdelning: the kind the step showed is taken away. Aktiekapital,
    // not edited in the step (stated by another editor after it was opened, say), is not named.
    const shown = new Map([['BalanseratResultat', new Set(['andrad_redovisningsprincip', 'utdelning'])]])
    const edited = { BalanseratResultat: [{ kind: 'utdelning' as const, amount: '-5000' }] }
    const save = k3PreviousEquityPatch(edited, shown, {}, posts)
    expect(save).toEqual({ patch: { BalanseratResultat: { andrad_redovisningsprincip: null, utdelning: -5000 } }, blocked: [] })
    expect(NarrativeUpdateSchema.safeParse({ previous_year_equity_movements: save.patch }).success).toBe(true)
    // Stored from the step as they stand: not sent again with a later save.
    const sent = { BalanseratResultat: k3StatedRowsKey(edited.BalanseratResultat) }
    expect(k3PreviousEquityPatch(edited, shown, sent, posts).patch).toEqual({})
    // Every row taken away: each row the step showed is removed, and no other.
    expect(k3PreviousEquityPatch({ BalanseratResultat: [] }, shown, sent, posts).patch).toEqual({
      BalanseratResultat: { andrad_redovisningsprincip: null, utdelning: null },
    })
    // Rows that do not tie, or cannot be read, are not saved.
    expect(k3PreviousEquityPatch({ BalanseratResultat: [{ kind: 'utdelning', amount: '-4000' }] }, shown, {}, posts).blocked).toEqual([
      'BalanseratResultat',
    ])
    expect(k3PreviousEquityPatch({ BalanseratResultat: [{ kind: 'utdelning', amount: 'x' }] }, shown, {}, posts).blocked).toEqual([
      'BalanseratResultat',
    ])
  })

  it('shows what the förvaltningsberättelse prints without a question of its own as it prints', () => {
    const texts = [
      { concept: 'UppgiftAgareMerAnTioProcentAndelarRoster', heading: 'Ägarförhållanden', text: 'Ägaren äger allt.' },
      { concept: null, heading: 'Annat', text: 'Text.' },
    ]
    expect(k3TextsNotAsked(texts, [{ title: 'Ägarförhållanden' }])).toEqual([texts[1]])
    expect(k3TextsNotAsked(undefined, [])).toEqual([])
  })

  it('keeps an equity verifikat in its place once it is classified', () => {
    const later = { ...UNCLASSIFIED, journal_entry_id: 'e2', voucher: 'A30', entry_date: '2026-05-01' }
    const year = { unclassified: [later], user_classified: [{ ...UNCLASSIFIED, kind: 'ovrigt' as const }] }
    expect(k3EquityEntries(year, { e1: 'ovrigt' }).classify.map((entry) => entry.journal_entry_id)).toEqual(['e1', 'e2'])
    expect(k3EquityEntries(null, {})).toEqual({ classify: [], lossCover: [] })
  })
})

describe('the approvals of Noter and Förvaltningsberättelse', () => {
  const k2Disclosures = {
    long_term_debt_over_five_years: null,
    securities_pledged: null,
    contingent_liabilities: null,
    parent_company_name: null,
    parent_company_org_number: null,
    parent_company_city: null,
    medelantal_anstallda_override: null,
    omit_kassaflodesanalys: false,
    kassaflodesanalys_omission_confirmed: false,
    confirmations: {
      long_term_debt_over_five_years: false,
      securities_pledged: false,
      contingent_liabilities: false,
      parent_company: false,
    },
  }
  const fb = {
    description: 'Bolaget säljer tjänster.',
    important_events: 'Inga väsentliga händelser.',
    kontrollbalans_required: false,
    flerarsoversikt: [],
    flerarsoversikt_tkr: false,
  }
  const report = (disclosures: Record<string, unknown>): ArsredovisningData =>
    ({
      noter: [{ number: 1, title: 'Redovisnings- och värderingsprinciper', body: 'Text.' }],
      disclosures,
      forvaltningsberattelse: fb,
    }) as unknown as ArsredovisningData
  const input = (disclosures: Record<string, unknown>) => ({ report: report(disclosures), profile: null, tax: null })

  it('reads a K2 year as before: every disclosure for Noter, nothing more for Förvaltningsberättelse', () => {
    expect(k3AnswersByStep(report(k2Disclosures).disclosures)).toEqual({ notes: k2Disclosures, directorsReport: undefined })
    expect(flowStepContent('notes', input(k2Disclosures))).toEqual({
      notes: [{ number: 1, title: 'Redovisnings- och värderingsprinciper', body: 'Text.' }],
      disclosures: k2Disclosures,
    })
    // The shape the fingerprint was taken of before the K3 answers were split.
    expect(fingerprintOf(flowStepContent('directors_report', input(k2Disclosures)))).toBe(
      fingerprintOf({
        ...fb,
        member_disclosures: null,
        equity_specification: null,
        k3_texts: null,
      }),
    )
  })

  it('takes a K3 answer as a change to the step that asks it, and to no other', () => {
    const k3 = {
      ...k2Disclosures,
      disclosure_answers: { 'fb.agare': { applies: false }, 'not.rattelse': { applies: false } },
      equity_movement_overrides: {},
      equity_statement_separate: false,
    }
    const prints = (disclosures: Record<string, unknown>) => ({
      notes: fingerprintOf(flowStepContent('notes', input(disclosures))),
      directors_report: fingerprintOf(flowStepContent('directors_report', input(disclosures))),
    })
    const before = prints(k3)
    const changes: Array<[Record<string, unknown>, 'notes' | 'directors_report']> = [
      [{ disclosure_answers: { ...k3.disclosure_answers, 'fb.agare': { applies: true, text: 'Ägaren.' } } }, 'directors_report'],
      [{ disclosure_answers: { ...k3.disclosure_answers, 'fb.eget_kapital': { text: 'Kommentar.' } } }, 'directors_report'],
      [{ equity_movement_overrides: { e1: 'ovrigt' } }, 'directors_report'],
      [{ equity_statement_separate: true }, 'directors_report'],
      [{ previous_year_equity_movements: { BalanseratResultat: { utdelning: -5000 } } }, 'directors_report'],
      [{ disclosure_answers: { ...k3.disclosure_answers, 'not.rattelse': { applies: true, text: 'Felet.' } } }, 'notes'],
      [{ disclosure_answers: { ...k3.disclosure_answers, 'pr.valuta': { applies: true, confirmed: true } } }, 'notes'],
    ]
    for (const [change, step] of changes) {
      const after = prints({ ...k3, ...change })
      const other = step === 'notes' ? 'directors_report' : 'notes'
      expect(after[step]).not.toBe(before[step])
      expect(after[other]).toBe(before[other])
    }
  })
})

describe('where the checks say a K3 answer is given', () => {
  const steps = sv.annualReportFlow.steps
  const editor = sv.k3Disclosures
  const issueOf = (evaluations: readonly DisclosureEvaluation[], code: string) => {
    const found = disclosureIssues(evaluations).find((issue) => issue.code === code)
    if (!found) throw new Error(`no issue ${code}`)
    return found
  }
  const title = (id: string) => DISCLOSURE_REQUIREMENTS.find((requirement) => requirement.id === id)?.title

  it('names the one-page view, which every company has, and in the nine steps the step and the question', () => {
    // A company outside the nine steps has the one-page view alone: a bostadsrättsförening on
    // K3, or an aktiebolag the steps are not switched on for.
    const evaluations = evaluate()
    const onePage = 'Svara under K3-upplysningar och klicka på Spara K3-upplysningar.'
    const codes = ['AR-K3-FB-MAJOR-OWNERS', 'AR-K3-EQUITY-UNCLASSIFIED', 'AR-K3-PRINCIPLES-FX', 'AR-K3-NOTE-SECURITIES']
    for (const code of codes) expect(issueOf(evaluations, code).remediation).toBe(onePage)
    const inSteps = (code: string) => inFlowTerms(issueOf(evaluations, code)).remediation
    expect(inSteps('AR-K3-FB-MAJOR-OWNERS')).toBe(`Svara under ${title('fb.agare')} i steget ${steps.directors_report}; svaret sparas direkt.`)
    expect(inSteps('AR-K3-EQUITY-UNCLASSIFIED')).toBe(
      `Svara under ${sv.annualReportFlow.directors_report.equity.title} i steget ${steps.directors_report}; svaret sparas direkt.`,
    )
    expect(inSteps('AR-K3-PRINCIPLES-FX')).toBe(
      `Svara under ${title('pr.valuta')} i noten Redovisnings- och värderingsprinciper i steget ${steps.notes}; svaret sparas direkt.`,
    )
    expect(inSteps('AR-K3-NOTE-SECURITIES')).toBe(
      `Svara under ${title('not.stallda_sakerheter_k3')} i steget ${steps.notes}; svaret sparas direkt.`,
    )
    // The steps show every issue in their terms; the message stays the checks'.
    const shown = issuesByFlowStep(disclosureIssues(evaluations)).directors_report.questions
    const owners = shown.find((issue) => issue.code === 'AR-K3-FB-MAJOR-OWNERS')
    expect(owners?.remediation).toBe(inSteps('AR-K3-FB-MAJOR-OWNERS'))
    expect(owners?.message).toBe(issueOf(evaluations, 'AR-K3-FB-MAJOR-OWNERS').message)
    // The K3 note 1 carries that title; each question shows its requirement's title; the editor its heading and button.
    expect(readFileSync(join(__dirname, '..', '..', 'k3-noter-builder.ts'), 'utf8')).toContain(
      "title: 'Redovisnings- och värderingsprinciper'",
    )
    expect(readFileSync(join(SRC, 'components', 'bokslut', 'flow', 'k3-questions.tsx'), 'utf8')).toContain('{e.title}')
    expect(onePage).toBe(`Svara under ${editor.title} och klicka på ${editor.save}.`)
    const classicEditor = readFileSync(join(SRC, 'components', 'bokslut', 'K3DisclosureEditor.tsx'), 'utf8')
    expect(classicEditor).toContain("{chrome('title')}")
    expect(classicEditor).toContain("{chrome('save')}")
    // The same editor asks for a K2 year's notes, under its own heading and button.
    const [k2Note] = disclosureIssues(
      evaluateK2Disclosures({
        facts: { revaluationReserveChanged: true, revaluationReserveYear: [{ label: 'Belopp vid årets utgång', amount: 1 }] },
        answers: {},
      }),
      'k2',
    )
    expect(k2Note.remediation).toBe(`Skriv texten under ${editor.k2.title} och klicka på ${editor.k2.save}.`)
    expect(classicEditor).toContain('t(isK3 ? key : `k2.${key}`)')
  })

  it('names them for an answer given by mistake that stops the document', () => {
    const evaluations = evaluate({ 'not.avvikelser': { applies: true, choice: 'allmant_rad', text: 'Skälen.' } })
    const departures = issueOf(evaluations, 'AR-K3-NOTE-DEPARTURES-UNSUPPORTED')
    expect(departures.message.endsWith(DEPARTURES_CHANGED_ON_ONE_PAGE)).toBe(true)
    expect(DEPARTURES_CHANGED_ON_ONE_PAGE).toContain(`under ${editor.title} och spara`)
    const inSteps = inFlowTerms(departures).message
    expect(inSteps).toBe(
      departures.message.replace(
        DEPARTURES_CHANGED_ON_ONE_PAGE,
        `Har svaret getts av misstag, ändra det under ${title('not.avvikelser')} i steget ${steps.notes}; svaret sparas direkt.`,
      ),
    )
    expect(inSteps).not.toContain(editor.title)
  })

  it("names them for the comparison year's changes in equity", () => {
    const spec = {
      placement: 'separate_statement',
      previous: {
        name: '2025',
        balance_file: {
          posts: [{ concept: 'BalanseratResultat', label: 'Balanserat resultat', unexplained: -5000, unexplained_exact: -5000 }],
        },
      },
    } as unknown as EquitySpecification
    const [found] = balanceFileEquityIssues(spec)
    const issue = { ...found, section: 'statements' as const, severity: 'warning' as const }
    expect(issue.remediation).toContain(`${PREVIOUS_YEAR_EQUITY_STATED_ON_ONE_PAGE}.`)
    expect(PREVIOUS_YEAR_EQUITY_STATED_ON_ONE_PAGE).toBe(`under K3-upplysningarna: ${editor.previous_equity_title}`)
    expect(inFlowTerms(issue).remediation).toBe(
      issue.remediation.replace(
        PREVIOUS_YEAR_EQUITY_STATED_ON_ONE_PAGE,
        `under ${editor.previous_equity_title} i steget ${steps.directors_report}`,
      ),
    )
    expect(readFileSync(join(SRC, 'components', 'bokslut', 'flow', 'k3-questions.tsx'), 'utf8')).toContain(
      "tEditor('previous_equity_title')",
    )
  })

  it('leaves every other issue as the checks wrote it', () => {
    const other = { code: 'AR-MANAGEMENT-DESCRIPTION', section: 'management_report' as const, severity: 'error' as const, message: 'x', remediation: 'y' }
    expect(inFlowTerms(other)).toBe(other)
    const fixedAssets = issueOf(evaluate(), 'AR-K3-NOTE-FIXED-ASSETS')
    expect(inFlowTerms(fixedAssets)).toBe(fixedAssets)
  })
})
