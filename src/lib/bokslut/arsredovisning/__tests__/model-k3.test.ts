/**
 * The K3 steps of the canonical model that need the size class: the
 * first-K3-year status, the disclosure matrix applied to the document, and
 * the kassaflödesanalys a mindre företag chooses to include or leave out.
 */
import { describe, expect, it } from 'vitest'
import { cashFlowKronor } from '@/lib/bokslut/ixbrl/k3-cash-flow-kronor'
import { cashFlowYear, makeFullCashFlowStatement } from '@/lib/bokslut/ixbrl/__tests__/cash-flow-fixtures'
import { keyRatioDefinitions } from '../k3-key-ratios'
import { applyCashFlowOmission, applyK3Disclosures } from '../model'
import { k3FirstYearStatus, k3PreviousYear } from '../k3-first-year'
import type { buildArsredovisningData, K3BuildContext } from '../build-data'
import { emptyAnnualReportProfile, type AnnualReportEligibilityResult } from '../compliance-types'
import type { DisclosureFacts } from '../disclosures'

type Report = Awaited<ReturnType<typeof buildArsredovisningData>>

const eligibility = (size: AnnualReportEligibilityResult['size_classification']): AnnualReportEligibilityResult => ({
  k2_eligible: false,
  digital_filing_eligible: false,
  size_classification: size,
  k2_relief_rule: 'eligible',
  issues: [],
  digital_issues: [],
})

const profile = {
  ...emptyAnnualReportProfile('company-1', 'period-1'),
  is_public_limited_company: false,
  securities_traded_on_regulated_market: false,
}

const facts: Omit<DisclosureFacts, 'publicCompany'> = {
  goodwill: 0,
  capitalizedDevelopment: 0,
  inventory: 25000,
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
}

const previousYear = { fiscal_period_id: 'fp-2025', framework: 'k3' as const, source: 'election' as const, reliable: true }

function report(entityType = 'aktiebolag'): Report {
  return {
    accounting_framework: 'k3',
    company: { entity_type: entityType },
    forvaltningsberattelse: { description: 'Konsultverksamhet.' },
    noter: [
      { number: 1, title: 'Redovisnings- och värderingsprinciper', body: 'Årsredovisningen är upprättad enligt K3.', key: 'redovisningsprinciper' },
      { number: 2, title: 'Medelantal anställda', body: '2' },
    ],
    disclosures: { omit_kassaflodesanalys: false, kassaflodesanalys_omission_confirmed: false },
    kassaflodesanalys: { rows: [] },
    warnings: [],
  } as unknown as Report
}

describe('k3FirstYearStatus', () => {
  it('trusts a reliable record of the previous year over the profile', () => {
    expect(k3FirstYearStatus({ previousYear, hasPreviousPeriod: true, profileAnswer: 'k2' })).toBe('not_first')
    expect(
      k3FirstYearStatus({ previousYear: { ...previousYear, framework: 'k2' }, hasPreviousPeriod: true, profileAnswer: 'k3' }),
    ).toBe('after_k2')
  })

  it('asks the profile when the record is only the company default', () => {
    const unreliable = { ...previousYear, source: 'company_default' as const, reliable: false }
    expect(k3FirstYearStatus({ previousYear: unreliable, hasPreviousPeriod: true, profileAnswer: null })).toBe('unknown')
    expect(k3FirstYearStatus({ previousYear: unreliable, hasPreviousPeriod: true, profileAnswer: 'k3' })).toBe('not_first')
    expect(k3FirstYearStatus({ previousYear: unreliable, hasPreviousPeriod: true, profileAnswer: 'k2' })).toBe('after_k2')
  })

  it('takes "no previous report" only when Accounted holds no previous year', () => {
    const none = { fiscal_period_id: null, framework: null, source: null, reliable: false }
    expect(k3FirstYearStatus({ previousYear: none, hasPreviousPeriod: false, profileAnswer: 'none' })).toBe('new_company')
    const unreliable = { ...previousYear, source: 'company_default' as const, reliable: false }
    expect(k3FirstYearStatus({ previousYear: unreliable, hasPreviousPeriod: true, profileAnswer: 'none' })).toBe('unknown')
  })
})

