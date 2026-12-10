import { describe, expect, it } from 'vitest'
import {
  DISCLOSURE_REQUIREMENTS,
  K3_EDITOR_CODES,
  collectDisclosureFacts,
  disclosureIssues,
  evaluateDisclosures,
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

  it('takes the development model from the books when a later phase feeds it', () => {
    const e = evaluateRequirement(
      requirement('pr.utveckling'),
      ctx({ facts: facts({ developmentModel: 'kostnadsforingsmodellen' }) }),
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
    const f = collectDisclosureFacts({
      tbFullRows: [row('1070', 50000), row('1460', 1200), row('1470', 300), row('2094', 0, 100), row('1310', 1000), row('1370', 400)],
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

  it('names the assets that often carry temporary differences, for the profile question', () => {
    expect(temporaryDifferenceSignals(facts({ buildingAssets: true }))).toEqual({
      hints: ['företaget har byggnader eller markanläggningar'],
    })
    expect(temporaryDifferenceSignals(facts())).toEqual({ hints: [] })
  })
})
