import { describe, expect, it } from 'vitest'
import {
  answersAfterRead,
  baseAfterSave,
  contentApplies,
  disclosureAnswersPatch,
  editableDisclosures,
  equityEditorEntries,
  equityOverridesPatch,
  lossCoverChoice,
  overridesAfterRead,
  takesText,
  withLossCoverChoice,
} from '../editor-model'
import { DISCLOSURE_REQUIREMENTS, evaluateDisclosures, evaluateRequirement, type DisclosureFacts } from '..'

const facts: DisclosureFacts = {
  goodwill: 0,
  capitalizedDevelopment: 0,
  inventory: 0,
  contractsInProgress: 0,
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
  publicCompany: false,
}

const evaluate = (id: string) =>
  evaluateRequirement(DISCLOSURE_REQUIREMENTS.find((r) => r.id === id)!, {
    framework: 'k3',
    size: 'smaller',
    facts: { ...facts, contractsInProgress: 1 },
    answers: {},
  })

describe('editableDisclosures', () => {
  it('shows the questions the books cannot answer, nothing met by a field of its own', () => {
    const ids = editableDisclosures(
      evaluateDisclosures({ framework: 'k3', size: 'smaller', facts, answers: {} }),
    ).map((e) => e.id)
    expect(ids).toContain('not.handelser_efter_balansdagen')
    expect(ids).toContain('pr.bidrag')
    expect(ids).not.toContain('fb.verksamhet')
    expect(ids).not.toContain('pr.varulager')
    expect(ids).not.toContain('not.medelantal')
  })
})

describe('a blocked answer', () => {
  it('stays editable with its choices, so an answer given by mistake can be changed', () => {
    const answer = { applies: true, choice: 'allmant_rad', text: 'Skälen.' }
    const blocked = evaluateRequirement(DISCLOSURE_REQUIREMENTS.find((r) => r.id === 'not.avvikelser')!, {
      framework: 'k3',
      size: 'smaller',
      facts,
      answers: { 'not.avvikelser': answer },
    })
    expect(blocked.status).toBe('unsupported')
    expect(editableDisclosures([blocked]).map((e) => e.id)).toEqual(['not.avvikelser'])
    expect(contentApplies(blocked, answer)).toBe(true)
    expect(blocked.choices.map((c) => c.value)).toEqual(['grundlaggande_princip', 'allmant_rad'])
    // The blocked choice takes no text; the other one asks for it.
    expect(takesText(blocked, answer)).toBe(false)
    expect(takesText(blocked, { ...answer, choice: 'grundlaggande_princip' })).toBe(true)
  })
})

describe('contentApplies and takesText', () => {
  it('opens the text once the user says yes, or straight away when it applies', () => {
    const asked = evaluate('not.handelser_efter_balansdagen')
    expect(contentApplies(asked, undefined)).toBe(false)
    expect(contentApplies(asked, { applies: true })).toBe(true)
    expect(takesText(asked, { applies: true })).toBe(true)
    const contracts = evaluate('pr.intakter_uppdrag')
    expect(contentApplies(contracts, undefined)).toBe(true)
    expect(takesText(contracts, { choice: 'fardigstallande' })).toBe(false)
    expect(takesText(contracts, { choice: 'successiv' })).toBe(true)
  })
})

describe('the save patches', () => {
  it('sends only changed answers and null for a cleared one', () => {
    expect(
      disclosureAnswersPatch(
        { 'fb.agare': { applies: false }, 'not.rattelse': { applies: false } },
        { 'fb.agare': { applies: false }, 'not.rattelse': { text: '  ' }, 'not.avvikelser': { applies: true, text: 'Skäl' } },
      ),
    ).toEqual({ 'not.rattelse': null, 'not.avvikelser': { applies: true, text: 'Skäl' } })
  })

  it('sends only changed classifications', () => {
    expect(
      equityOverridesPatch(
        { a: 'rattelse_av_fel', b: 'utdelning' },
        { a: 'rattelse_av_fel', b: undefined, c: 'nyemission' },
      ),
    ).toEqual({ b: null, c: 'nyemission' })
  })
})

describe('the answers once read again', () => {
  it('keeps an answer typed after Spara when the refresh of that save lands', () => {
    // Spara sent the reason; the person then started on the next question before the refresh was in.
    const sent = { 'not.avvikelser': { applies: true, text: 'Skäl' } }
    const typedSince = { ...sent, 'fb.agare': { applies: true, text: 'Ägarna' } }
    const stored = { 'not.avvikelser': { applies: true, text: 'Skäl' } }
    expect(answersAfterRead(stored, typedSince, sent)).toEqual({
      'not.avvikelser': { applies: true, text: 'Skäl' },
      'fb.agare': { applies: true, text: 'Ägarna' },
    })
  })

  it('shows what the save sent as the server stored it, when nothing was changed since', () => {
    const sent = { 'not.avvikelser': { applies: true, text: 'Skäl', choice: '' } }
    const stored = { 'not.avvikelser': { applies: true, text: 'Skäl' } }
    expect(answersAfterRead(stored, sent, sent)).toBe(stored)
  })

  it('keeps a change to an answer the save carried, made before its refresh landed', () => {
    const sent = { 'not.avvikelser': { applies: true, text: 'Skäl' } }
    const changed = { 'not.avvikelser': { applies: true, text: 'Skäl, och fler' } }
    expect(answersAfterRead(sent, changed, sent)).toEqual(changed)
  })

  it('reads every untouched answer as stored, also one another tab changed', () => {
    const read = { 'fb.agare': { applies: false } }
    const stored = { 'fb.agare': { applies: true, text: 'Från en annan flik' } }
    expect(answersAfterRead(stored, read, read)).toBe(stored)
  })

  it('keeps a classification picked after Spara and reads the rest as stored', () => {
    const sent = { a: 'rattelse_av_fel' as const }
    const picked = { a: 'rattelse_av_fel' as const, b: 'nyemission' as const }
    const stored = { a: 'rattelse_av_fel' as const, c: 'utdelning' as const }
    expect(overridesAfterRead(stored, picked, sent)).toEqual({ a: 'rattelse_av_fel', b: 'nyemission', c: 'utdelning' })
    expect(overridesAfterRead(stored, sent, sent)).toBe(stored)
  })
})