describe('k3PreviousYear', () => {
  it('names the recorded framework only when the record of the previous year can be relied on', () => {
    expect(k3PreviousYear(previousYear, true)).toEqual({ held: true, recorded_framework: 'k3', figures_gap: null })
    expect(k3PreviousYear({ ...previousYear, framework: 'k2' }, false)).toEqual({
      held: true,
      recorded_framework: 'k2',
      figures_gap: null,
    })
    const unreliable = { ...previousYear, source: 'company_default' as const, reliable: false }
    expect(k3PreviousYear(unreliable, true)).toEqual({ held: true, recorded_framework: null, figures_gap: null })
  })

  it('holds a previous year when either the record or the comparison year shows one', () => {
    const none = { fiscal_period_id: null, framework: null, source: null, reliable: false }
    expect(k3PreviousYear(none, false)).toEqual({ held: false, recorded_framework: null, figures_gap: null })
    expect(k3PreviousYear(none, true)).toEqual({ held: true, recorded_framework: null, figures_gap: null })
  })

  it('says why a held previous year gives no figures of its own, as the build found it', () => {
    for (const gap of ['empty', 'opening_balances', 'unreadable'] as const) {
      expect(k3PreviousYear(previousYear, true, gap).figures_gap).toBe(gap)
    }
  })

  it('decides the first-year status the same way: the record, else the answer, and "none" only without a held year', () => {
    const unreliable = { ...previousYear, source: 'company_default' as const, reliable: false }
    for (const record of [previousYear, { ...previousYear, framework: 'k2' as const }, unreliable]) {
      for (const hasPreviousPeriod of [true, false]) {
        const { recorded_framework: recorded, held } = k3PreviousYear(record, hasPreviousPeriod)
        for (const profileAnswer of ['k3', 'k2', 'none', null] as const) {
          const status = k3FirstYearStatus({ previousYear: record, hasPreviousPeriod, profileAnswer })
          if (recorded) expect(status).toBe(recorded === 'k3' ? 'not_first' : 'after_k2')
          else if (profileAnswer === 'none') expect(status).toBe(held ? 'unknown' : 'new_company')
        }
      }
    }
  })
})

