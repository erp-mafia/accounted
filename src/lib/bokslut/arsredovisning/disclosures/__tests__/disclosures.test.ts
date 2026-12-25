import { describe, expect, it } from 'vitest'
import {
  DISCLOSURE_REQUIREMENTS,
  K2_EDITOR_CODES,
  K2_REQUIREMENTS,
  K3_EDITOR_CODES,
  collectDisclosureFacts,
  disclosureIssues,
  evaluateDisclosures,
  evaluateK2Disclosures,
  evaluateRequirement,
  normalizeDisclosureAnswers,
  requirementsFor,
  temporaryDifferenceSignals,
  type DisclosureAnswer,
  type DisclosureContext,
  type DisclosureFacts,
} from '..'
import { editableDisclosures } from '../editor-model'
import type { K3TransitionForYear } from '@/lib/bokslut/k3-transition/transition-service'
import type { EquitySpecification } from '../../equity-specification'
import type { ContractRevenueFacts } from '../facts'
import { keyRatioDefinitions } from '../../k3-key-ratios'
import { PUBLIC_GRANT_ACCOUNT_RANGE } from '@/lib/bookkeeping/bas-data/forening-gift-and-grant-accounts'
import {
  computeContractRevenue,
  DEFAULT_CONTRACT_REVENUE_ACCOUNTS,
  type ContractInput,
  type ContractRevenueMethod,
} from '@/lib/bokslut/pagaende-arbeten/calculator'
import { contractRevenueDisclosures } from '@/lib/bokslut/pagaende-arbeten/disclosures'
import { isReceivedDividendAccount } from '@/lib/reports/kassaflodesanalys-statement'
import { addActivity, buildTrialBalanceRows, type AccountSums } from '@/lib/reports/trial-balance'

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
  return {
    framework: 'k3',
    size: 'smaller',
    facts: facts(),
    answers: {},
    firstYear: 'not_first',
    ...overrides,
  }
}

const requirement = (id: string) => {
  const found = DISCLOSURE_REQUIREMENTS.find((r) => r.id === id)
  if (!found) throw new Error(`no requirement ${id}`)
  return found
}

/** The pågående arbeten register's facts, with nothing unusual unless given. */
const registerFacts = (overrides: Partial<ContractRevenueFacts> = {}): ContractRevenueFacts => ({
  method: 'successiv',
  fixedPrice: true,
  runningAccount: false,
  completionMethods: [],
  unreliableOutcome: false,
  lossProvision: false,
  ...overrides,
})

