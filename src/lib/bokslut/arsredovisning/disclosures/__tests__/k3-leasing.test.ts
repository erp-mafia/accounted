/**
 * A lessee's leasingavtal under K3 (k3-leasing.ts): the principle on
 * leasing in note 1, from the books, the register or the company's answer,
 * and the notes of a mindre företag, voluntary, printed only when the
 * company gives them, with each figure tagged with its concept of the K3
 * element list.
 */
import { describe, expect, it } from 'vitest'
import {
  DISCLOSURE_REQUIREMENTS,
  K3_EDITOR_CODES,
  disclosureIssues,
  evaluateRequirement,
  normalizeDisclosureAnswers,
  requirementsFor,
  type DisclosureAnswer,
  type DisclosureContext,
  type DisclosureFacts,
  type FinanceLeaseFact,
} from '..'
import { editableDisclosures } from '../editor-model'
import { CAPITALISED_LEASING_POLICY, CAPITALISED_LEASING_PRINCIPLE, OPERATIONAL_LEASES_PRINCIPLE, RELIEF_LEASING_PRINCIPLE, financeLeaseFact } from '../k3-leasing'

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

function ctx(overrides: Partial<DisclosureContext> = {}): DisclosureContext {
  return { framework: 'k3', size: 'smaller', facts: facts(), answers: {}, firstYear: 'not_first', ...overrides }
}

const requirement = (id: string) => {
  const found = DISCLOSURE_REQUIREMENTS.find((r) => r.id === id)
  if (!found) throw new Error(`no requirement ${id}`)
  return found
}

/** The text with the note's thousands separators (formatNoteKronor) as plain spaces. */
const plain = (text: string | null) => text?.replace(/[\u00a0\u202f]/g, ' ') ?? null

const OPERATIONAL = 'not.operationella_leasingavtal'
const FINANCE = 'not.finansiella_leasingavtal'

const operational = (answer: DisclosureAnswer | undefined) =>
  evaluateRequirement(requirement(OPERATIONAL), ctx({ answers: answer ? { [OPERATIONAL]: answer } : {} }))

const booked: FinanceLeaseFact = {
  yearsBooked: true,
  posts: [
    { post: 'MaskinerAndraTekniskaAnlaggningar', label: 'Maskiner och andra tekniska anläggningar', amount: 66_316.05 },
    { post: null, label: 'Övriga leasade tillgångar', amount: 12_000 },
  ],
}

const finance = (fact: FinanceLeaseFact | null, answer?: DisclosureAnswer) =>
  evaluateRequirement(
    requirement(FINANCE),
    ctx({ facts: facts({ financeLeases: fact }), answers: answer ? { [FINANCE]: answer } : {} }),
  )

