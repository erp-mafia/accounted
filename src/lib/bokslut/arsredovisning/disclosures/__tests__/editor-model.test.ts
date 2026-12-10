import { describe, expect, it } from 'vitest'
import {
  amountFieldText,
  answersAfterRead,
  baseAfterSave,
  contentApplies,
  disclosureAnswersPatch,
  editableDisclosures,
  equityEditorEntries,
  equityOverridesPatch,
  lossCoverChoice,
  overridesAfterRead,
  previousYearEquityEdit,
  statedEquityAfterRead,
  statedEquityBaseAfterSave,
  statedEquityDraft,
  statedEquityKindsFor,
  statedEquityPostStatus,
  statedEquityPostsAsked,
  statedEquityRowsOf,
  takesText,
  typedAmountsAfterRead,
  withAmountText,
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

  // A question the books or a register answer is not asked again: the
  // document already says it (from_facts).
  it('does not ask what the books or a register answer', () => {
    const asked = (overrides: Partial<DisclosureFacts>) =>
      editableDisclosures(evaluateDisclosures({ framework: 'k3', size: 'smaller', facts: { ...facts, ...overrides }, answers: {} })).map(
        (e) => e.id,
      )
    expect(asked({ pensions: 'other' })).toContain('pr.ersattningar')
    // Premiums alone do not say whether a plan is avgiftsbestämd (K3 28.14 b, 28.18).
    expect(asked({ pensions: 'premiums' })).toContain('pr.ersattningar')
    expect(asked({ capitalizedDevelopment: 5000 })).toContain('pr.utveckling')
    // The setting and the register's own development answer it; a balance on 1010-1019 does not.
    expect(asked({ developmentModel: 'aktiveringsmodellen', ownDevelopment: true })).not.toContain('pr.utveckling')
    expect(asked({ capitalizedDevelopment: 5000, developmentModel: 'aktiveringsmodellen' })).toContain('pr.utveckling')
    expect(asked({ contractsInProgress: 1 })).toContain('pr.intakter_uppdrag')
    expect(
      asked({
        contractsInProgress: 1,
        contractRevenue: {
          method: 'successiv',
          fixedPrice: true,
          runningAccount: false,
          completionMethods: ['utgifter'],
          unreliableOutcome: false,
          lossProvision: false,
        },
      }),
    ).not.toContain('pr.intakter_uppdrag')
    const fromRegister = evaluateRequirement(DISCLOSURE_REQUIREMENTS.find((r) => r.id === 'pr.intakter_uppdrag')!, {
      framework: 'k3',
      size: 'smaller',
      facts: {
        ...facts,
        contractRevenue: {
          method: 'fardigstallande',
          fixedPrice: true,
          runningAccount: false,
          completionMethods: [],
          unreliableOutcome: false,
          lossProvision: false,
        },
      },
      answers: {},
    })
    expect(fromRegister.from_facts).toBe(true)
    expect(evaluate('pr.intakter_uppdrag').from_facts).toBeUndefined()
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

  it('sends the stated amounts with the answer, the same amounts in another order as no change', () => {
    const saved = { 'not.operationella_leasingavtal': { applies: true, amounts: { inom_ett_ar: 100, senare_an_fem_ar: 0 } } }
    expect(
      disclosureAnswersPatch(saved, {
        'not.operationella_leasingavtal': { applies: true, amounts: { senare_an_fem_ar: 0, inom_ett_ar: 100 } },
      }),
    ).toEqual({})
    expect(
      disclosureAnswersPatch(saved, {
        'not.operationella_leasingavtal': { applies: true, amounts: { inom_ett_ar: 100, mellan_ett_och_fem_ar: 250, senare_an_fem_ar: 0 } },
      }),
    ).toEqual({
      'not.operationella_leasingavtal': { applies: true, amounts: { inom_ett_ar: 100, mellan_ett_och_fem_ar: 250, senare_an_fem_ar: 0 } },
    })
    expect(disclosureAnswersPatch(saved, { 'not.operationella_leasingavtal': { applies: true, amounts: {} } })).toEqual({
      'not.operationella_leasingavtal': { applies: true },
    })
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

describe("the comparison year's stated movements in equity (a year read from an SIE balance file)", () => {
  const POSTS = [
    { concept: 'Aktiekapital', label: 'Aktiekapital', unexplained: 5_000, unexplained_exact: 5_000 },
    { concept: 'BalanseratResultat', label: 'Balanserat resultat', unexplained: -2_000, unexplained_exact: -2_000 },
  ]
  const SAVED = { BalanseratResultat: { utdelning: -12_000, aktieagartillskott: 10_000 } }

  it('reads the rows as typed: whole kronor with spaces, a minus sign, a blank row skipped', () => {
    expect(statedEquityRowsOf([{ kind: 'utdelning', amount: '\u221212 000' }, { kind: '', amount: '' }, { kind: 'aktieagartillskott', amount: '10 000' }])).toEqual({
      utdelning: -12_000,
      aktieagartillskott: 10_000,
    })
    expect(statedEquityRowsOf([{ kind: 'nyemission', amount: '0' }])).toEqual({})
    expect(statedEquityRowsOf(undefined)).toEqual({})
  })

  it('cannot read a row with öre, an amount without a kind, a kind without an amount, or a kind twice', () => {
    expect(statedEquityRowsOf([{ kind: 'utdelning', amount: '-100,50' }])).toBeNull()
    expect(statedEquityRowsOf([{ kind: '', amount: '100' }])).toBeNull()
    expect(statedEquityRowsOf([{ kind: 'utdelning', amount: '' }])).toBeNull()
    expect(statedEquityRowsOf([{ kind: 'utdelning', amount: '-1' }, { kind: 'utdelning', amount: '-2' }])).toBeNull()
  })

  it("offers a dividend where K3's matrix has the cell but on Årets resultat, as the K3 examples print it, unless a row already holds one", () => {
    expect(statedEquityKindsFor('BalanseratResultat', [])).toContain('utdelning')
    expect(statedEquityKindsFor('Overkursfond', undefined)).toContain('utdelning')
    expect(statedEquityKindsFor('AretsResultatEgetKapital', [])).not.toContain('utdelning')
    expect(statedEquityKindsFor('Aktiekapital', [])).not.toContain('utdelning')
    expect(statedEquityKindsFor('AretsResultatEgetKapital', [])).toContain('resultatdisposition')
    expect(statedEquityKindsFor('Aktiekapital', [])).toContain('nyemission')
    // A row stated through the API, which takes a dividend on any post, still shows its kind.
    expect(statedEquityKindsFor('AretsResultatEgetKapital', [{ kind: 'utdelning', amount: '-10000' }])).toContain('utdelning')
    expect(statedEquityKindsFor('AretsResultatEgetKapital', [])).not.toContain('arets_resultat')
    expect(statedEquityKindsFor('BalanseratResultat', [])).not.toContain('ovrigt')
  })

  it('says how a post stands against what the file does not show', () => {
    const rows = statedEquityDraft(SAVED).BalanseratResultat
    expect(statedEquityPostStatus(POSTS[1], rows)).toEqual({ status: 'ties', sum: -2_000 })
    expect(statedEquityPostStatus(POSTS[0], [{ kind: 'nyemission', amount: '4000' }])).toEqual({ status: 'open', sum: 4_000 })
    expect(statedEquityPostStatus(POSTS[0], [{ kind: 'nyemission', amount: 'x' }]).status).toBe('unreadable')
    // Whole kronor less than a krona from the file's öre tie; a krona or more does not.
    const withOre = { unexplained_exact: -2_000.6 }
    expect(statedEquityPostStatus(withOre, [{ kind: 'utdelning', amount: '-2000' }]).status).toBe('ties')
    expect(statedEquityPostStatus(withOre, [{ kind: 'utdelning', amount: '-1998' }]).status).toBe('open')
  })

  it('asks about each post the file leaves a krona or more of, and each with rows saved; less is rounding', () => {
    const rounding = { concept: 'Overkursfond', label: 'Fri överkursfond', unexplained: 1, unexplained_exact: 0.6 }
    expect(statedEquityPostsAsked([...POSTS, rounding], {}).map((post) => post.concept)).toEqual(['Aktiekapital', 'BalanseratResultat'])
    expect(statedEquityPostsAsked([...POSTS, rounding], { Overkursfond: { nyemission: 1 } }).map((post) => post.concept)).toEqual([
      'Aktiekapital',
      'BalanseratResultat',
      'Overkursfond',
    ])
  })

  it('sends each changed post whole, with null for a row it no longer has, and nothing for a post left alone', () => {
    const draft = { ...statedEquityDraft(SAVED), Aktiekapital: [{ kind: 'nyemission' as const, amount: '5000' }] }
    expect(previousYearEquityEdit(SAVED, draft, POSTS)).toEqual({ patch: { Aktiekapital: { nyemission: 5_000 } }, blocked: [] })
    const changed = { BalanseratResultat: [{ kind: 'utdelning' as const, amount: '-2000' }] }
    expect(previousYearEquityEdit(SAVED, changed, POSTS)).toEqual({
      patch: { BalanseratResultat: { utdelning: -2_000, aktieagartillskott: null } },
      blocked: [],
    })
  })

  it('clears a post whose rows are all removed, and blocks a changed post that does not tie or cannot be read', () => {
    expect(previousYearEquityEdit(SAVED, { BalanseratResultat: [] }, POSTS)).toEqual({ patch: { BalanseratResultat: null }, blocked: [] })
    expect(previousYearEquityEdit(SAVED, { ...statedEquityDraft(SAVED), Aktiekapital: [{ kind: 'nyemission', amount: '4000' }] }, POSTS)).toEqual({
      patch: {},
      blocked: ['Aktiekapital'],
    })
    expect(previousYearEquityEdit({}, { Aktiekapital: [{ kind: '', amount: '5000' }] }, POSTS).blocked).toEqual(['Aktiekapital'])
    // Unchanged rows block nothing, even when they no longer tie (the specification warns about them).
    expect(previousYearEquityEdit(SAVED, statedEquityDraft(SAVED), [{ ...POSTS[1], unexplained: -1_000, unexplained_exact: -1_000 }])).toEqual({ patch: {}, blocked: [] })
  })

  it('keeps a post changed since the last read when the stored rows are read again, and takes the rest as stored', () => {
    const typed = { BalanseratResultat: [{ kind: 'utdelning' as const, amount: '-2000' }] }
    const stored = { ...SAVED, Aktiekapital: { nyemission: 5_000 } }
    expect(statedEquityAfterRead(stored, typed, SAVED)).toEqual({
      BalanseratResultat: typed.BalanseratResultat,
      Aktiekapital: [{ kind: 'nyemission', amount: '5000' }],
    })
    // What a save sent counts as read: the refresh after it shows the stored rows.
    const patch = { Aktiekapital: { nyemission: 5_000 } }
    const base = statedEquityBaseAfterSave(SAVED, patch)
    expect(base).toEqual(stored)
    expect(statedEquityAfterRead(stored, statedEquityDraft(stored), base)).toEqual(statedEquityDraft(stored))
  })
})

describe('the amount fields', () => {
  const answer = { applies: true, text: 'Lokaler.', amounts: { inom_ett_ar: 120_000 } }

  it('shows what is being typed, else the stated amount, else nothing', () => {
    expect(amountFieldText(answer, 'inom_ett_ar', '120 0')).toBe('120 0')
    expect(amountFieldText(answer, 'inom_ett_ar', undefined)).toBe('120000')
    expect(amountFieldText(answer, 'senare_an_fem_ar', undefined)).toBe('')
    expect(amountFieldText(undefined, 'inom_ett_ar', undefined)).toBe('')
  })

  it('takes an amount of zero or more as typed in Swedish, and a blank field as none', () => {
    expect(withAmountText(answer, 'mellan_ett_och_fem_ar', '360 000,50')).toEqual({
      applies: true,
      text: 'Lokaler.',
      amounts: { inom_ett_ar: 120_000, mellan_ett_och_fem_ar: 360_000.5 },
    })
    expect(withAmountText(answer, 'senare_an_fem_ar', '0')?.amounts).toEqual({ inom_ett_ar: 120_000, senare_an_fem_ar: 0 })
    expect(withAmountText(answer, 'inom_ett_ar', '  ')).toEqual({ applies: true, text: 'Lokaler.' })
    expect(withAmountText(undefined, 'inom_ett_ar', '5')).toEqual({ amounts: { inom_ett_ar: 5 } })
  })

  it('reads nothing from text that is not one amount, or a negative one', () => {
    expect(withAmountText(answer, 'inom_ett_ar', '12 kr 5')).toBeNull()
    expect(withAmountText(answer, 'inom_ett_ar', '-100')).toBeNull()
  })

  it('lets a typed amount go once a read replaces it, keeping one the answer holds and one that is not an amount', () => {
    // 100 typed and saved; another editor stored 200, which the read adopts.
    const draft = { 'not.leasing': { applies: true, amounts: { inom_ett_ar: 200, senare_an_fem_ar: 50 } } }
    expect(
      typedAmountsAfterRead(
        { 'not.leasing|inom_ett_ar': '100', 'not.leasing|senare_an_fem_ar': '50', 'not.leasing|mellan_ett_och_fem_ar': '-' },
        draft,
      ),
    ).toEqual({ 'not.leasing|senare_an_fem_ar': '50', 'not.leasing|mellan_ett_och_fem_ar': '-' })
    // A field cleared and still blank stays; one cleared while the read brought an amount goes.
    expect(typedAmountsAfterRead({ 'not.leasing|mellan_ett_och_fem_ar': '' }, draft)).toEqual({ 'not.leasing|mellan_ett_och_fem_ar': '' })
    expect(typedAmountsAfterRead({ 'not.leasing|inom_ett_ar': '' }, draft)).toEqual({})
  })
})