describe('the answers counted as read once a save is stored', () => {
  it('takes the ids the save sent from the draft it sent, and keeps the rest as last read', () => {
    const read = { x: { applies: false }, y: { applies: true, text: 'Läst nyss' } }
    const sentDraft = { x: { applies: true, text: 'Nytt' }, y: { applies: true, text: 'Äldre' } }
    const patch = disclosureAnswersPatch({ x: { applies: false }, y: { applies: true, text: 'Äldre' } }, sentDraft)
    expect(Object.keys(patch)).toEqual(['x'])
    expect(baseAfterSave(read, sentDraft, patch)).toEqual({
      x: { applies: true, text: 'Nytt' },
      y: { applies: true, text: 'Läst nyss' },
    })
  })

  it('takes nothing for an answer stored elsewhere while the save was out, the next read neither', () => {
    // Spara sends x. A refresh from another save on the page lands first, with y stored in another tab.
    const before = { x: { applies: false }, y: { applies: false } }
    const sentDraft = { x: { applies: true, text: 'Nytt' }, y: { applies: false } }
    const patch = disclosureAnswersPatch(before, sentDraft)
    const firstRead = { x: { applies: true, text: 'Nytt' }, y: { applies: true, text: 'Annan flik' } }
    const shown = answersAfterRead(firstRead, sentDraft, before)
    expect(shown).toEqual(firstRead)
    // The save answers after that read; its own refresh reads the same and changes nothing.
    const base = baseAfterSave(firstRead, sentDraft, patch)
    // Later y is stored again elsewhere: the page takes it, since the person never touched y.
    const laterRead = { x: { applies: true, text: 'Nytt' }, y: { applies: true, text: 'Annan flik, igen' } }
    expect(answersAfterRead(laterRead, shown, base)).toBe(laterRead)
    expect(disclosureAnswersPatch(laterRead, answersAfterRead(laterRead, shown, base))).toEqual({})
  })

  it('moves the classifications the same way', () => {
    const read = { a: 'nyemission' as const, b: 'utdelning' as const }
    const sentDraft = { a: 'rattelse_av_fel' as const, b: 'nyemission' as const }
    expect(baseAfterSave(read, sentDraft, { a: 'rattelse_av_fel' })).toEqual({ a: 'rattelse_av_fel', b: 'utdelning' })
    expect(baseAfterSave(read, sentDraft, {})).toBe(read)
  })
})

describe('the equity verifikat the editor lists (K3)', () => {
  const entry = (id: string) => ({ journal_entry_id: id, voucher: id.toUpperCase(), entry_date: '2026-03-01', description: null, amount: 1_000, concepts: ['Reservfond'] })
  const transfer = (id: string) => ({ ...entry(id), default_kinds: ['forandring_reservfond' as const] })

  it('gives a loss-cover transfer its own choice, and lists the rest to classify once', () => {
    const year = {
      unclassified: [entry('u1')],
      user_classified: [
        { ...entry('c1'), kind: 'rattelse_av_fel' as const },
        { ...entry('t2'), kind: 'tackning_forlust' as const },
        { ...entry('t3'), kind: 'omforing' as const },
      ],
      loss_cover_transfers: [transfer('t1'), transfer('t2'), transfer('t3')],
    }
    const saved = { c1: 'rattelse_av_fel' as const, t2: 'tackning_forlust' as const, t3: 'omforing' as const }
    const { classify, lossCover } = equityEditorEntries(year, saved)
    expect(lossCover.map((e) => e.journal_entry_id)).toEqual(['t1', 't2'])
    // A transfer saved as another kind (through the API) stays where that kind can be changed.
    expect(classify.map((e) => e.journal_entry_id)).toEqual(['u1', 'c1', 't3'])
    expect(equityEditorEntries(null, {})).toEqual({ classify: [], lossCover: [] })
  })

  it('states täckning av förlust as a classification, and as booked as none', () => {
    const draft = withLossCoverChoice({ c1: 'rattelse_av_fel' }, 't1', 'tackning_forlust')
    expect(lossCoverChoice(draft, 't1')).toBe('tackning_forlust')
    expect(lossCoverChoice(draft, 't2')).toBe('as_booked')
    expect(equityOverridesPatch({ c1: 'rattelse_av_fel' }, draft)).toEqual({ t1: 'tackning_forlust' })
    const back = withLossCoverChoice(draft, 't1', 'as_booked')
    expect(lossCoverChoice(back, 't1')).toBe('as_booked')
    expect(equityOverridesPatch({ c1: 'rattelse_av_fel', t1: 'tackning_forlust' }, back)).toEqual({ t1: null })
  })
})