describe('the note on operationella leasingavtal (K3 20.14, a större företag\'s)', () => {
  it('is a mindre företag\'s choice: unanswered or declined, it prints nothing and blocks nothing', () => {
    for (const answer of [undefined, { applies: false }]) {
      const e = operational(answer)
      expect(e.status).toBe('met')
      expect(e.content).toBeNull()
      expect(e.figures).toBeUndefined()
      expect(e.voluntary).toBe(true)
      expect(disclosureIssues([e])).toEqual([])
    }
    // Not the större företag's: their notes are a later phase.
    expect(requirementsFor('k3', 'larger').map((r) => r.id)).not.toContain(OPERATIONAL)
  })

  it('asks for the three periods once the company gives the note, in the K3 editor', () => {
    const e = operational({ applies: true, amounts: { inom_ett_ar: 120_000 } })
    expect(e.status).toBe('missing')
    expect(e.amounts?.map((field) => [field.key, field.required])).toEqual([
      ['inom_ett_ar', true],
      ['mellan_ett_och_fem_ar', true],
      ['senare_an_fem_ar', true],
      ['kostnadsforda', false],
    ])
    expect(disclosureIssues([e])).toEqual([
      expect.objectContaining({
        code: 'AR-K3-NOTE-OPERATIONAL-LEASES',
        severity: 'error',
        section: 'notes',
        remediation: 'Svara under K3-upplysningar och klicka på Spara K3-upplysningar.',
      }),
    ])
    expect(K3_EDITOR_CODES.has('AR-K3-NOTE-OPERATIONAL-LEASES')).toBe(true)
    expect(editableDisclosures([e]).map((listed) => listed.id)).toEqual([OPERATIONAL])
  })

  it('prints the future minimileaseavgifter per period with their sum, each tagged with its concept', () => {
    const e = operational({
      applies: true,
      text: 'Bolaget hyr sina lokaler.',
      amounts: { inom_ett_ar: 120_000, mellan_ett_och_fem_ar: 360_000.4, senare_an_fem_ar: 0 },
    })
    expect(e.status).toBe('met')
    expect(e.figures).toEqual({
      rows: [
        { kind: 'heading', label: 'Framtida minimileaseavgifter för icke uppsägningsbara leasingavtal förfaller till betalning enligt följande:' },
        { kind: 'amount', label: 'Inom ett år', concept: 'OperationellaLeasingavtalLeasetagareFramtidaMinimileaseavgifterInomEttAr', amount: 120_000 },
        {
          kind: 'amount',
          label: 'Senare än ett år men inom fem år',
          concept: 'OperationellaLeasingavtalLeasetagareFramtidaMinimileaseavgifterMellanEttOchFemAr',
          amount: 360_000,
        },
        { kind: 'amount', label: 'Senare än fem år', concept: 'OperationellaLeasingavtalLeasetagareFramtidaMinimileaseavgifterSenareFemAr', amount: 0 },
        { kind: 'amount', label: 'Summa', concept: 'OperationellaLeasingavtalLeasetagareFramtidaMinimileaseavgifter', amount: 480_000, sum: true },
      ],
      comment: 'Bolaget hyr sina lokaler.',
      commentConcept: 'NotOperationellaLeasingavtalLeasetagareKommentar',
    })
    expect(plain(e.content)).toBe(
      [
        'Framtida minimileaseavgifter för icke uppsägningsbara leasingavtal förfaller till betalning enligt följande:',
        '  Inom ett år: 120 000 kr',
        '  Senare än ett år men inom fem år: 360 000 kr',
        '  Senare än fem år: 0 kr',
        '  Summa: 480 000 kr',
        '',
        'Bolaget hyr sina lokaler.',
      ].join('\n'),
    )
  })

  it('puts the year\'s kostnadsförda leasingavgifter first when they are stated', () => {
    const e = operational({
      applies: true,
      amounts: { kostnadsforda: 95_000, inom_ett_ar: 100_000, mellan_ett_och_fem_ar: 50_000, senare_an_fem_ar: 0 },
    })
    expect(e.figures?.rows[0]).toEqual({
      kind: 'amount',
      label: 'Räkenskapsårets kostnadsförda leasingavgifter',
      concept: 'OperationellaLeasingavtalLeasetagareKostnadsfordaLeasingavgifter',
      amount: 95_000,
    })
    expect(e.figures?.comment).toBeNull()
  })
})

describe('the note on finansiella leasingavtal (K3 20.12 a, a större företag\'s)', () => {
  it('is not asked without a capitalised lease in the register', () => {
    expect(finance(null).status).toBe('not_applicable')
  })

  it('is a mindre företag\'s choice: unanswered, it prints nothing', () => {
    const e = finance(booked)
    expect(e.status).toBe('met')
    expect(e.content).toBeNull()
    expect(e.applicability).toBe('ask')
    expect(editableDisclosures([e]).map((listed) => listed.id)).toEqual([FINANCE])
    expect(K3_EDITOR_CODES.has('AR-K3-NOTE-FINANCE-LEASES')).toBe(true)
  })

  it('prints the register\'s carrying amounts per balance sheet post, tagged where the element list has a concept', () => {
    const e = finance(booked, { applies: true })
    expect(e.status).toBe('met')
    expect(e.figures).toEqual({
      rows: [
        { kind: 'heading', label: 'Redovisat värde per balansdagen för tillgångar som leasas enligt finansiella leasingavtal:' },
        {
          kind: 'amount',
          label: 'Maskiner och andra tekniska anläggningar',
          concept: 'FinansiellaLeasingavtalLeasetagareMaskinerAndraTekniskaAnlaggningar',
          amount: 66_316.05,
        },
        { kind: 'amount', label: 'Övriga leasade tillgångar', concept: null, amount: 12_000 },
      ],
      comment: null,
      commentConcept: null,
    })
    expect(plain(e.content)).toBe(
      [
        'Redovisat värde per balansdagen för tillgångar som leasas enligt finansiella leasingavtal:',
        '  Maskiner och andra tekniska anläggningar: 66 316 kr',
        '  Övriga leasade tillgångar: 12 000 kr',
      ].join('\n'),
    )
  })

  it('blocks a note the company gives while the register has not booked the year', () => {
    const e = finance({ ...booked, yearsBooked: false }, { applies: true })
    expect(e.status).toBe('missing')
    expect(e.message).toMatch(/Bokför åren i leasingregistret/)
    expect(finance({ ...booked, yearsBooked: false }).status).toBe('met')
  })
})