describe('the K3 disclosure matrix', () => {
  it('has unique ids, a code and a source on every requirement', () => {
    const ids = DISCLOSURE_REQUIREMENTS.map((r) => r.id)
    expect(new Set(ids).size).toBe(ids.length)
    for (const r of DISCLOSURE_REQUIREMENTS) {
      expect(r.code).toMatch(/^AR-/)
      expect(r.sources.length).toBeGreaterThan(0)
      expect(r.frameworks).toContain('k3')
    }
  })

  it('never applies to a K2 report', () => {
    expect(requirementsFor('k2', 'smaller')).toEqual([])
  })

  it('leaves the related-party note (ÅRL 5:23 andra stycket) to a mindre publikt aktiebolag', () => {
    const r = requirement('not.narstaende_publikt')
    expect(r.sizes).toEqual(['smaller'])
    expect(evaluateRequirement(r, ctx()).status).toBe('not_applicable')
    expect(evaluateRequirement(r, ctx({ facts: facts({ publicCompany: true }) })).status).toBe('missing')
  })

  it('asks an unanswered question and never treats it as a no', () => {
    const e = evaluateRequirement(requirement('not.handelser_efter_balansdagen'), ctx())
    expect(e.status).toBe('missing')
    expect(e.code).toBe('AR-K3-NOTE-EVENTS-AFTER')
    expect(e.content).toBeNull()
  })

  it('prints the stated none text when the user answers that nothing happened', () => {
    const e = evaluateRequirement(
      requirement('not.handelser_efter_balansdagen'),
      ctx({ answers: { 'not.handelser_efter_balansdagen': { applies: false } } }),
    )
    expect(e.status).toBe('met')
    expect(e.content).toBe('Inga väsentliga händelser har inträffat efter räkenskapsårets slut.')
  })

  it('needs the text once the user says a requirement applies', () => {
    const answers = { 'not.handelser_efter_balansdagen': { applies: true } }
    expect(evaluateRequirement(requirement('not.handelser_efter_balansdagen'), ctx({ answers })).status).toBe('missing')
    const typed = { 'not.handelser_efter_balansdagen': { applies: true, text: 'Bolaget förvärvade en fastighet i februari.' } }
    const e = evaluateRequirement(requirement('not.handelser_efter_balansdagen'), ctx({ answers: typed }))
    expect(e.status).toBe('met')
    expect(e.content).toBe('Bolaget förvärvade en fastighet i februari.')
  })

  it('asks for typed text when the chosen option prints none of its own', () => {
    const r = requirement('pr.intakter_uppdrag')
    const withContracts = facts({ contractsInProgress: 12000 })
    expect(evaluateRequirement(r, ctx({ facts: withContracts })).status).toBe('missing')
    const chosen = evaluateRequirement(
      r,
      ctx({ facts: withContracts, answers: { 'pr.intakter_uppdrag': { choice: 'successiv' } } }),
    )
    expect(chosen.status).toBe('missing')
    const described = evaluateRequirement(
      r,
      ctx({
        facts: withContracts,
        answers: { 'pr.intakter_uppdrag': { choice: 'successiv', text: 'Graden fastställs utifrån nedlagda kostnader.' } },
      }),
    )
    expect(described.status).toBe('met')
    expect(described.content).toContain('Graden fastställs utifrån nedlagda kostnader.')
    const fardigstallande = evaluateRequirement(
      r,
      ctx({ facts: withContracts, answers: { 'pr.intakter_uppdrag': { choice: 'fardigstallande' } } }),
    )
    expect(fardigstallande.status).toBe('met')
  })

  // K3 names its two methods successiv vinstavräkning (23.17-23.27) and,
  // for a juridisk person, färdigställandemetoden (23.31-23.37);
  // huvudregeln and alternativregeln are K2's names (6.15-6.25).
  it('names each pågående uppdrag choice as K3 names the method it prints', () => {
    const r = requirement('pr.intakter_uppdrag')
    expect(r.choices?.map((c) => [c.value, c.label])).toEqual([
      ['successiv', 'Successiv vinstavräkning'],
      ['fardigstallande', 'Färdigställandemetoden'],
    ])
    const withContracts = facts({ contractsInProgress: 12000 })
    const printed = (answer: { choice: string; text?: string }) =>
      evaluateRequirement(r, ctx({ facts: withContracts, answers: { 'pr.intakter_uppdrag': answer } })).content ?? ''
    const successiv = printed({ choice: 'successiv', text: 'Graden fastställs utifrån nedlagda kostnader.' })
    expect(successiv).toContain('enligt successiv vinstavräkning, i takt med färdigställandegraden')
    expect(successiv).not.toContain('färdigställandemetod')
    const fardigstallande = printed({ choice: 'fardigstallande' })
    expect(fardigstallande).toContain('enligt färdigställandemetoden (K3 punkt 23.31)')
    expect(fardigstallande).toContain('när uppdraget i allt väsentligt har slutförts')
    expect(fardigstallande).not.toContain('successiv vinstavräkning')
    for (const choice of r.choices ?? []) {
      expect(`${choice.label} ${choice.text ?? ''}`).not.toMatch(/alternativregel|huvudregel/i)
    }
  })

  it('asks again when the stored answer is one of the old, mislabelled choices', () => {
    const r = requirement('pr.intakter_uppdrag')
    const withContracts = facts({ contractsInProgress: 12000 })
    for (const choice of ['alternativregeln', 'fardigstallandemetoden']) {
      const stored = { 'pr.intakter_uppdrag': { choice, text: 'Graden fastställs utifrån nedlagda kostnader.' } }
      expect(evaluateRequirement(r, ctx({ facts: withContracts, answers: stored })).status).toBe('missing')
    }
  })

  it('is not applicable when the books hold nothing it concerns', () => {
    expect(evaluateRequirement(requirement('pr.varulager'), ctx()).status).toBe('not_applicable')
    expect(evaluateRequirement(requirement('pr.goodwill'), ctx()).status).toBe('not_applicable')
    expect(evaluateRequirement(requirement('fb.egna_aktier'), ctx()).status).toBe('not_applicable')
  })

  it('applies from a fact in the books, with the hint', () => {
    const e = evaluateRequirement(requirement('not.rattelse'), ctx({ facts: facts({ equityKinds: ['rattelse_av_fel'] }) }))
    expect(e.applicability).toBe('applies')
    expect(e.hint).toMatch(/rättats/)
  })

  it('takes the development model the company recorded', () => {
    const e = evaluateRequirement(
      requirement('pr.utveckling'),
      ctx({ facts: facts({ developmentModel: 'kostnadsforingsmodellen' }), answers: { 'pr.utveckling': { applies: true } } }),
    )
    expect(e.status).toBe('met')
    expect(e.content).toMatch(/kostnadsföringsmodellen/)
  })

  it('fails closed on what Accounted does not support, whatever the answer', () => {
    const fairValue = evaluateRequirement(requirement('not.verkligt_varde'), ctx({ facts: facts({ fairValueReserve: true }) }))
    expect(fairValue.status).toBe('unsupported')
    expect(fairValue.code).toBe('AR-K3-FAIR-VALUE-UNSUPPORTED')
    const goingConcern = evaluateRequirement(
      requirement('fb.fortlevnad'),
      ctx({ answers: { 'fb.fortlevnad': { choice: 'tillampas_inte' } } }),
    )
    expect(goingConcern.status).toBe('unsupported')
    expect(goingConcern.code).toBe('AR-K3-GOING-CONCERN-UNSUPPORTED')
  })

  it('asks for the kind of an equity verifikat the ledger cannot classify, not as unsupported (K3 6.3)', () => {
    const r = requirement('fb.eget_kapital')
    const unclassified = evaluateRequirement(
      r,
      ctx({
        facts: facts({
          equityUnclassified: [
            { journal_entry_id: 'e1', voucher: 'A12', entry_date: '2026-03-01', description: null, amount: -5000, concepts: ['BalanseratResultat'] },
          ],
        }),
      }),
    )
    expect(unclassified.status).toBe('missing')
    expect(unclassified.code).toBe('AR-K3-EQUITY-UNCLASSIFIED')
    expect(unclassified.message).toMatch(/Ange för varje verifikat/)
    const [issue] = disclosureIssues([unclassified])
    expect(issue.remediation).toBe('Svara under K3-upplysningar och klicka på Spara K3-upplysningar.')
    // Classified: the specification is met from the books, with nothing printed of its own.
    const classified = evaluateRequirement(r, ctx())
    expect(classified.status).toBe('met')
    expect(classified.content).toBeNull()
  })

  it('names the K3 editor and its own button only for what the editor answers', () => {
    const issues = disclosureIssues(
      evaluateDisclosures(
        ctx({
          facts: facts({ fixedAssetsInLedger: true, fairValueReserve: true }),
          answers: { 'fb.fortlevnad': { choice: 'tillampas_inte' } },
        }),
      ),
    )
    const remediation = (code: string) => issues.find((issue) => issue.code === code)?.remediation
    expect(remediation('AR-K3-FB-MAJOR-OWNERS')).toBe('Svara under K3-upplysningar och klicka på Spara K3-upplysningar.')
    expect(remediation('AR-K3-PRINCIPLES-GRANTS')).toBe('Svara under K3-upplysningar och klicka på Spara K3-upplysningar.')
    // Fixed in the asset register, as its message says, or not supported: nothing to answer in the editor.
    expect(issues.find((issue) => issue.code === 'AR-K3-NOTE-FIXED-ASSETS')).toBeDefined()
    expect(remediation('AR-K3-NOTE-FIXED-ASSETS')).toBeUndefined()
    expect(remediation('AR-K3-GOING-CONCERN-UNSUPPORTED')).toBeUndefined()
    expect(remediation('AR-K3-FAIR-VALUE-UNSUPPORTED')).toBeUndefined()
    expect(issues.some((issue) => issue.remediation?.includes('Spara texten'))).toBe(false)
  })

  it('takes as editor codes exactly the open requirements the editor asks, and the equity classification', () => {
    expect([...K3_EDITOR_CODES].every((code) => code.startsWith('AR-K3-'))).toBe(true)
    expect(K3_EDITOR_CODES.has('AR-K3-EQUITY-UNCLASSIFIED')).toBe(true)
    for (const code of ['AR-K3-NOTE-FIXED-ASSETS', 'AR-K3-GOING-CONCERN-UNSUPPORTED', 'AR-K3-FAIR-VALUE-UNSUPPORTED', 'AR-K3-FB-MULTI-YEAR']) {
      expect(K3_EDITOR_CODES.has(code)).toBe(false)
    }
    // Every fact that opens a requirement, nothing answered: each requirement
    // left missing is an editor code exactly when the editor lists it.
    const evaluations = evaluateDisclosures(
      ctx({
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
          equityUnclassified: [
            { journal_entry_id: 'e1', voucher: 'A12', entry_date: '2026-03-01', description: null, amount: -5000, concepts: ['BalanseratResultat'] },
          ],
        }),
      }),
    )
    const listed = new Set(editableDisclosures(evaluations).map((e) => e.code))
    const missing = evaluations.filter((e) => e.status === 'missing').map((e) => e.code)
    expect(missing.length).toBeGreaterThan(20)
    for (const code of missing) {
      expect(K3_EDITOR_CODES.has(code)).toBe(listed.has(code) || code === 'AR-K3-EQUITY-UNCLASSIFIED')
    }
  })

  it('keeps the K2 notes under codes of their own and the answers under the K3 ids', () => {
    // CompanyStep.tsx reads AR-K2- as a setting of the framework.
    expect([...K2_EDITOR_CODES].every((code) => code.startsWith('AR-NOTE-'))).toBe(true)
    expect(editableDisclosures(evaluateK2Disclosures({
      facts: { revaluationReserveChanged: true, revaluationReserveYear: [{ label: 'Belopp vid årets utgång', amount: 1 }] },
      answers: {},
    })).map((e) => e.code)).toEqual([...K2_EDITOR_CODES])
    const k3Ids = DISCLOSURE_REQUIREMENTS.map((requirement) => requirement.id)
    for (const { id } of K2_REQUIREMENTS) expect(k3Ids).toContain(id)
  })

  it('stops the document on a deviation from allmänna råd (K3 1.4, 1.6), until the answer is changed', () => {
    const evaluate = (answer: DisclosureAnswer) =>
      evaluateRequirement(requirement('not.avvikelser'), ctx({ answers: { 'not.avvikelser': answer } }))
    const blocked = evaluate({ applies: true, choice: 'allmant_rad', text: 'Skälen.' })
    expect(blocked.status).toBe('unsupported')
    expect(blocked.code).toBe('AR-K3-NOTE-DEPARTURES-UNSUPPORTED')
    expect(blocked.content).toBeNull()
    expect(blocked.message).toMatch(/inte ange att den är upprättad enligt K3 \(K3 punkt 1\.4 och 1\.6\)/)
    expect(blocked.message).toMatch(/redovisningskonsult eller revisor/)
    expect(blocked.message).toMatch(/utkastet som PDF eller SIE-exporten/)
    expect(disclosureIssues([blocked])).toEqual([
      expect.objectContaining({ code: 'AR-K3-NOTE-DEPARTURES-UNSUPPORTED', severity: 'error' }),
    ])
    // Given by mistake: changed to the other deviation, or to none, the block is gone.
    const principle = evaluate({ applies: true, choice: 'grundlaggande_princip', text: 'Skälen.' })
    expect(principle.status).toBe('met')
    expect(principle.code).toBe('AR-K3-NOTE-DEPARTURES')
    expect(principle.content).toBe('Skälen.')
    const none = evaluate({ applies: false, choice: 'allmant_rad', text: 'Skälen.' })
    expect(none.status).toBe('met')
    expect(none.content).toBeNull()
    expect(disclosureIssues([principle, none])).toEqual([])
  })

  it('asks for the reasons, the effect and, for netting, the gross amounts of a deviation (ÅRL 5 kap. 5 §)', () => {
    const e = evaluateRequirement(requirement('not.avvikelser'), ctx())
    expect(e.question).toMatch(/till exempel genom kvittning/)
    for (const prompt of [e.text_label, e.message]) {
      expect(prompt).toMatch(/skälen/)
      expect(prompt).toMatch(/bedömning av effekten på (företagets )?ställning och resultat/)
      expect(prompt).toMatch(/kvittning/)
      expect(prompt).toMatch(/bruttobelopp/)
    }
  })

  it('blocks fixed assets in the ledger that the register cannot roll forward (ÅRL 5:8)', () => {
    const r = requirement('not.anlaggningstillgangar')
    expect(evaluateRequirement(r, ctx()).status).toBe('not_applicable')
    const missing = evaluateRequirement(r, ctx({ facts: facts({ fixedAssetsInLedger: true }) }))
    expect(missing.status).toBe('missing')
    expect(missing.message).toMatch(/anläggningsregistret/)
    const printed = evaluateRequirement(
      r,
      ctx({ facts: facts({ fixedAssetsInLedger: true, fixedAssetNoteFromRegister: true }) }),
    )
    expect(printed.status).toBe('met')
  })

  it('treats a requirement met by an existing field as met without asking', () => {
    const e = evaluateRequirement(requirement('fb.verksamhet'), ctx())
    expect(e.status).toBe('met')
    expect(e.existing).toMatch(/description/)
  })

  it('prints the first-year note for a new company only', () => {
    const r = requirement('not.forsta_k3_aret')
    expect(evaluateRequirement(r, ctx({ firstYear: 'not_first' })).status).toBe('not_applicable')
    const e = evaluateRequirement(r, ctx({ firstYear: 'new_company' }))
    expect(e.status).toBe('met')
    expect(e.content).toMatch(/första gången/)
    expect(e.content).toMatch(/35\.21-35\.30/)
  })

  describe('the first K3 year after K2 (K3 kapitel 35)', () => {
    const transition = (overrides: Partial<K3TransitionForYear> = {}): K3TransitionForYear => ({
      this_year: true,
      earlier: false,
      year_name: null,
      committed: true,
      journal_entry_id: 'je-k3',
      voucher_date: '2026-01-01',
      transition_date: '2026-01-01',
      deferred_tax_relief: false,
      relief_rules: [],
      changed_principles: '  Byggnader skrivs av per komponent.  ',
      ...overrides,
    })
    const afterK2 = (stated: K3TransitionForYear | null, more: Partial<DisclosureFacts> = {}) =>
      ctx({ firstYear: 'after_k2', facts: facts({ transition: stated, ...more }) })

    it('prints the note from the transition: K3 applied for the first time, the principles changed, the relief rules, the comparatives', () => {
      const e = evaluateRequirement(
        requirement('not.forsta_k3_aret'),
        afterK2(transition({ relief_rules: ['35.34', '35.21'], deferred_tax_relief: true })),
      )
      expect(e.status).toBe('met')
      expect(e.concept).toBe('RedovisningsprinciperUpplysningForstaTillampningK3')
      const paragraphs = e.content!.split('\n\n')
      expect(paragraphs).toHaveLength(4)
      // K3 35.31: the first application, and the K2 report before it.
      expect(paragraphs[0]).toMatch(/^Detta är första gången företaget tillämpar .*BFNAR 2012:1/)
      expect(paragraphs[0]).toMatch(/BFNAR 2016:10 .*\(K2\)\.$/)
      // K3 35.33: the principles changed, as stated, trimmed.
      expect(paragraphs[1]).toBe('Redovisningsprinciper som har ändrats vid övergången till K3:\nByggnader skrivs av per komponent.')
      // K3 35.31: the relief rules applied, in the order of the points, 35.27 among them.
      expect(paragraphs[2].split('\n').map((line) => line.match(/\(punkt (35\.\d+)\)\.$/)?.[1] ?? line)).toEqual([
        'Följande lättnadsregler har tillämpats vid övergången:',
        '35.21',
        '35.27',
        '35.34',
      ])
      // ÅRL 3 kap. 5 § fjärde stycket: comparatives not restated, and the lack of comparability.
      expect(paragraphs[3]).toMatch(/^Jämförelsetalen för föregående räkenskapsår har inte räknats om/)
      expect(paragraphs[3]).toMatch(/inte jämförbara/)
    })

    it('says no relief rule was applied when none was', () => {
      const e = evaluateRequirement(requirement('not.forsta_k3_aret'), afterK2(transition()))
      expect(e.content).toContain('Inga lättnadsregler enligt punkterna 35.21-35.30 har tillämpats vid övergången.')
      expect(e.content).not.toMatch(/punkt 35\.27/)
    })

    it('is missing while the principles changed are not stated (35.33), and says where they are', () => {
      const e = evaluateRequirement(requirement('not.forsta_k3_aret'), afterK2(transition({ changed_principles: '   ' })))
      expect(e.status).toBe('missing')
      expect(e.message).toMatch(/35\.33/)
      expect(e.message).toMatch(/steg Kontroll/)
      expect(e.message).toMatch(/Spara upplysningarna/)
      expect(disclosureIssues([e])[0]).toMatchObject({ code: 'AR-K3-NOTE-FIRST-YEAR', section: 'notes', severity: 'error' })
    })

    it('has nothing to state without a transition committed on the year (the scope check blocks the year)', () => {
      const r = requirement('not.forsta_k3_aret')
      expect(evaluateRequirement(r, afterK2(null)).status).toBe('not_applicable')
      expect(evaluateRequirement(r, afterK2(transition({ committed: false }))).status).toBe('not_applicable')
      expect(evaluateRequirement(r, afterK2(transition({ this_year: false, year_name: '2025' }))).status).toBe('not_applicable')
      // A later K3 year reads the transition too, but prints nothing of it.
      expect(evaluateRequirement(r, ctx({ facts: facts({ transition: transition() }) })).status).toBe('not_applicable')
    })

    it('keeps the new company\'s note as it was', () => {
      const e = evaluateRequirement(requirement('not.forsta_k3_aret'), ctx({ firstYear: 'new_company', facts: facts({ transition: null }) }))
      expect(e.status).toBe('met')
      expect(e.content).toMatch(/^Detta är företagets första årsredovisning/)
    })

    it('hides the kapitel 10 question on a change of principle: the transition is kapitel 35', () => {
      const r = requirement('not.principbyte')
      const withVoucher = { equityKinds: ['andrad_redovisningsprincip' as const] }
      expect(evaluateRequirement(r, afterK2(transition(), withVoucher)).status).toBe('not_applicable')
      expect(evaluateRequirement(r, afterK2(null)).status).toBe('not_applicable')
      expect(editableDisclosures(evaluateDisclosures(afterK2(transition(), withVoucher))).map((e) => e.id)).not.toContain(
        'not.principbyte',
      )
      // Any other year asks it, and a change of principle in the books makes it apply.
      expect(evaluateRequirement(r, ctx()).applicability).toBe('ask')
      expect(evaluateRequirement(r, ctx({ facts: facts(withVoucher) })).applicability).toBe('applies')
    })
  })

  it('asks a publikt aktiebolag only about the MTF prospectus note (ÅRL 5:18 a)', () => {
    const r = requirement('not.mtf_prospekt')
    expect(evaluateRequirement(r, ctx()).status).toBe('not_applicable')
    expect(evaluateRequirement(r, ctx({ facts: facts({ publicCompany: true }) })).status).toBe('missing')
  })

  it('reports one blocking issue per open requirement, in the section it is fixed in', () => {
    const issues = disclosureIssues(evaluateDisclosures(ctx()))
    expect(issues.every((issue) => issue.severity === 'error')).toBe(true)
    expect(issues.map((issue) => issue.code)).toContain('AR-K3-NOTE-EVENTS-AFTER')
    expect(issues.find((issue) => issue.code === 'AR-K3-FB-MAJOR-OWNERS')?.section).toBe('management_report')
    expect(issues.find((issue) => issue.code === 'AR-K3-NOTE-EVENTS-AFTER')?.section).toBe('notes')
  })

  it('is met in full by a complete set of answers for a plain company', () => {
    const answers = Object.fromEntries(
      evaluateDisclosures(ctx())
        .filter((e) => e.status === 'missing')
        .map((e) => [
          e.id,
          e.producer === 'confirmed'
            ? { applies: false, confirmed: true }
            : e.choices.length > 0
              ? { applies: false, choice: e.choices[0].value }
              : { applies: false },
        ]),
    )
    const evaluations = evaluateDisclosures(ctx({ answers }))
    expect(disclosureIssues(evaluations)).toEqual([])
  })
})