describe('applyK3Disclosures', () => {
  const deferredTax = { balanceSheet: { liability: 0, asset: 0 }, basis: 'inputs' as const, computed: 0, access: { lockedThrough: null, year: null }, withoutTaxPlan: [], laterTaxPlan: [] }
  const context = (answers: K3BuildContext['answers']): K3BuildContext => ({ facts, answers, previousYear, deferredTax })

  it('prints the answers where they belong and renumbers the notes', () => {
    const value = report()
    const evaluations = applyK3Disclosures(
      value,
      context({
        'pr.varulager': { choice: 'fifo' },
        'fb.externa_faktorer': { applies: true, text: 'Höjda räntor har ökat räntekostnaderna.' },
        'not.avvikelser': { applies: true, choice: 'grundlaggande_princip', text: 'Skälen för avvikelsen.' },
        'not.handelser_efter_balansdagen': { applies: false },
      }),
      eligibility('smaller'),
      profile,
      'not_first',
    )
    expect(value.k3_disclosures).toBe(evaluations)
    expect(value.k3_first_year).toBe('not_first')
    // Steg 1 reads it to show the recorded framework instead of asking for it.
    expect(value.k3_previous_year).toEqual({ held: true, recorded_framework: 'k3', figures_gap: null })
    expect(value.k3_forvaltningsberattelse).toEqual([
      {
        concept: 'ViktigaExternaFaktorerPaverkatForetagetStallningResultat',
        heading: 'Viktiga externa faktorer',
        text: 'Höjda räntor har ökat räntekostnaderna.',
      },
    ])
    expect(value.noter[0].body).toMatch(/^Årsredovisningen är upprättad enligt K3\.\n\nVarulager: /)
    expect(value.noter.map((note) => [note.number, note.title])).toEqual([
      [1, 'Redovisnings- och värderingsprinciper'],
      [2, 'Avvikelser från redovisningsprinciper'],
      [3, 'Medelantal anställda'],
      [4, 'Väsentliga händelser efter balansdagen'],
    ])
    expect(value.noter[3].body).toBe('Inga väsentliga händelser har inträffat efter räkenskapsårets slut.')
  })

  it('slots the matrix\'s notes where their post or subject belongs, not last (ÅRL 5 kap. 3 §, K3 8.2)', () => {
    const value = report()
    // The builder's notes, in the order it writes them.
    value.noter = [
      { number: 1, title: 'Redovisnings- och värderingsprinciper', body: 'Årsredovisningen är upprättad enligt K3.', key: 'redovisningsprinciper' },
      { number: 2, title: 'Aktiekapital', body: 'Aktiekapital: 25 000 kr.' },
      { number: 3, title: 'Medelantal anställda', body: '2' },
      { number: 4, title: 'Långfristiga skulder', body: 'Inga.' },
      { number: 5, title: 'Eventualförpliktelser', body: 'Inga.' },
      { number: 6, title: 'Ställda säkerheter', body: 'Inga.' },
      { number: 7, title: 'Koncernförhållanden', body: 'Moderföretag: Moderbolaget AB.' },
    ]
    applyK3Disclosures(
      value,
      context({
        'pr.varulager': { choice: 'fifo' },
        'not.rattelse': { applies: true, text: 'Ett fel har rättats.' },
        'not.jamforelsetal': { applies: true, text: 'Jämförelsebeloppet har anpassats.' },
        'not.exceptionella_poster': { applies: true, text: 'En försäkringsersättning.' },
        'not.lan_ledande': { applies: true, text: 'Lån till verkställande direktören.' },
        'not.koncernataganden': { applies: true, text: 'Borgen för ett dotterföretag.' },
        'not.arrangemang': { applies: true, text: 'Ett avtal om leverans.' },
        'not.handelser_efter_balansdagen': { applies: false },
      }),
      eligibility('smaller'),
      profile,
      'not_first',
    )
    expect(value.noter.map((note) => [note.number, note.title])).toEqual([
      [1, 'Redovisnings- och värderingsprinciper'],
      [2, 'Jämförelsetal'],
      [3, 'Medelantal anställda'],
      [4, 'Exceptionella intäkter och kostnader'],
      [5, 'Lån till ledande befattningshavare'],
      [6, 'Aktiekapital'],
      [7, 'Långfristiga skulder'],
      [8, 'Ställda säkerheter'],
      [9, 'Eventualförpliktelser'],
      [10, 'Åtaganden till förmån för koncernföretag m.fl.'],
      [11, 'Koncernförhållanden'],
      [12, 'Väsentliga händelser efter balansdagen'],
      [13, 'Ekonomiska arrangemang som inte redovisas i balansräkningen'],
      [14, 'Rättelse av fel'],
    ])
    expect(value.noter.find((note) => note.title === 'Rättelse av fel')?.body).toBe('Ett fel har rättats.')
  })

  it('prints the note on the first K3 year after K2 where the element list has it: after the jämförelsetal, before the avskrivningar', () => {
    const value = report()
    value.noter = [
      { number: 1, title: 'Redovisnings- och värderingsprinciper', body: 'Årsredovisningen är upprättad enligt K3.', key: 'redovisningsprinciper' },
      { number: 2, title: 'Avskrivningar', body: 'Byggnader skrivs av på 50 år.' },
      { number: 3, title: 'Medelantal anställda', body: '2' },
    ]
    const transition = {
      this_year: true,
      earlier: false,
      year_name: null,
      committed: true,
      journal_entry_id: 'je-k3',
      voucher_date: '2026-01-01',
      transition_date: '2026-01-01',
      deferred_tax_relief: false,
      relief_rules: [],
      changed_principles: 'Byggnader skrivs av per komponent.',
    }
    applyK3Disclosures(
      value,
      {
        facts: { ...facts, transition },
        answers: {
          'pr.varulager': { choice: 'fifo' },
          'not.jamforelsetal': { applies: true, text: 'Jämförelsebeloppet har anpassats.' },
        },
        previousYear: { ...previousYear, framework: 'k2' },
        deferredTax,
      },
      eligibility('smaller'),
      profile,
      'after_k2',
    )
    expect(value.noter.map((note) => [note.number, note.title])).toEqual([
      [1, 'Redovisnings- och värderingsprinciper'],
      [2, 'Jämförelsetal'],
      [3, 'Första gången K3 tillämpas'],
      [4, 'Avskrivningar'],
      [5, 'Medelantal anställda'],
    ])
    expect(value.noter[2].concept).toBe('RedovisningsprinciperUpplysningForstaTillampningK3')
  })

  it('prints a voluntary note on leasing only when the company gives it, as a note of figures in K3\'s order', () => {
    const financeLeases = {
      yearsBooked: true,
      posts: [{ post: 'InventarierVerktygInstallationer', label: 'Inventarier, verktyg och installationer', amount: 66_316.05 }],
    }
    const apply = (answers: K3BuildContext['answers']) => {
      const value = report()
      applyK3Disclosures(
        value,
        { ...context({ 'pr.varulager': { choice: 'fifo' }, 'not.handelser_efter_balansdagen': { applies: false }, ...answers }), facts: { ...facts, financeLeases } },
        eligibility('smaller'),
        profile,
        'not_first',
      )
      return value
    }
    const titles = (value: Report) => value.noter.map((note) => note.title)
    expect(titles(apply({}))).not.toContain('Operationella leasingavtal')
    expect(titles(apply({}))).not.toContain('Finansiella leasingavtal')

    const given = apply({
      'not.operationella_leasingavtal': {
        applies: true,
        amounts: { inom_ett_ar: 100_000, mellan_ett_och_fem_ar: 250_000, senare_an_fem_ar: 0 },
      },
      'not.finansiella_leasingavtal': { applies: true },
    })
    expect(given.noter.map((note) => [note.number, note.title])).toEqual([
      [1, 'Redovisnings- och värderingsprinciper'],
      [2, 'Operationella leasingavtal'],
      [3, 'Medelantal anställda'],
      [4, 'Finansiella leasingavtal'],
      [5, 'Väsentliga händelser efter balansdagen'],
    ])
    const operational = given.noter[1]
    expect(operational.concept).toBe('NotOperationellaLeasingavtalLeasetagare')
    expect(operational.figures?.rows.at(-1)).toEqual({
      kind: 'amount',
      label: 'Summa',
      concept: 'OperationellaLeasingavtalLeasetagareFramtidaMinimileaseavgifter',
      amount: 350_000,
      sum: true,
    })
    expect(given.noter[3].figures?.rows[1]).toEqual({
      kind: 'amount',
      label: 'Inventarier, verktyg och installationer',
      concept: 'FinansiellaLeasingavtalLeasetagareInventarierVerktygInstallationer',
      amount: 66_316.05,
    })
  })

  it('carries each principle and note with its taxonomy concept, the text unchanged', () => {
    const value = report()
    value.noter[0].conceptTexts = [{ concept: 'RedovisningsVarderingsprinciper', text: 'Årsredovisningen är upprättad enligt K3.' }]
    applyK3Disclosures(
      value,
      context({
        'pr.varulager': { choice: 'fifo' },
        'not.avvikelser': { applies: true, choice: 'grundlaggande_princip', text: 'Skälen för avvikelsen.' },
        'not.handelser_efter_balansdagen': { applies: false },
      }),
      eligibility('smaller'),
      profile,
      'not_first',
    )
    const [principles, avvikelser, medelantal, handelser] = value.noter
    expect(principles.conceptTexts).toEqual([
      { concept: 'RedovisningsVarderingsprinciper', text: 'Årsredovisningen är upprättad enligt K3.' },
      { concept: 'RedovisningsprinciperVarulager', text: expect.stringMatching(/^Varulager: Varulagret värderas/) },
      // The flerårsöversikt's key ratios defined, last (k3-key-ratios.ts).
      { concept: 'Nyckeltalsdefinitioner', text: keyRatioDefinitions() },
    ])
    expect(principles.body).toBe(
      `Årsredovisningen är upprättad enligt K3.\n\n${principles.conceptTexts?.[1].text}\n\n${keyRatioDefinitions()}`,
    )
    expect(avvikelser.concept).toBe('RedovisningsprinciperAvvikelserGrundlaggandePrinciper')
    expect(avvikelser.body).toBe('Skälen för avvikelsen.')
    expect(medelantal.concept).toBeUndefined()
    expect(handelser.concept).toBe('NotVasentligaHandelserRakenskapsaretsSlut')
  })

  it('prints a deviation from a grundläggande princip with its concept, and no note for one from allmänna råd', () => {
    const deviation = (choice: string | undefined) => {
      const value = report()
      const evaluations = applyK3Disclosures(
        value,
        context({
          'pr.varulager': { choice: 'fifo' },
          'not.avvikelser': { applies: true, ...(choice ? { choice } : {}), text: 'Skälen för avvikelsen.' },
        }),
        eligibility('smaller'),
        profile,
        'not_first',
      )
      return {
        evaluation: evaluations.find((e) => e.id === 'not.avvikelser'),
        note: value.noter.find((note) => note.title === 'Avvikelser från redovisningsprinciper'),
      }
    }
    // ÅRL 5 kap. 5 §: a deviation from a grundläggande princip (ÅRL 2 kap. 4 § andra stycket).
    const principle = deviation('grundlaggande_princip')
    expect(principle.note?.concept).toBe('RedovisningsprinciperAvvikelserGrundlaggandePrinciper')
    expect(principle.note?.body).toBe('Skälen för avvikelsen.')
    // K3 punkt 1.4 and 1.6: a deviation from allmänna råd stops the document and prints nothing.
    const fromGuidance = deviation('allmant_rad')
    expect(fromGuidance.evaluation?.status).toBe('unsupported')
    expect(fromGuidance.note).toBeUndefined()
    // Without the choice nothing says which deviation the text is: the note waits for it.
    const unsaid = deviation(undefined)
    expect(unsaid.evaluation?.status).toBe('missing')
    expect(unsaid.note).toBeUndefined()
  })

  it('takes a note 1 the user rewrote as one part of the general principles concept', () => {
    const value = report()
    // The builder's parts no longer make the body: the user's own text replaced it.
    value.noter[0].conceptTexts = [{ concept: 'RedovisningsprinciperIntakter', text: 'Intäktsredovisning: den genererade texten.' }]
    applyK3Disclosures(value, context({ 'pr.varulager': { choice: 'fifo' } }), eligibility('smaller'), profile, 'not_first')
    const principles = value.noter[0]
    expect(principles.conceptTexts).toEqual([
      { concept: 'RedovisningsVarderingsprinciper', text: 'Årsredovisningen är upprättad enligt K3.' },
      { concept: 'RedovisningsprinciperVarulager', text: expect.stringMatching(/^Varulager: /) },
      { concept: 'Nyckeltalsdefinitioner', text: keyRatioDefinitions() },
    ])
    expect(principles.body).toMatch(/^Årsredovisningen är upprättad enligt K3\.\n\nVarulager: /)
  })

  it('prints the kassaflödesanalys principle first among the principle paragraphs, when the document keeps the statement', () => {
    const value = report()
    const statement = makeFullCashFlowStatement()
    value.kassaflodesanalys = { period_start: '2025-01-01', period_end: '2025-12-31', statement, kronor: cashFlowKronor(statement) }
    applyK3Disclosures(value, context({ 'pr.varulager': { choice: 'fifo' } }), eligibility('smaller'), profile, 'not_first')
    const paragraphs = value.noter[0].body.split('\n\n')
    expect(paragraphs[0]).toBe('Årsredovisningen är upprättad enligt K3.')
    // K3 7.4 a-c and 7.8: the method, what a cash flow is, what likvida medel are.
    expect(paragraphs[1]).toBe(
      'Kassaflödesanalys: Kassaflödesanalysen är upprättad enligt indirekt metod. Det redovisade kassaflödet omfattar endast transaktioner som medfört in- eller utbetalningar. ' +
        'Som likvida medel redovisas kassamedel, disponibla tillgodohavanden hos banker och andra kreditinstitut samt kortfristiga, likvida placeringar som lätt kan omvandlas till ett känt belopp och som är utsatta för en obetydlig risk för värdefluktuationer.',
    )
    expect(paragraphs[2]).toMatch(/^Varulager: /)
    // Tagged with the taxonomy's concept for it, as Bolagsverket's K3 example 1 does.
    expect(value.noter[0].conceptTexts?.[1]).toEqual({ concept: 'RedovisningsprinciperKassaflodesanalys', text: paragraphs[1] })
  })

  it('names the koncernkonto in the principle when the statement counts one (K3 7.4 second paragraph)', () => {
    const value = report()
    const current = cashFlowYear({
      start: '2026-01-01',
      end: '2026-12-31',
      ib: 185_000,
      koncernkonto: { ib: 0, ub: 40_000 },
      lines: { rorelseresultat: 40_000 },
    })
    const statement = { method: 'indirect' as const, current, previous: null, previous_status: 'no_previous_period' as const }
    value.kassaflodesanalys = { period_start: '2026-01-01', period_end: '2026-12-31', statement, kronor: cashFlowKronor(statement) }
    applyK3Disclosures(value, context({}), eligibility('smaller'), profile, 'not_first')
    const cashFlow = value.noter[0].body.split('\n\n').find((paragraph) => paragraph.startsWith('Kassaflödesanalys:'))
    expect(cashFlow).toMatch(/ Bolagets andel av medel på koncernkonto redovisas som likvida medel\.$/)
  })

  it('adds no principle for a statement left out', () => {
    const value = report()
    delete value.kassaflodesanalys
    applyK3Disclosures(value, context({}), eligibility('smaller'), profile, 'not_first')
    expect(value.noter[0].body).toBe(`Årsredovisningen är upprättad enligt K3.\n\n${keyRatioDefinitions()}`)
  })

  it('evaluates the större list for a större företag and leaves open questions open', () => {
    const value = report()
    const evaluations = applyK3Disclosures(value, context({}), eligibility('larger'), profile, 'not_first')
    expect(evaluations.find((e) => e.id === 'not.narstaende_publikt')).toBeUndefined()
    expect(evaluations.find((e) => e.id === 'not.handelser_efter_balansdagen')?.status).toBe('missing')
    expect(value.noter).toHaveLength(2)
  })
})