describe('the principle on leasing in note 1 (K3 8.3 andra stycket, 20.5, 20.29)', () => {
  const PRINCIPLE = 'pr.leasing'
  const BOOKS = 'pr.leasing_bokforing'
  const NONE = { capitalised: false, outsideRegister: [], capitalisationChosen: false }
  const CHOSEN = { ...NONE, capitalisationChosen: true }
  const evaluate = (id: string, leasedAssets: DisclosureFacts['leasedAssets'], answers: Record<string, DisclosureAnswer> = {}) =>
    evaluateRequirement(requirement(id), ctx({ facts: facts({ leasedAssets }), answers }))

  it('asks whether the company has leasingavtal when neither the books nor the register hold a leased asset, and blocks until answered', () => {
    const e = evaluate(PRINCIPLE, NONE)
    expect(e.applicability).toBe('ask')
    expect(e.status).toBe('missing')
    expect(e.hint).toMatch(/konto 1217 och 1227/)
    expect(e.hint).toMatch(/K3 punkt 20\.29/)
    expect(disclosureIssues([e]).map((issue) => issue.code)).toEqual(['AR-K3-PRINCIPLES-LEASING'])
    expect(K3_EDITOR_CODES.has('AR-K3-PRINCIPLES-LEASING')).toBe(true)
    expect(editableDisclosures([e]).map((editable) => editable.id)).toEqual([PRINCIPLE])
    // Not read from the books: asked all the same, without the hint on them.
    expect(evaluate(PRINCIPLE, undefined)).toMatchObject({ applicability: 'ask', status: 'missing', hint: null })
  })

  it('states the relief of K3 20.29 only when the company says it has leasingavtal, and nothing when it has none', () => {
    expect(evaluate(PRINCIPLE, NONE, { [PRINCIPLE]: { applies: true } })).toMatchObject({
      status: 'met',
      concept: 'RedovisningsprinciperLeasing',
      content: RELIEF_LEASING_PRINCIPLE,
    })
    expect(evaluate(PRINCIPLE, NONE, { [PRINCIPLE]: { applies: false } })).toMatchObject({ status: 'met', content: null })
  })

  it('never states the relief for a company that chose capitalisation: its leasingavtal in a year without a finansiellt one are operationella', () => {
    const asked = evaluate(PRINCIPLE, CHOSEN)
    expect(asked).toMatchObject({ applicability: 'ask', status: 'missing' })
    expect(asked.hint).toMatch(/K3 punkt 20\.13/)
    expect(asked.hint).not.toMatch(/20\.29/)
    expect(evaluate(PRINCIPLE, CHOSEN, { [PRINCIPLE]: { applies: true } })).toMatchObject({
      status: 'met',
      content: OPERATIONAL_LEASES_PRINCIPLE,
    })
    expect(evaluate(PRINCIPLE, CHOSEN, { [PRINCIPLE]: { applies: false } }).content).toBeNull()
  })

  it('states the capitalised leases when the books or the register hold one, asking nothing', () => {
    const held = { ...NONE, capitalised: true }
    const e = evaluate(PRINCIPLE, held, { [PRINCIPLE]: { applies: false } })
    expect(e).toMatchObject({ applicability: 'applies', status: 'met', content: CAPITALISED_LEASING_PRINCIPLE })
    expect(editableDisclosures([e])).toEqual([])
    expect(evaluate(PRINCIPLE, { ...held, capitalisationChosen: true }).content).toBe(CAPITALISED_LEASING_PRINCIPLE)
    expect(evaluate(BOOKS, held).status).toBe('not_applicable')
  })

  it('states the policy without leased assets in the balance sheet when the only lease ended before the balansdag', () => {
    const ended = { ...NONE, capitalised: true, onBalansdag: false }
    expect(evaluate(PRINCIPLE, ended).content).toBe(CAPITALISED_LEASING_POLICY)
    expect(CAPITALISED_LEASING_POLICY).not.toMatch(/Balansräkningen innehåller/)
    expect(evaluate(PRINCIPLE, { ...ended, onBalansdag: true }).content).toBe(CAPITALISED_LEASING_PRINCIPLE)
  })

  it('has the company confirm leased assets the register did not book, and never states the relief beside them', () => {
    const outside = { capitalised: true, outsideRegister: [{ account: '1227', amount: 180_000 }], capitalisationChosen: false }
    const principle = evaluate(PRINCIPLE, outside, { [PRINCIPLE]: { applies: true } })
    expect(principle.content).toBe(CAPITALISED_LEASING_PRINCIPLE)
    const unconfirmed = evaluate(BOOKS, outside)
    expect(unconfirmed).toMatchObject({ applicability: 'applies', status: 'missing', producer: 'confirmed', concept: null })
    expect(plain(unconfirmed.hint)).toContain('(konto 1227 180 000 kr)')
    expect(disclosureIssues([unconfirmed]).map((issue) => issue.code)).toEqual(['AR-K3-PRINCIPLES-LEASING-BOOKS'])
    expect(K3_EDITOR_CODES.has('AR-K3-PRINCIPLES-LEASING-BOOKS')).toBe(true)
    // Confirmed, it prints nothing of its own: note 1 already says it.
    expect(evaluate(BOOKS, outside, { [BOOKS]: { confirmed: true } })).toMatchObject({ status: 'met', content: null })
  })

  it('applies to every size class: the principle is not a större företag\'s disclosure', () => {
    for (const size of ['smaller', 'larger'] as const) {
      expect(requirementsFor('k3', size).map((r) => r.id)).toEqual(expect.arrayContaining([PRINCIPLE, BOOKS]))
    }
    expect(requirementsFor('k2', 'smaller').map((r) => r.id)).not.toContain(PRINCIPLE)
  })

  it('words the relief on its basis in K3 20.29 and the capitalised leases on what the balance sheet holds', () => {
    expect(RELIEF_LEASING_PRINCIPLE).toContain('operationella leasingavtal')
    expect(RELIEF_LEASING_PRINCIPLE).toContain('kostnadsförs linjärt')
    // The relief is a juridisk person's (K3 20.29), and the text says so.
    expect(RELIEF_LEASING_PRINCIPLE).toContain('juridisk person')
    expect(RELIEF_LEASING_PRINCIPLE).toContain('K3 punkt 20.29')
    // Nothing on group obligations: the document has a note on koncernförhållanden of its own.
    expect(RELIEF_LEASING_PRINCIPLE).not.toMatch(/koncernredovisning upprättas inte/)
    expect(CAPITALISED_LEASING_PRINCIPLE).not.toMatch(/Samtliga leasingavtal|20\.29/)
    expect(CAPITALISED_LEASING_PRINCIPLE).toContain('leasade tillgångar')
    // Operationella leasingavtal only: the capitalised text's own first sentence, no relief and no leased assets.
    expect(CAPITALISED_LEASING_PRINCIPLE.startsWith(OPERATIONAL_LEASES_PRINCIPLE)).toBe(true)
    expect(OPERATIONAL_LEASES_PRINCIPLE).not.toMatch(/20\.29|leasade tillgångar/)
  })
})