describe('the K3 principles built from the books and the answers', () => {
  const evaluate = (id: string, f: Partial<DisclosureFacts> = {}, answers: Record<string, DisclosureAnswer> = {}) =>
    evaluateRequirement(requirement(id), ctx({ facts: facts(f), answers }))

  // K3 23.29 a and 23.3: the measurement for every intäkt, then what the
  // person says the nettoomsättning is; 23.8's risker och fördelar only for
  // varor (the old fixed text claimed them for every business).
  it('builds the intäkter principle from what the nettoomsättning is', () => {
    expect(evaluate('pr.intakter', { netRevenue: false }).status).toBe('not_applicable')
    expect(evaluate('pr.intakter', { netRevenue: true }).status).toBe('missing')
    const measurement =
      'Intäkter: Intäkter värderas till det verkliga värdet av det som erhållits eller kommer att erhållas, med avdrag för handelsrabatter, mängdrabatter och liknande prisavdrag.'
    const goods = evaluate('pr.intakter', { netRevenue: true }, { 'pr.intakter': { choice: 'varor' } })
    expect(goods.status).toBe('met')
    expect(goods.concept).toBe('RedovisningsprinciperIntakter')
    expect(goods.content).toMatch(new RegExp(`^${measurement} Försäljning av varor redovisas som intäkt när de väsentliga risker och fördelar`))
    const services = evaluate('pr.intakter', { netRevenue: true }, { 'pr.intakter': { choice: 'tjanster' } })
    expect(services.content).toBe(
      `${measurement} Tjänsteuppdrag på löpande räkning redovisas som intäkt i takt med att arbetet utförs och material levereras eller förbrukas.`,
    )
    expect(services.content).not.toMatch(/risker/)
    const both = evaluate('pr.intakter', { netRevenue: true }, { 'pr.intakter': { choice: 'varor_och_tjanster' } })
    expect(both.content).toContain('Försäljning av varor redovisas')
    expect(both.content).toContain('Tjänsteuppdrag på löpande räkning')
    // Anything else is the person's own words, after the measurement.
    expect(evaluate('pr.intakter', { netRevenue: true }, { 'pr.intakter': { choice: 'annat' } }).status).toBe('missing')
    const other = evaluate('pr.intakter', { netRevenue: true }, { 'pr.intakter': { choice: 'annat', text: 'Abonnemang redovisas linjärt.' } })
    expect(other.content).toBe(`${measurement} Abonnemang redovisas linjärt.`)
  })

  // K3 23.29 b: the register holds the method and each uppdrag's measure,
  // so nothing is asked when it states uppdrag for the balansdag.
  it('reads the pågående uppdrag principle from the register, without asking', () => {
    const successiv = evaluate('pr.intakter_uppdrag', {
      contractRevenue: registerFacts({ runningAccount: true, completionMethods: ['utgifter', 'fysisk'] }),
    })
    expect(successiv.status).toBe('met')
    expect(successiv.from_facts).toBe(true)
    expect(successiv.content).toBe(
      'Pågående uppdrag: Inkomster från uppdrag till fast pris redovisas enligt successiv vinstavräkning, med utgångspunkt i uppdragets färdigställandegrad på balansdagen. ' +
        'Färdigställandegraden fastställs, beroende på uppdrag, genom en bedömning av förhållandet mellan nedlagda uppdragsutgifter för utfört arbete på balansdagen och beräknade totala uppdragsutgifter eller den fysiska färdigställandegraden för uppdraget. ' +
        'Uppdrag på löpande räkning redovisas som intäkt i takt med att arbetet utförs och material levereras eller förbrukas.',
    )
    const oneMeasure = evaluate('pr.intakter_uppdrag', {
      contractRevenue: registerFacts({ completionMethods: ['undersokning'] }),
    })
    expect(oneMeasure.content).toContain('Färdigställandegraden fastställs genom en bedömning av utfört arbete på basis av gjorda undersökningar.')
    expect(oneMeasure.content).not.toContain('löpande räkning')
    const fardigstallande = evaluate('pr.intakter_uppdrag', {
      contractRevenue: registerFacts({ method: 'fardigstallande' }),
    })
    expect(fardigstallande.content).toBe(
      'Pågående uppdrag: Inkomster från uppdrag till fast pris redovisas enligt färdigställandemetoden (K3 punkt 23.31), som intäkt när arbetet väsentligen är fullgjort.',
    )
    // The register's answer wins over an old one given in the editor.
    const answered = evaluate(
      'pr.intakter_uppdrag',
      { contractsInProgress: 5000, contractRevenue: registerFacts({ method: 'fardigstallande' }) },
      { 'pr.intakter_uppdrag': { choice: 'successiv', text: 'Egen text.' } },
    )
    expect(answered.content).toBe(fardigstallande.content)
    // Without uppdrag in the register, pågående arbete in the balance sheet still asks.
    expect(evaluate('pr.intakter_uppdrag', { contractRevenue: null, contractsInProgress: 5000 }).status).toBe('missing')
    expect(evaluate('pr.intakter_uppdrag', { contractRevenue: null }).status).toBe('not_applicable')
  })

  // K3 18.7: the model is the one the company recorded, the setting or the
  // answer here, and it applies without asking when the register carries
  // own development (the fond för utvecklingsutgifter's reading).
  it('states the development model the company recorded, and asks whether it applies unless the register carries own development', () => {
    const capitalise = evaluate('pr.utveckling', { developmentModel: 'aktiveringsmodellen', ownDevelopment: true })
    expect(capitalise.status).toBe('met')
    expect(capitalise.from_facts).toBe(true)
    expect(capitalise.content).toMatch(/^Immateriella tillgångar: .*aktiveringsmodellen/)
    // No own development in the register: whether it applies is asked, the
    // setting's model is printed on a yes and nothing on a no.
    const recorded = evaluate('pr.utveckling', { developmentModel: 'kostnadsforingsmodellen' })
    expect(recorded.applicability).toBe('ask')
    expect(recorded.status).toBe('missing')
    expect(recorded.hint).toBe('Modellen är vald under Inställningar, Bokföring: kostnadsföringsmodellen.')
    const yes = evaluate('pr.utveckling', { developmentModel: 'kostnadsforingsmodellen' }, { 'pr.utveckling': { applies: true } })
    expect(yes.status).toBe('met')
    expect(yes.content).toMatch(/kostnadsföringsmodellen: de kostnadsförs när de uppkommer/)
    // The answer stays where it can be changed.
    expect(yes.from_facts).toBeUndefined()
    expect(editableDisclosures([yes]).map((e) => e.id)).toEqual(['pr.utveckling'])
    // Nothing recorded: the person picks the model.
    expect(evaluate('pr.utveckling', {}, { 'pr.utveckling': { applies: true } }).status).toBe('missing')
    const picked = evaluate('pr.utveckling', { ownDevelopment: true }, { 'pr.utveckling': { choice: 'aktiveringsmodellen' } })
    expect(picked.status).toBe('met')
    expect(picked.from_facts).toBeUndefined()
    expect(picked.content).toMatch(/aktiveringsmodellen/)
  })

  // The reviewer's repro: 1010-1019 holds a purchased licence (the register's
  // old default) while the company recorded the kostnadsföringsmodell.
  it('never reads the model from 1010-1019 or 2089, and names what the balance may be', () => {
    const rows = [
      { account_number: '1012', opening_debit: 0, opening_credit: 0, period_debit: 60_000, period_credit: 0, closing_debit: 60_000, closing_credit: 0 },
      { account_number: '2089', opening_debit: 0, opening_credit: 0, period_debit: 0, period_credit: 0, closing_debit: 0, closing_credit: 0 },
    ]
    const facts = collectDisclosureFacts({
      tbFullRows: rows,
      tbPreClosingRows: rows,
      assets: [],
      equitySpecification: undefined,
      equityBelowHalfShareCapital: false,
      publicCompany: null,
      fixedAssetNoteFromRegister: false,
      developmentExpenditureModel: 'expense',
      ownDevelopment: false,
    })
    expect(facts.developmentModel).toBe('kostnadsforingsmodellen')
    const e = evaluateRequirement(requirement('pr.utveckling'), ctx({ facts }))
    expect(e.applicability).toBe('ask')
    expect(e.content).toBeNull()
    expect(e.from_facts).toBeUndefined()
    // A stored no stands over the recorded model: nothing is printed.
    const no = evaluateRequirement(requirement('pr.utveckling'), ctx({ facts, answers: { 'pr.utveckling': { applies: false } } }))
    expect(no.status).toBe('met')
    expect(no.content).toBeNull()
    // Nothing recorded, a balance on 1010-1019 and no own development in the register.
    const unmarked = evaluate('pr.utveckling', { capitalizedDevelopment: 60_000 })
    expect(unmarked.applicability).toBe('ask')
    expect(unmarked.hint).toMatch(/inga tillgångar markerade som eget utvecklingsarbete.*förvärvade tillgångar, till exempel licenser/)
  })

  // Two of the company's own records that disagree are asked about; neither is picked.
  it('asks when the register, the setting and the answer disagree on the model', () => {
    // Own development in the register, the kostnadsföringsmodell recorded (K3 18.8).
    const expensed = evaluate('pr.utveckling', { developmentModel: 'kostnadsforingsmodellen', ownDevelopment: true })
    expect(expensed.status).toBe('missing')
    expect(expensed.content).toBeNull()
    expect(expensed.message).toMatch(/markerade som eget utvecklingsarbete, men kostnadsföringsmodellen är vald/)
    expect(expensed.message).toMatch(/välj aktiveringsmodellen under Inställningar, Bokföring\.$/)
    expect(expensed.hint).toBe(expensed.message)
    expect(editableDisclosures([expensed]).map((e) => e.id)).toEqual(['pr.utveckling'])
    // The same, answered here.
    const answered = evaluate('pr.utveckling', { ownDevelopment: true }, { 'pr.utveckling': { choice: 'kostnadsforingsmodellen' } })
    expect(answered.status).toBe('missing')
    expect(answered.message).toMatch(/eller ange aktiveringsmodellen\.$/)
    // The answer here against the setting.
    const differs = evaluate(
      'pr.utveckling',
      { developmentModel: 'aktiveringsmodellen' },
      { 'pr.utveckling': { applies: true, choice: 'kostnadsforingsmodellen' } },
    )
    expect(differs.status).toBe('missing')
    expect(differs.content).toBeNull()
    expect(differs.message).toBe(
      'Här anges kostnadsföringsmodellen, men under Inställningar, Bokföring är aktiveringsmodellen vald. Ange samma modell på båda ställena (K3 punkt 18.7).',
    )
    // The same model in both places is no disagreement.
    expect(
      evaluate('pr.utveckling', { developmentModel: 'aktiveringsmodellen', ownDevelopment: true }, { 'pr.utveckling': { choice: 'aktiveringsmodellen' } }).status,
    ).toBe('met')
    // A no comes first: the company has no such utgifter.
    expect(evaluate('pr.utveckling', { developmentModel: 'aktiveringsmodellen' }, { 'pr.utveckling': { applies: false, choice: 'kostnadsforingsmodellen' } }).status).toBe('met')
  })

  // K3 28.8, 28.13, 28.14 b and 28.18: premiums alone do not say whether a
  // plan is avgiftsbestämd or förmånsbestämd under the förenklingsregler,
  // so the person says (the reviewer's repro: 7411 alone was written as
  // avgiftsbestämd); any other pension cost or provision is described.
  it('asks how premiums are accounted for, and asks for a description of any other plan', () => {
    expect(evaluate('pr.ersattningar', { pensions: 'none' }).status).toBe('not_applicable')
    expect(evaluate('pr.ersattningar').status).toBe('not_applicable')
    const premiums = evaluate('pr.ersattningar', { pensions: 'premiums' })
    expect(premiums.status).toBe('missing')
    expect(premiums.from_facts).toBeUndefined()
    expect(premiums.content).toBeNull()
    expect(premiums.concept).toBe('RedovisningsprinciperErsattningAnstallda')
    expect(premiums.choices.map((c) => c.value)).toEqual(['avgiftsbestamda', 'forenklingsregler', 'annat'])
    const fees =
      'Avgifter för avgiftsbestämda planer redovisas som skuld efter avdrag för eventuellt redan betalda avgifter eller som tillgång om de redan betalda avgifterna är större än de avgifter som ska betalas för tjänster som utförts före balansdagen, och som kostnad, till den del avgifterna inte ska redovisas som en del av anskaffningsvärdet för en tillgång, till exempel lager, byggnader och mark eller maskiner och inventarier.'
    expect(evaluate('pr.ersattningar', { pensions: 'premiums' }, { 'pr.ersattningar': { choice: 'avgiftsbestamda' } }).content).toBe(
      `Ersättningar till anställda: Företagets pensionsplaner är avgiftsbestämda: företaget betalar fastställda avgifter till ett annat företag och har ingen legal eller informell förpliktelse att betala något ytterligare, även om det andra företaget inte kan uppfylla sitt åtagande. ${fees}`,
    )
    // 28.18 only with the choice of 28.14 b.
    const simplified = evaluate('pr.ersattningar', { pensions: 'premiums' }, { 'pr.ersattningar': { choice: 'forenklingsregler' } })
    expect(simplified.content).toBe(
      `Ersättningar till anställda: Förmånsbestämda pensionsplaner redovisas enligt förenklingsreglerna i K3 punkterna 28.18-28.22 (punkt 28.14 b): en förmånsbestämd plan redovisas som en avgiftsbestämd plan om en pensionspremie betalas. ${fees}`,
    )
    expect(premiums.content ?? '').not.toMatch(/28\.18/)
    expect(evaluate('pr.ersattningar', { pensions: 'premiums' }, { 'pr.ersattningar': { choice: 'annat' } }).status).toBe('missing')
    // Any other plan is described.
    const other = evaluate('pr.ersattningar', { pensions: 'other' })
    expect(other.status).toBe('missing')
    expect(other.hint).toMatch(/7400-7409 eller 7420-7499.*välj Annat/)
    const wrongChoice = evaluate('pr.ersattningar', { pensions: 'other' }, { 'pr.ersattningar': { choice: 'avgiftsbestamda' } })
    expect(wrongChoice.status).toBe('missing')
    expect(wrongChoice.content).toBeNull()
    expect(wrongChoice.message).toMatch(/välj Annat och beskriv/)
    const described = evaluate(
      'pr.ersattningar',
      { pensions: 'other' },
      { 'pr.ersattningar': { choice: 'annat', text: 'Pensionerna tryggas genom avsättning.' } },
    )
    expect(described.status).toBe('met')
    expect(described.content).toBe('Ersättningar till anställda: Pensionerna tryggas genom avsättning.')
  })

  it('writes the nedskrivningar principle only when the books hold one', () => {
    expect(evaluate('pr.nedskrivningar').status).toBe('not_applicable')
    expect(evaluate('pr.nedskrivningar', { impairments: false }).status).toBe('not_applicable')
    const held = evaluate('pr.nedskrivningar', { impairments: true })
    expect(held.status).toBe('met')
    expect(held.concept).toBe('RedovisningsprinciperNedskrivningarAnlaggningstillgangar')
    // K3 27.5 and ÅRL 4 kap. 5 §: the återvinningsvärde, and no återföring of goodwill.
    expect(held.content).toContain('det högsta av verkligt värde med avdrag för försäljningskostnader och nyttjandevärdet')
    expect(held.content).toMatch(/^Nedskrivningar: För immateriella och materiella anläggningstillgångar bedöms/)
    // K3 27.14 andra stycket and 27.15 andra stycket as BFN words them.
    expect(held.content).toContain(
      'En tidigare nedskrivning återförs endast om de skäl som låg till grund för beräkningen av återvinningsvärdet vid den senaste nedskrivningen har förändrats.',
    )
    expect(held.content).toContain(
      'En återföring får inte leda till att det redovisade värdet överstiger vad tillgången skulle ha redovisats till efter avskrivningar, om den inte hade skrivits ned.',
    )
    // The goodwill sentence only where the books hold goodwill.
    expect(held.content).not.toMatch(/goodwill/)
    const withGoodwill = evaluate('pr.nedskrivningar', { impairments: true, goodwill: 120000 })
    expect(withGoodwill.content).toMatch(/Nedskrivningar av goodwill återförs inte\.$/)
  })

  // K3 27.1 c: of the finansiella anläggningstillgångar, chapter 27 covers
  // andelar i dotter-, intresse- och gemensamt styrda företag.
  it('writes the nedskrivningar principle for andelar the books write down', () => {
    const shares = evaluate('pr.nedskrivningar', { shareImpairments: true })
    expect(shares.status).toBe('met')
    expect(shares.content).toMatch(/^Nedskrivningar: För andelar i dotterföretag, intresseföretag och gemensamt styrda företag bedöms/)
    expect(shares.content).not.toMatch(/goodwill/)
    const both = evaluate('pr.nedskrivningar', { impairments: true, shareImpairments: true })
    expect(both.content).toMatch(
      /^Nedskrivningar: För immateriella och materiella anläggningstillgångar samt andelar i dotterföretag, intresseföretag och gemensamt styrda företag bedöms/,
    )
  })

  // K3 24.3-24.6: a bidrag booked as intäkt is written from the books; one
  // to an anläggningstillgång is asked, since 24.5 gives two ways.
  it('writes the offentliga bidrag principle from the books and asks how a bidrag to an anläggningstillgång is shown', () => {
    expect(evaluate('pr.bidrag_intakter').status).toBe('not_applicable')
    const income = evaluate('pr.bidrag_intakter', { publicGrants: true })
    expect(income.status).toBe('met')
    expect(income.content).toMatch(/^Offentliga bidrag: Ett offentligt bidrag som inte är förenat med krav på framtida prestation redovisas som intäkt/)
    const asset = (f: Partial<DisclosureFacts>, choice?: string) =>
      evaluate('pr.bidrag', f, { 'pr.bidrag': { applies: true, ...(choice ? { choice } : {}) } })
    expect(asset({}).status).toBe('missing')
    expect(asset({}, 'forutbetald_intakt').content).toBe(
      'Offentliga bidrag: Offentliga bidrag som avser förvärv av anläggningstillgångar redovisas som förutbetald intäkt, som förs till resultaträkningen på ett systematiskt sätt över tillgångarnas nyttjandeperiod (K3 punkt 24.5).',
    )
    expect(asset({}, 'minskat_anskaffningsvardet').content).toMatch(/^Offentliga bidrag: Offentliga bidrag som avser förvärv av anläggningstillgångar har minskat/)
    // After the paragraph on bidrag as intäkt it continues it, of the same concept.
    expect(asset({ publicGrants: true }, 'forutbetald_intakt').content).toMatch(/^Offentliga bidrag som avser förvärv/)
    expect(evaluate('pr.bidrag', {}, { 'pr.bidrag': { applies: false } }).status).toBe('met')
  })

  // The reviewer's repro: an uppdrag till fast pris without a reliable
  // outcome is booked at its reimbursable costs (K3 23.23), so the note says
  // so; a befarad förlust the register provides for is stated too (23.24,
  // 23.32).
  it('states the register’s rule for an uppdrag without a reliable outcome and for a befarad förlust', () => {
    const contract = (overrides: Partial<ContractInput> = {}): ContractInput => ({
      id: 'u1',
      name: 'Uppdrag',
      kind: 'fast_pris',
      uppdragsinkomst: 1_000_000,
      beraknade_totala_utgifter: 800_000,
      nedlagda_utgifter: 300_000,
      fakturerat: 200_000,
      innehallna_belopp: 0,
      tillforlitligt_utfall: true,
      fardigstallandegrad_metod: 'utgifter',
      angiven_fardigstallandegrad: null,
      ersattningsbara_utgifter: null,
      upparbetat_lopande: null,
      vasentligen_fullgjort: false,
      ...overrides,
    })
    // As build-data reads the register: the year the notes on it give.
    const fromRegister = (method: ContractRevenueMethod, contracts: ContractInput[]) => {
      const result = computeContractRevenue(method, contracts, { ...DEFAULT_CONTRACT_REVENUE_ACCOUNTS, revenueAdjustment: '3010' }, {})
      const facts = collectDisclosureFacts({
        tbFullRows: [],
        tbPreClosingRows: [],
        assets: [],
        equitySpecification: undefined,
        equityBelowHalfShareCapital: false,
        publicCompany: null,
        fixedAssetNoteFromRegister: false,
        contractRegister: { contracts, disclosures: contractRevenueDisclosures(result, contracts) },
      })
      return { result, content: evaluateRequirement(requirement('pr.intakter_uppdrag'), ctx({ facts })).content ?? '' }
    }
    const rule2323 =
      'Kan det ekonomiska utfallet av ett uppdrag inte beräknas på ett tillförlitligt sätt, redovisas en intäkt endast med belopp som motsvarar de uppkomna uppdragsutgifter som sannolikt kommer att ersättas av beställaren.'
    const rule2324 =
      'Är det sannolikt att de totala uppdragsutgifterna kommer att överstiga den totala uppdragsinkomsten från ett uppdrag, redovisas den befarade förlusten som en kostnad oavsett om uppdraget har påbörjats eller inte.'

    const unreliable = fromRegister('successiv', [contract({ tillforlitligt_utfall: false })])
    expect(unreliable.result.positions[0].upparbetad_intakt).toBe(300_000)
    expect(unreliable.content).toContain(rule2323)
    expect(fromRegister('successiv', [contract()]).content).not.toContain(rule2323)
    // The färdigställandemetod recognises nothing before the work is done.
    expect(fromRegister('fardigstallande', [contract({ tillforlitligt_utfall: false })]).content).not.toContain(rule2323)

    const loss = contract({ beraknade_totala_utgifter: 1_200_000 })
    const successivLoss = fromRegister('successiv', [loss])
    expect(successivLoss.result.positions[0].befarad_forlust).toBeGreaterThan(0)
    expect(successivLoss.content).toContain(rule2324)
    expect(fromRegister('fardigstallande', [loss]).content).toContain(rule2324)
    expect(fromRegister('successiv', [contract()]).content).not.toContain(rule2324)
  })

  // The reviewer's repro: the nettoomsättning's answer and the register
  // both said how uppdrag på löpande räkning are recognised.
  it('says once how uppdrag på löpande räkning are recognised', () => {
    const runningCount = (content: Array<string | null>) => content.join(' ').match(/på löpande räkning/g)?.length ?? 0
    const services = { 'pr.intakter': { choice: 'tjanster' } }
    for (const method of ['successiv', 'fardigstallande'] as const) {
      const f = { netRevenue: true, contractRevenue: registerFacts({ method, runningAccount: true, completionMethods: ['utgifter'] }) }
      const both = [evaluate('pr.intakter', f, services), evaluate('pr.intakter_uppdrag', f, services)]
      expect(runningCount(both.map((e) => e.content))).toBe(1)
      expect(both[1].content).toMatch(/^Pågående uppdrag: Inkomster från uppdrag till fast pris/)
      // Goods only: the register's sentence stays.
      const goods = { 'pr.intakter': { choice: 'varor' } }
      expect(evaluate('pr.intakter_uppdrag', f, goods).content).toMatch(/Uppdrag på löpande räkning redovisas som intäkt/)
    }
    // Only uppdrag på löpande räkning in the register, already described: nothing more to say.
    const onlyRunning = { netRevenue: true, contractRevenue: registerFacts({ fixedPrice: false, runningAccount: true }) }
    const none = evaluate('pr.intakter_uppdrag', onlyRunning, services)
    expect(none.status).toBe('met')
    expect(none.content).toBeNull()
    // Without the register, the färdigställandemetod's own choice.
    const typed = { 'pr.intakter': { choice: 'varor_och_tjanster' }, 'pr.intakter_uppdrag': { choice: 'fardigstallande' } }
    const typedBoth = [evaluate('pr.intakter', { netRevenue: true, contractsInProgress: 5000 }, typed), evaluate('pr.intakter_uppdrag', { netRevenue: true, contractsInProgress: 5000 }, typed)]
    expect(runningCount(typedBoth.map((e) => e.content))).toBe(1)
    expect(typedBoth[1].content).toBe(
      'Pågående uppdrag: Pågående uppdrag till fast pris redovisas enligt färdigställandemetoden (K3 punkt 23.31): intäkten redovisas när uppdraget i allt väsentligt har slutförts.',
    )
  })

  // K3 23.28: a holding company's intäkter are often only utdelning and
  // ränta, with no nettoomsättning for pr.intakter.
  it('writes the ränta and utdelning principle from the income the year books, without asking', () => {
    expect(evaluate('pr.intakter_ranta_utdelning').status).toBe('not_applicable')
    expect(evaluate('pr.intakter_ranta_utdelning', { financialIncome: { interest: false, dividends: false } }).status).toBe('not_applicable')
    const general =
      'redovisas som intäkt när det är sannolikt att de ekonomiska fördelar som är förknippade med transaktionen kommer att tillfalla företaget och inkomsten kan beräknas på ett tillförlitligt sätt.'
    const both = evaluate('pr.intakter_ranta_utdelning', { financialIncome: { interest: true, dividends: true } })
    expect(both.status).toBe('met')
    expect(both.producer).toBe('generated')
    expect(both.concept).toBe('RedovisningsprinciperIntakterRantaRoyaltyUtdelning')
    expect(both.content).toBe(
      `Ränta och utdelning: Ränta och utdelning ${general} Ränta redovisas som intäkt enligt effektivräntemetoden. Utdelning redovisas när ägarens rätt att erhålla betalning har säkerställts.`,
    )
    expect(evaluate('pr.intakter_ranta_utdelning', { financialIncome: { interest: false, dividends: true } }).content).toBe(
      `Utdelning: Utdelning ${general} Utdelning redovisas när ägarens rätt att erhålla betalning har säkerställts.`,
    )
    expect(evaluate('pr.intakter_ranta_utdelning', { financialIncome: { interest: true, dividends: false } }).content).toBe(
      `Ränta: Ränta ${general} Ränta redovisas som intäkt enligt effektivräntemetoden.`,
    )
    // Right after the uppdrag among the principles.
    const ids = DISCLOSURE_REQUIREMENTS.filter((r) => r.placement === 'principles').map((r) => r.id)
    expect(ids.indexOf('pr.intakter_ranta_utdelning')).toBe(ids.indexOf('pr.intakter_uppdrag') + 1)
  })

  // The reviewer's repro: a company with only 8012 and 8310 had no intäkter
  // principle and no completeness issue for one.
  it('gives a holding company with only utdelning and ränta its intäkter principle and nothing to answer', () => {
    const credit = (account_number: string, amount: number) => ({
      account_number,
      opening_debit: 0,
      opening_credit: 0,
      period_debit: 0,
      period_credit: amount,
      closing_debit: 0,
      closing_credit: amount,
    })
    const rows = [credit('8012', 400_000), credit('8310', 1_200)]
    const holding = collectDisclosureFacts({
      tbFullRows: rows,
      tbPreClosingRows: rows,
      assets: [],
      equitySpecification: undefined,
      equityBelowHalfShareCapital: false,
      publicCompany: null,
      fixedAssetNoteFromRegister: false,
      isDividendAccount: isReceivedDividendAccount,
    })
    const evaluations = evaluateDisclosures(ctx({ facts: holding }))
    const byId = (id: string) => evaluations.find((e) => e.id === id)
    expect(byId('pr.intakter')?.status).toBe('not_applicable')
    expect(byId('pr.intakter_ranta_utdelning')?.status).toBe('met')
    expect(byId('pr.intakter_ranta_utdelning')?.content).toMatch(/^Ränta och utdelning: /)
    expect(disclosureIssues(evaluations).map((issue) => issue.code)).not.toContain('AR-K3-PRINCIPLES-INTEREST-DIVIDENDS')
  })

  it('defines the flerårsöversikt’s key ratios last among the principles, always', () => {
    const e = evaluate('pr.nyckeltal')
    expect(e.status).toBe('met')
    expect(e.concept).toBe('Nyckeltalsdefinitioner')
    expect(e.content).toBe(keyRatioDefinitions())
    const principles = DISCLOSURE_REQUIREMENTS.filter((r) => r.placement === 'principles')
    expect(principles[principles.length - 1].id).toBe('pr.nyckeltal')
  })
})