describe('applyCashFlowOmission for K3', () => {
  const metrics = {
    current: { employees: 2, balance_sheet_total: 1_000_000, net_revenue: 2_000_000 },
    previous: { employees: 2, balance_sheet_total: 1_000_000, net_revenue: 2_000_000 },
  }

  // ÅRL 2 kap. 1 §: voluntary for a mindre företag, which chooses; K3 7.1:
  // one it gives follows K3 kapitel 7.
  it('keeps the kassaflödesanalys in a mindre företag document unless the company chooses to leave it out', () => {
    const value = report()
    applyCashFlowOmission(value, eligibility('smaller'), metrics, profile)
    expect(value.kassaflodesanalys).toBeDefined()
    expect(value.kassaflodesanalys_omission).toEqual({ rule: 'allowed', requested: false, confirmed: false, omitted: false })
  })

  it('leaves it out of a mindre företag document that chooses so', () => {
    const value = report()
    value.disclosures.omit_kassaflodesanalys = true
    applyCashFlowOmission(value, eligibility('smaller'), metrics, profile)
    expect(value.kassaflodesanalys).toBeUndefined()
    expect(value.kassaflodesanalys_omission).toMatchObject({ rule: 'allowed', requested: true, omitted: true })
  })

  it('always keeps it for a form that must have one (a bostadsrättsförening, ÅRL 2 kap. 1 §)', () => {
    const value = report('bostadsrattsforening')
    applyCashFlowOmission(value, eligibility('smaller'), metrics, profile)
    expect(value.kassaflodesanalys).toBeDefined()
    expect(value.kassaflodesanalys_omission).toMatchObject({ rule: 'forbidden', omitted: false, required_by_form: true })
  })

  it('does not honour a request to leave it out of a bostadsrättsförening document', () => {
    const value = report('bostadsrattsforening')
    value.disclosures.omit_kassaflodesanalys = true
    value.disclosures.kassaflodesanalys_omission_confirmed = true
    applyCashFlowOmission(value, eligibility('smaller'), metrics, profile)
    expect(value.kassaflodesanalys).toBeDefined()
    expect(value.kassaflodesanalys_omission).toMatchObject({ rule: 'forbidden', requested: true, omitted: false })
  })

  it('keeps it for a större företag', () => {
    const value = report()
    value.disclosures.omit_kassaflodesanalys = true
    applyCashFlowOmission(value, eligibility('larger'), metrics, profile)
    expect(value.kassaflodesanalys).toBeDefined()
    expect(value.kassaflodesanalys_omission).toMatchObject({ rule: 'forbidden', requested: true, omitted: false })
  })
})