describe('financeLeaseFact', () => {
  const lease = (asset_account: string, carrying: number) => ({ row: { asset_account }, carrying })
  const posts = {
    of: (account: string) =>
      account.startsWith('121') ? 'MaskinerAndraTekniskaAnlaggningar' : account.startsWith('122') ? 'InventarierVerktygInstallationer' : account === '1110' ? 'ByggnaderMark' : null,
    label: (post: string) => `Post ${post}`,
    order: ['ByggnaderMark', 'MaskinerAndraTekniskaAnlaggningar'],
  }

  it('sums the carrying amounts per post, in the balance sheet\'s order, an unknown post after the known and none last', () => {
    expect(
      financeLeaseFact(
        [lease('9999', 5), lease('1227', 1000.1), lease('1217', 300.2), lease('1110', 50), lease('1218', 0.1)],
        true,
        posts,
      ),
    ).toEqual({
      yearsBooked: true,
      posts: [
        { post: 'ByggnaderMark', label: 'Post ByggnaderMark', amount: 50 },
        { post: 'MaskinerAndraTekniskaAnlaggningar', label: 'Post MaskinerAndraTekniskaAnlaggningar', amount: 300.3 },
        { post: 'InventarierVerktygInstallationer', label: 'Post InventarierVerktygInstallationer', amount: 1000.1 },
        { post: null, label: 'Övriga leasade tillgångar', amount: 5 },
      ],
    })
  })

  it('is null without a capitalised lease', () => {
    expect(financeLeaseFact([], true, posts)).toBeNull()
  })
})

describe('normalizeDisclosureAnswers with amounts', () => {
  it('keeps the finite amounts a requirement asks for, and no others', () => {
    expect(
      normalizeDisclosureAnswers({
        [OPERATIONAL]: { applies: true, amounts: { inom_ett_ar: 1200, okand: 5, senare_an_fem_ar: '7', mellan_ett_och_fem_ar: Number.NaN } },
        'not.handelser_efter_balansdagen': { applies: true, text: 'Text', amounts: { inom_ett_ar: 1 } },
        [FINANCE]: { applies: true, amounts: 'none' },
      }),
    ).toEqual({
      [OPERATIONAL]: { applies: true, amounts: { inom_ett_ar: 1200 } },
      'not.handelser_efter_balansdagen': { applies: true, text: 'Text' },
      [FINANCE]: { applies: true },
    })
  })
})