describe('normalizeDisclosureAnswers', () => {
  it('keeps known ids and the four answer fields only', () => {
    expect(
      normalizeDisclosureAnswers({
        'not.handelser_efter_balansdagen': { applies: true, text: 'Text', extra: 1 },
        'okand.fraga': { applies: true },
        'fb.agare': { text: '   ' },
        'fb.fortlevnad': { choice: 'tillampas', confirmed: 'yes' },
      }),
    ).toEqual({
      'not.handelser_efter_balansdagen': { applies: true, text: 'Text' },
      'fb.fortlevnad': { choice: 'tillampas' },
    })
    expect(normalizeDisclosureAnswers(null)).toEqual({})
    expect(normalizeDisclosureAnswers(['x'])).toEqual({})
  })
})

describe('collectDisclosureFacts', () => {
  const row = (account_number: string, closing: number, period = 0) => ({
    account_number,
    opening_debit: 0,
    opening_credit: 0,
    period_debit: period,
    period_credit: 0,
    closing_debit: closing > 0 ? closing : 0,
    closing_credit: closing < 0 ? -closing : 0,
  })

  it('reads the balances the requirements key on', () => {
    const rows = [row('1070', 50000), row('1460', 1200), row('1470', 300), row('2094', 0, 100), row('1310', 1000), row('1370', 400)]
    const f = collectDisclosureFacts({
      tbFullRows: rows,
      tbPreClosingRows: rows,
      assets: [{ category: 'building', disposed_at: null }],
      equitySpecification: undefined,
      equityBelowHalfShareCapital: false,
      publicCompany: null,
      fixedAssetNoteFromRegister: false,
    })
    expect(f.goodwill).toBe(50000)
    expect(f.inventory).toBe(1200)
    expect(f.contractsInProgress).toBe(300)
    expect(f.ownShares).toBe(true)
    expect(f.financialFixedAssets).toBe(true)
    expect(f.buildingAssets).toBe(true)
  })

  it('lists the kinds of equity movements of the year itself, not of the comparison year (K3 10.6-10.7 kommentar)', () => {
    const post = (movements: Record<string, number>) => ({ concept: 'BalanseratResultat', movements })
    const spec = {
      kinds: ['andrad_redovisningsprincip', 'utdelning', 'arets_resultat'],
      current: { posts: [post({ utdelning: -10_000 }), post({ arets_resultat: 50_000 })], unclassified: [] },
      previous: { posts: [post({ andrad_redovisningsprincip: 25_000 })], unclassified: [] },
    } as unknown as EquitySpecification
    const read = (equitySpecification: EquitySpecification | undefined, transition?: K3TransitionForYear | null) =>
      collectDisclosureFacts({
        tbFullRows: [],
        tbPreClosingRows: [],
        assets: [],
        equitySpecification,
        equityBelowHalfShareCapital: false,
        publicCompany: null,
        fixedAssetNoteFromRegister: false,
        ...(transition !== undefined ? { transition } : {}),
      })
    expect(read(spec).equityKinds).toEqual(['utdelning', 'arets_resultat'])
    expect(read(undefined).equityKinds).toEqual([])
    // The transition is carried as read; absent when not read (a K2 report).
    expect(read(spec, null).transition).toBeNull()
    expect('transition' in read(spec)).toBe(false)
  })

  const input = (rows: ReturnType<typeof row>[], extra: Partial<Parameters<typeof collectDisclosureFacts>[0]> = {}) =>
    collectDisclosureFacts({
      tbFullRows: rows,
      tbPreClosingRows: rows,
      assets: [],
      equitySpecification: undefined,
      equityBelowHalfShareCapital: false,
      publicCompany: null,
      fixedAssetNoteFromRegister: false,
      ...extra,
    })
  const opening = (account_number: string, amount: number) => ({ ...row(account_number, amount), opening_debit: amount > 0 ? amount : 0, opening_credit: amount < 0 ? -amount : 0 })

  it('reads nettoomsättning and offentliga bidrag booked in the year, not an opening balance', () => {
    expect(input([{ ...row('3010', -100_000), period_credit: 100_000 }]).netRevenue).toBe(true)
    expect(input([opening('3010', -100_000)]).netRevenue).toBe(false)
    expect(input([]).netRevenue).toBe(false)
    const grants = { publicGrantAccounts: [PUBLIC_GRANT_ACCOUNT_RANGE] }
    expect(input([{ ...row('3985', 0), period_credit: 40_000 }], grants).publicGrants).toBe(true)
    expect(input([{ ...row('3990', 0), period_credit: 40_000 }], grants).publicGrants).toBe(false)
    expect(input([opening('3980', -40_000)], grants).publicGrants).toBe(false)
    // Read only with the accounts the server hands in.
    expect('publicGrants' in input([{ ...row('3985', 0), period_credit: 40_000 }])).toBe(false)
  })

  it('reads the pensions the books show', () => {
    const booked = (account_number: string) => ({ ...row(account_number, 0), period_debit: 10_000 })
    expect(input([]).pensions).toBe('none')
    expect(input([booked('7410'), booked('7412')]).pensions).toBe('premiums')
    // The gruppkonto says nothing of the plan; a pension debt or other pension cost is not a premium.
    expect(input([booked('7400')]).pensions).toBe('other')
    expect(input([booked('7410'), booked('7420')]).pensions).toBe('other')
    expect(input([booked('7410'), opening('2210', -50_000)]).pensions).toBe('other')
    expect(input([opening('2230', -50_000)]).pensions).toBe('other')
  })

  // K3 18.7: the model the company recorded, never one read from the
  // balances (1010-1019 also holds purchased licences, 2089 is the fund).
  it('reads the development model from what the company recorded only', () => {
    expect(input([]).developmentModel).toBeUndefined()
    expect(input([], { developmentExpenditureModel: null }).developmentModel).toBeUndefined()
    expect(input([], { developmentExpenditureModel: 'expense' }).developmentModel).toBe('kostnadsforingsmodellen')
    expect(input([], { developmentExpenditureModel: 'capitalise' }).developmentModel).toBe('aktiveringsmodellen')
    expect(input([row('1012', 60_000)], { developmentExpenditureModel: 'expense' }).developmentModel).toBe('kostnadsforingsmodellen')
    expect(input([row('1012', 60_000)]).developmentModel).toBeUndefined()
    expect(input([opening('2089', -30_000)]).developmentModel).toBeUndefined()
    // Written off in full: 1010 and its accumulated amortisation 1019.
    expect(input([opening('1010', 100_000), opening('1019', -100_000)]).developmentModel).toBeUndefined()
    expect('ownDevelopment' in input([])).toBe(false)
    expect(input([], { ownDevelopment: true }).ownDevelopment).toBe(true)
  })

  it('carries the impairments and the register only when they were read', () => {
    expect('impairments' in input([])).toBe(false)
    expect(input([], { impairments: true }).impairments).toBe(true)
    expect('shareImpairments' in input([])).toBe(false)
    expect(input([], { shareImpairments: true }).shareImpairments).toBe(true)
    expect('contractRevenue' in input([])).toBe(false)
    expect(input([], { contractRegister: null }).contractRevenue).toBeNull()
    const disclosures = { principle: 'successiv' as const, completionMethods: ['utgifter' as const], befarade_forluster: 0 }
    const fixed = { kind: 'fast_pris' as const, tillforlitligt_utfall: true }
    const running = { kind: 'lopande_rakning' as const, tillforlitligt_utfall: true }
    expect(input([], { contractRegister: { contracts: [], disclosures } }).contractRevenue).toBeNull()
    expect(input([], { contractRegister: { contracts: [fixed, running], disclosures } }).contractRevenue).toEqual({
      method: 'successiv',
      fixedPrice: true,
      runningAccount: true,
      completionMethods: ['utgifter'],
      unreliableOutcome: false,
      lossProvision: false,
    })
    expect(input([], { contractRegister: { contracts: [running], disclosures } }).contractRevenue).toMatchObject({
      fixedPrice: false,
      runningAccount: true,
    })
    // 23.23 for an uppdrag till fast pris only, under successiv vinstavräkning only.
    const unreliable = { kind: 'fast_pris' as const, tillforlitligt_utfall: false }
    expect(input([], { contractRegister: { contracts: [unreliable], disclosures } }).contractRevenue?.unreliableOutcome).toBe(true)
    expect(
      input([], { contractRegister: { contracts: [{ ...running, tillforlitligt_utfall: false }], disclosures } }).contractRevenue
        ?.unreliableOutcome,
    ).toBe(false)
    expect(
      input([], { contractRegister: { contracts: [unreliable], disclosures: { ...disclosures, principle: 'fardigstallande' } } })
        .contractRevenue?.unreliableOutcome,
    ).toBe(false)
    expect(
      input([], { contractRegister: { contracts: [fixed], disclosures: { ...disclosures, befarade_forluster: 20_000 } } })
        .contractRevenue?.lossProvision,
    ).toBe(true)
  })

  // K3 23.28: ränta and utdelning the year books as income; a cost among the
  // ränteintäkter accounts (8255 avkastningsskatt) is not income.
  it('reads the ränta and utdelning booked as income, with the dividend accounts the server hands in', () => {
    const credit = (account_number: string, amount: number) => ({ ...row(account_number, 0), period_credit: amount })
    const debit = (account_number: string, amount: number) => ({ ...row(account_number, 0), period_debit: amount })
    const dividends = { isDividendAccount: isReceivedDividendAccount }
    expect('financialIncome' in input([credit('8310', 500)])).toBe(false)
    expect(input([], dividends).financialIncome).toEqual({ interest: false, dividends: false })
    expect(input([credit('8012', 200_000), credit('8310', 500)], dividends).financialIncome).toEqual({ interest: true, dividends: true })
    expect(input([credit('8314', 12)], dividends).financialIncome).toEqual({ interest: true, dividends: false })
    expect(input([debit('8255', 3_000)], dividends).financialIncome).toEqual({ interest: false, dividends: false })
    // An emissionsinsats brings no cash and is no dividend (the kassaflödesanalys's reading).
    expect(input([credit('8016', 5_000)], dividends).financialIncome).toEqual({ interest: false, dividends: false })
    expect(input([credit('8210', 1_000)], dividends).financialIncome?.dividends).toBe(true)
  })

  // A closed year: the full trial balance carries the resultatavslut, which
  // books every result account back to zero against 2099 (year-end-service),
  // as generateTrialBalance reads it with closingEntry 'include'; the
  // reviewer's repro read the holding company's ränta and utdelning as none
  // once its year was closed. What the year booked on the result accounts is
  // read without it ('exclude-final').
  it('reads what the year booked on the result accounts in a closed year as in an open one', () => {
    // The year's verifikat, debit positive.
    const year: ReadonlyArray<readonly [string, number]> = [
      ['3010', -300_000],
      ['3985', -40_000],
      ['7411', 20_000],
      ['8012', -500_000],
      ['8310', -2_000],
      ['1930', 822_000],
    ]
    const resultatavslut = year.filter(([account]) => account >= '3000').map(([account, amount]) => [account, -amount] as const)
    const result = resultatavslut.reduce((sum, [, amount]) => sum + amount, 0)
    const rowsOf = (entries: ReadonlyArray<readonly [string, number]>) => {
      const sums: AccountSums = new Map()
      for (const [account, amount] of entries) addActivity(sums, account, Math.max(amount, 0), Math.max(-amount, 0))
      return buildTrialBalanceRows(new Map(), sums, new Map())
    }
    const preClosing = rowsOf(year)
    const full = rowsOf([...year, ...resultatavslut, ['2099', -result]])
    const read = (tbFullRows: typeof full, tbPreClosingRows: typeof full) =>
      collectDisclosureFacts({
        tbFullRows,
        tbPreClosingRows,
        assets: [],
        equitySpecification: undefined,
        equityBelowHalfShareCapital: false,
        publicCompany: null,
        fixedAssetNoteFromRegister: false,
        publicGrantAccounts: [PUBLIC_GRANT_ACCOUNT_RANGE],
        isDividendAccount: isReceivedDividendAccount,
      })
    const fromResultAccounts = ({ netRevenue, publicGrants, pensions, financialIncome }: DisclosureFacts) => ({
      netRevenue,
      publicGrants,
      pensions,
      financialIncome,
    })
    const closed = read(full, preClosing)
    expect(fromResultAccounts(closed)).toEqual({
      netRevenue: true,
      publicGrants: true,
      pensions: 'premiums',
      financialIncome: { interest: true, dividends: true },
    })
    expect(fromResultAccounts(closed)).toEqual(fromResultAccounts(read(preClosing, preClosing)))
    // The full trial balance shows no net amount on them once the year is closed.
    expect(read(full, full).financialIncome).toEqual({ interest: false, dividends: false })
    const evaluations = evaluateDisclosures(ctx({ facts: closed }))
    expect(evaluations.find((e) => e.id === 'pr.intakter_ranta_utdelning')?.content).toMatch(/^Ränta och utdelning: /)
    expect(evaluations.find((e) => e.id === 'pr.intakter')?.applicability).toBe('applies')
    expect(evaluations.find((e) => e.id === 'pr.bidrag_intakter')?.content).toMatch(/^Offentliga bidrag: /)
    expect(evaluations.find((e) => e.id === 'pr.ersattningar')?.applicability).toBe('applies')
  })

  it('names the assets that often carry temporary differences, for the profile question', () => {
    expect(temporaryDifferenceSignals(facts({ buildingAssets: true }))).toEqual({
      hints: ['företaget har byggnader eller markanläggningar'],
    })
    expect(temporaryDifferenceSignals(facts())).toEqual({ hints: [] })
  })
})
