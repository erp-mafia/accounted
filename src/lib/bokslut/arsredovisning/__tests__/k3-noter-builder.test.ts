import { describe, it, expect } from 'vitest'
import {
  buildK3RedovisningsPrinciper,
  buildUppskjutenSkattNot,
  depreciatesPerComponent,
  depreciationPrincipleAssets,
} from '../k3-noter-builder'
import { depreciationPrinciples } from '../anlaggningstillgangar-note'
import type { Asset, AssetComponent } from '@/types'

/** Default: no komponentavskrivning, no legacy 2240 balance. */
function principles(
  overrides: Partial<{
    hasComponents: boolean
    deferredTax: 'none' | 'recognized' | 'unknown'
    deferredTaxSides: { liability: boolean; asset: boolean }
    hasCapitalizedLease: boolean
  }> = {},
) {
  return buildK3RedovisningsPrinciper({
    hasComponents: false,
    deferredTax: 'none',
    hasCapitalizedLease: false,
    ...overrides,
  })
}

describe('buildK3RedovisningsPrinciper', () => {
  it('always includes the K3 framework citation and the standard policy paragraphs', () => {
    const note = principles()
    expect(note.number).toBe(1)
    expect(note.title).toBe('Redovisnings- och värderingsprinciper')
    expect(note.body).toContain('BFNAR 2012:1')
    expect(note.body).toContain('Uppskjuten skatt')
    expect(note.body).toContain('Intäktsredovisning')
    expect(note.body).toContain('Leasing')
    expect(note.body).toContain('Finansiella instrument')
  })

  it('describes uppskjuten skatt per K3 29.37: not separately recognised in juridisk person', () => {
    const note = principles()
    // The engine books NO deferred tax on obeskattade reserver (K3 29.37:
    // gross in juridisk person; the split belongs to koncernredovisning).
    // The note states that policy and must not claim balansrakningsmetoden
    // or any recognised uppskjuten skatteskuld on the reserves.
    expect(note.body).toContain('särredovisas inte i juridisk person')
    expect(note.body).toContain('inklusive uppskjuten skatteskuld')
    expect(note.body).not.toMatch(/balansräkningsmetoden/)
    expect(note.body).not.toMatch(/temporära skillnader mellan redovisade och skattemässiga värden/)
    // With no 2240 balance the note must not reference one.
    expect(note.body).not.toMatch(/2240/)
  })

  it('discloses the recognised 2240 liability instead when the books carry one', () => {
    const note = principles({ deferredTax: 'recognized' })
    expect(note.body).toContain('konto 2240')
    expect(note.body).toContain('Uppskjutna skatter')
    // The gross-reserve claim is the OTHER branch: keeping it here would
    // deny the liability disclosed two notes down.
    expect(note.body).not.toContain('särredovisas inte')
    // The builder cannot know how an imported or legacy provision was
    // measured, so the paragraph asserts no rate and no origin.
    expect(note.body).not.toMatch(/20,6/)
    expect(note.body).not.toMatch(/beräknad/)
  })

  it('does not attribute the recognised 2240 balance to obeskattade reserver', () => {
    // deriveLatentTaxMovement reads the 2240 and 8940 balances and nothing
    // else. Under K3 that account carries deferred tax on ALL temporary
    // differences (k2-vs-k3.md:11-13), so where the balance came from is
    // exactly what this builder cannot establish.
    const note = principles({ deferredTax: 'recognized' })
    expect(note.body).toContain('Uppskjuten skatteskuld redovisas på konto 2240')
    expect(note.body).not.toContain('hänförlig till obeskattade reserver')
  })

  it('describes leasing as expensed operational leases under the K3 20.29 juridisk-person exemption', () => {
    const note = principles()
    expect(note.body).toContain('operationella leasingavtal')
    expect(note.body).toContain('kostnadsförs linjärt')
    // The blanket operational treatment is only available to a juridisk
    // person (K3 punkt 20.29); it is not the general K3 rule, so the note
    // must state the basis it relies on.
    expect(note.body).toContain('juridisk person')
    expect(note.body).toContain('K3 punkt 20.29')
    // It must NOT assert anything about the entity's group obligations: the
    // same document emits a Koncernforhallanden note when a parent is set.
    expect(note.body).not.toMatch(/koncernredovisning upprättas inte/)
    // No code capitalizes leases, so the note must not assert that finance
    // leases are recognized as assets with a corresponding liability.
    expect(note.body).not.toMatch(/anläggningstillgång med motsvarande skuld/)
  })

  it('drops the blanket operational claim when the books carry leased assets', () => {
    const note = principles({ hasCapitalizedLease: true })
    // A balansrakning carrying an anlaggningskonto the company's own chart
    // names as leased contradicts "samtliga leasingavtal redovisas som
    // operationella", so that claim and the 20.29 basis for it must both
    // disappear; the paragraph describes what is booked instead.
    expect(note.body).not.toMatch(/Samtliga leasingavtal/)
    expect(note.body).not.toMatch(/20\.29/)
    expect(note.body).toContain('leasade tillgångar')
    expect(note.body).toContain('kostnadsförs linjärt')
  })

  it('prints NO deferred-tax paragraph when the figures could not be read', () => {
    const note = principles({ deferredTax: 'unknown' })
    // Every available wording is a statement about how THIS document reports
    // the reserves, and on the read-failure path there are no figures to state
    // it from: the gross wording is the denial phrased positively, not a
    // weaker claim. So the paragraph is omitted entirely; build-data has
    // already pushed a warning that the note could not be computed.
    expect(note.body).not.toMatch(/Uppskjuten skatt/)
    expect(note.body).not.toMatch(/29\.37/)
    expect(note.body).not.toMatch(/uppskjuten skatteskuld/)
    expect(note.body).not.toMatch(/2240/)
    // The rest of the policy note is unaffected.
    expect(note.body).toContain('BFNAR 2012:1')
    expect(note.body).toContain('Intäktsredovisning')
    expect(note.body).toContain('Leasing')
    expect(note.body).toContain('Finansiella instrument')
  })

  it('says mark is not depreciated when the books hold mark, and only then', () => {
    expect(principles().body).not.toContain('Mark skrivs inte av.')
    expect(buildK3RedovisningsPrinciper({ hasComponents: false, deferredTax: 'none', hasCapitalizedLease: false, holdsLand: true }).body).toContain(
      'Avskrivning sker linjärt över tillgångens bedömda nyttjandeperiod. Mark skrivs inte av.',
    )
  })

  it('OMITS the komponentavskrivning paragraph when no asset has components', () => {
    const note = principles()
    expect(note.body).not.toMatch(/Komponentavskrivning/)
  })

  it('INCLUDES the komponentavskrivning paragraph when an asset has components', () => {
    const note = principles({ hasComponents: true })
    expect(note.body).toMatch(/Komponentavskrivning/)
    expect(note.body).toMatch(/betydande komponenter/)
  })

  it('carries each paragraph with the concept the iXBRL document tags it with, the body their text', () => {
    const note = principles({ hasComponents: true })
    expect(note.conceptTexts?.map((part) => [part.concept, part.text.split(' ').slice(0, 2).join(' ')])).toEqual([
      ['RedovisningsVarderingsprinciper', 'Årsredovisningen är'],
      ['RedovisningsVarderingsprinciper', 'Värderingsprinciper: Tillgångar'],
      ['RedovisningsprinciperAvskrivningMateriellaAnlaggningstillgangar', 'Materiella anläggningstillgångar'],
      ['RedovisningsprinciperAvskrivningMateriellaAnlaggningstillgangar', 'Komponentavskrivning: Materiella'],
      ['RedovisningsprinciperSkatter', 'Uppskjuten skatt:'],
      ['RedovisningsprinciperIntakter', 'Intäktsredovisning: Intäkter'],
      ['RedovisningsprinciperLeasing', 'Leasing: Samtliga'],
      ['RedovisningsprinciperFinansiellaInstrument', 'Finansiella instrument:'],
    ])
    expect(note.body).toBe(note.conceptTexts?.map((part) => part.text).join('\n\n'))
  })

  it('tags the framework and the general valuation sentence as the general principles and the depreciation of materiella anläggningstillgångar with its own concept, as K3 example 3 does', () => {
    const note = buildK3RedovisningsPrinciper({ hasComponents: false, deferredTax: 'none', hasCapitalizedLease: false, holdsLand: true })
    const textsOf = (concept: string) =>
      note.conceptTexts?.filter((part) => part.concept === concept).map((part) => part.text)
    expect(textsOf('RedovisningsVarderingsprinciper')).toEqual([
      'Årsredovisningen är upprättad i enlighet med Årsredovisningslagen (1995:1554) och Bokföringsnämndens allmänna råd BFNAR 2012:1 Årsredovisning och koncernredovisning (K3).',
      'Värderingsprinciper: Tillgångar och skulder värderas till anskaffningsvärde om inget annat anges.',
    ])
    expect(textsOf('RedovisningsprinciperAvskrivningMateriellaAnlaggningstillgangar')).toEqual([
      'Materiella anläggningstillgångar redovisas till anskaffningsvärde med avdrag för ackumulerade avskrivningar och eventuella nedskrivningar. Avskrivning sker linjärt över tillgångens bedömda nyttjandeperiod. Mark skrivs inte av.',
    ])
  })

  it('carries no Skatter part when the deferred-tax paragraph is left out', () => {
    const note = principles({ deferredTax: 'unknown' })
    expect(note.conceptTexts?.map((part) => part.concept)).not.toContain('RedovisningsprinciperSkatter')
    expect(note.body).toBe(note.conceptTexts?.map((part) => part.text).join('\n\n'))
  })
})

describe('K3 noter: the two deferred-tax notes never contradict each other', () => {
  it('company WITH a 1370 fordran: the policy names the posts the books carry', () => {
    const both = principles({ deferredTax: 'recognized', deferredTaxSides: { liability: true, asset: true } })
    expect(both.body).toContain('Uppskjuten skatteskuld redovisas på konto 2240 och uppskjuten skattefordran på konto 1370.')
    const assetOnly = principles({ deferredTax: 'recognized', deferredTaxSides: { liability: false, asset: true } })
    expect(assetOnly.body).toContain('Uppskjuten skattefordran redovisas på konto 1370.')
    expect(assetOnly.body).not.toContain('2240')
    expect(assetOnly.body).not.toContain('särredovisas inte')
  })

  it('company WITHOUT a legacy 2240 balance: policy denies the split and no movement note exists', () => {
    // build-data omits buildUppskjutenSkattNot entirely when the trial
    // balance has no 2240/8940 activity, so the only deferred-tax statement
    // in the document is the policy paragraph.
    const note = principles({ deferredTax: 'none' })
    expect(note.body).toContain(
      'Uppskjuten skatt hänförlig till obeskattade reserver särredovisas inte i juridisk person',
    )
    expect(note.body).not.toMatch(/2240/)
    expect(note.body).not.toMatch(/8940/)
  })

  it('company WITH a 2240 balance: policy paragraph and movement note tell one story', () => {
    const policy = principles({ deferredTax: 'recognized' })
    const movement = buildUppskjutenSkattNot({
      noteNumber: 4,
      liability: { opening: 50_000, change: 20_600, closing: 70_600 },
      asset: null,
      expense: 20_600,
    })
    // Both notes recognise the same liability on the same account, and
    // neither says where the balance came from: the caller sees 2240/8940
    // only, and K3 puts every temporary difference on 2240.
    expect(policy.body).toContain('konto 2240')
    expect(movement.body).toContain('konto 2240')
    expect(policy.body).not.toContain('hänförlig till obeskattade reserver')
    expect(movement.body).not.toContain('hänförlig till obeskattade reserver')
    // The policy paragraph must NOT carry the denial while the movement note
    // discloses exactly that split: that is the contradiction this pins.
    expect(policy.body).not.toContain('särredovisas inte')
    expect(policy.body).not.toContain(
      'obeskattade reserver redovisas inklusive uppskjuten skatteskuld',
    )
    // Neither note asserts a measurement rate for a balance whose origin
    // (K3 disposition, legacy posting, SIE import) the builder cannot see.
    expect(policy.body).not.toMatch(/20,6/)
    expect(movement.body).not.toMatch(/20,6/)
  })
})

describe('buildUppskjutenSkattNot', () => {
  it('renders opening + change + closing line in the body', () => {
    const note = buildUppskjutenSkattNot({
      noteNumber: 4,
      liability: { opening: 50_000, change: 20_600, closing: 70_600 },
      asset: null,
      expense: 20_600,
    })
    expect(note.number).toBe(4)
    expect(note.title).toBe('Uppskjutna skatter')
    // sv-SE thousand separator uses non-breaking space (\u00A0)
    expect(note.body).toMatch(/Ingående saldo.*50/)
    expect(note.body).toMatch(/Årets förändring.*20/)
    expect(note.body).toMatch(/Utgående saldo.*70/)
  })

  it('handles zero values without producing NaN strings', () => {
    const note = buildUppskjutenSkattNot({
      noteNumber: 2,
      liability: { opening: 0, change: 0, closing: 0 },
      asset: null,
      expense: 0,
    })
    expect(note.body).not.toMatch(/NaN/)
    expect(note.body).toMatch(/0 kr/)
  })

  it('handles a negative change (återföring)', () => {
    const note = buildUppskjutenSkattNot({
      noteNumber: 3,
      liability: { opening: 70_600, change: -10_000, closing: 60_600 },
      asset: null,
      expense: -10_000,
    })
    // Swedish locale formats negative numbers with the Unicode minus sign
    // (U+2212), not the ASCII hyphen-minus: match either to be robust.
    expect(note.body).toMatch(/[-−]10/)
    expect(note.body).toMatch(/Ingående saldo.*70/)
    expect(note.body).toMatch(/Utgående saldo.*60/)
  })

  it('discloses an uppskjuten skattefordran on 1370 next to the skuld, each tying opening + change to closing', () => {
    const note = buildUppskjutenSkattNot({
      noteNumber: 4,
      liability: { opening: 50_000, change: 10_000, closing: 60_000 },
      asset: { opening: 0, change: 30_900, closing: 30_900 },
      // 8940: the skuld grew 10 000 (a cost), the fordran 30 900 (income).
      expense: -20_900,
    })
    expect(note.body).toContain('konto 2240')
    expect(note.body).toContain('konto 1370')
    expect(note.body).toMatch(/Uppskjuten skattefordran\nIngående saldo \(1370\): 0 kr\nÅrets förändring: 30\s900 kr\nUtgående saldo \(1370\): 30\s900 kr/)
    expect(note.body).toMatch(/Uppskjuten skatteskuld\nIngående saldo \(2240\): 50\s000 kr\nÅrets förändring: 10\s000 kr\nUtgående saldo \(2240\): 60\s000 kr/)
    expect(note.body).toMatch(/\(8940\): \u221220\s900 kr/)
  })

  it('shows what moved the posts outside the resultaträkning, such as the K3 transition voucher', () => {
    // First K3 year: the transition voucher books a 30 900 fordran against
    // equity on the first day; the year's 8940 then adds 5 000 to it.
    const note = buildUppskjutenSkattNot({
      noteNumber: 4,
      liability: null,
      asset: { opening: 0, change: 35_900, closing: 35_900 },
      expense: -5_000,
    })
    expect(note.body).toMatch(/\(8940\): \u22125\s000 kr/)
    expect(note.body).toMatch(/inte redovisats i resultaträkningen \(till exempel mot eget kapital vid övergången till K3\): \u221230\s900 kr/)
  })

  it('names no post when only 8940 moved within the year', () => {
    const note = buildUppskjutenSkattNot({
      noteNumber: 4,
      liability: null,
      asset: null,
      expense: 0,
    })
    expect(note.body).toContain('Balansräkningen har ingen uppskjuten skatteskuld eller skattefordran')
    expect(note.body).not.toContain('2240')
    expect(note.body).not.toContain('inte redovisats i resultaträkningen')
    const policy = principles({ deferredTax: 'recognized', deferredTaxSides: { liability: false, asset: false } })
    expect(policy.body).toContain('Årets uppskjutna skatt redovisas i resultaträkningen')
    expect(policy.body).not.toContain('2240')
  })

  it('discloses a fordran alone without inventing a skuld', () => {
    const note = buildUppskjutenSkattNot({
      noteNumber: 4,
      liability: null,
      asset: { opening: 10_000, change: -2_000, closing: 8_000 },
      expense: 2_000,
    })
    expect(note.body).toContain('Posten avser uppskjuten skattefordran redovisad på konto 1370.')
    expect(note.body).not.toContain('2240')
    expect(note.body).not.toContain('skatteskuld')
  })

  it('reports the balance without claiming a rate or an origin it cannot verify', () => {
    const note = buildUppskjutenSkattNot({
      noteNumber: 1,
      liability: { opening: 50_000, change: 0, closing: 50_000 },
      asset: null,
      expense: 0,
    })
    expect(note.body).toContain('konto 2240')
    // A balance can come from the K3 disposition, a legacy posting or an SIE
    // import measured at 22 or 21,4 percent: asserting 20,6 percent would be
    // a claim about numbers this builder did not produce.
    expect(note.body).not.toMatch(/20,6/)
    expect(note.body).not.toMatch(/skattesats/)
    // Same for provenance: 2240 is K3's account for every temporary
    // difference (k2-vs-k3.md:11-13), and the caller reads only the balance.
    expect(note.body).not.toContain('obeskattade reserver')
  })
})

describe('depreciationPrincipleAssets (the K3 "Avskrivningar" note)', () => {
  const asset = (overrides: Partial<Asset>): Asset =>
    ({
      id: 'a1',
      name: 'Kontorshus',
      category: 'building',
      acquisition_date: '2020-01-01',
      acquisition_cost: 1_000_000,
      salvage_value: 0,
      useful_life_months: 600,
      disposed_at: null,
      bas_asset_account: '1110',
      k3_components: null,
      ...overrides,
    }) as Asset
  const component = (overrides: Partial<AssetComponent>): AssetComponent =>
    ({
      id: 'c1',
      asset_id: 'a1',
      name: 'Stomme',
      cost: 800_000,
      useful_life_months: 1200,
      salvage_value: 0,
      acquisition_date: '2020-01-01',
      depreciation_start_date: null,
      opening_accumulated_depreciation: 0,
      opening_depreciation_date: null,
      replaces_component_id: null,
      derecognised_at: null,
      derecognition_journal_entry_id: null,
      derecognition_depreciation: 0,
      sort_order: 0,
      created_at: '2020-01-01T00:00:00Z',
      ...overrides,
    }) as AssetComponent

  it('reads a component asset as its components on the books in the year, each with its own useful life (K3 17.4, 17.23)', () => {
    const building = asset({
      components: [
        component({ id: 'c1', name: 'Stomme', useful_life_months: 1200 }),
        component({ id: 'c2', name: 'Tak', useful_life_months: 360, sort_order: 1 }),
        // Replaced during the year: depreciated until then, a grund of the year's avskrivningar.
        component({ id: 'c3', name: 'Fönster', useful_life_months: 240, derecognised_at: '2025-06-30', sort_order: 2 }),
        // Its replacement.
        component({ id: 'c4', name: 'Fönster', useful_life_months: 300, acquisition_date: '2025-06-30', sort_order: 3 }),
        // Bought after the balance sheet date.
        component({ id: 'c5', name: 'Hiss', useful_life_months: 180, acquisition_date: '2026-02-01', sort_order: 4 }),
        // Replaced before the year: not depreciated in it.
        component({ id: 'c6', name: 'Hiss', useful_life_months: 120, derecognised_at: '2024-12-31', sort_order: 5 }),
      ],
    })
    const read = depreciationPrincipleAssets([building], '2025-01-01', '2025-12-31')
    expect(read.map((row) => row.useful_life_months)).toEqual([1200, 360, 240, 300])
    expect(read.every((row) => row.category === 'building' && row.bas_asset_account === '1110')).toBe(true)
    expect(depreciationPrinciples(read).rows).toEqual([{ label: 'Byggnader', period: '20-100 år', post: null }])
  })

  it('reads a component without a useful life as mark: not depreciated, never "0 år" (K3 17.13)', () => {
    const building = asset({
      components: [
        component({ id: 'c1', name: 'Stomme', useful_life_months: 1200 }),
        component({ id: 'c2', name: 'Mark', useful_life_months: null, sort_order: 1 }),
      ],
    })
    const principles = depreciationPrinciples(depreciationPrincipleAssets([building], '2025-01-01', '2025-12-31'))
    expect(principles.rows).toEqual([{ label: 'Byggnader', period: '100 år', post: null }])
    expect(principles.holdsLand).toBe(true)
  })

  it('reads a plain asset with its own useful life, the projection of active components when no rows were read', () => {
    expect(depreciationPrincipleAssets([asset({ category: 'equipment', useful_life_months: 60, bas_asset_account: '1220' })], '2025-01-01', '2025-12-31'))
      .toEqual([{ category: 'equipment', useful_life_months: 60, disposed_at: null, bas_asset_account: '1220' }])
    const projected = asset({ k3_components: [{ component_id: 'c1', name: 'Stomme', cost: 1_000_000, useful_life_months: 1200 }] })
    expect(depreciationPrincipleAssets([projected], '2025-01-01', '2025-12-31').map((row) => row.useful_life_months)).toEqual([1200])
  })

  it('gives note 1 the paragraph on komponentavskrivning by the same rule: components on the books in the year, an asset sold in it included', () => {
    const withComponents = (overrides: Partial<Asset>) => asset({ components: [component({ id: 'c1' })], ...overrides })
    const inYear = (assets: Asset[]) => depreciatesPerComponent(assets, '2025-01-01', '2025-12-31')
    expect(inYear([withComponents({ disposed_at: '2025-06-30' })])).toBe(true)
    expect(inYear([withComponents({ disposed_at: '2024-12-31' })])).toBe(false)
    expect(inYear([withComponents({ acquisition_date: '2026-01-15' })])).toBe(false)
    // Its only component replaced before the year: the asset is read as itself.
    expect(inYear([asset({ components: [component({ derecognised_at: '2024-12-31' })] })])).toBe(false)
    expect(inYear([asset({})])).toBe(false)
  })

  it('prints a useful life that is not whole years in months when asked, whole years as before', () => {
    // K3: a component may be depreciated over a few months (k3-components.ts).
    const building = asset({
      components: [component({ id: 'c1', useful_life_months: 3 }), component({ id: 'c2', useful_life_months: 600, sort_order: 1 })],
    })
    const read = depreciationPrincipleAssets([building], '2025-01-01', '2025-12-31')
    expect(depreciationPrinciples(read, undefined, 'years-or-months').rows).toEqual([
      { label: 'Byggnader', period: '3 månader-50 år', post: null },
    ])
    const period = (months: number[], format?: 'years' | 'years-or-months') =>
      depreciationPrinciples(months.map((m) => ({ category: 'equipment', useful_life_months: m, disposed_at: null })), undefined, format)
        .rows[0].period
    expect(period([3], 'years-or-months')).toBe('3 månader')
    expect(period([1], 'years-or-months')).toBe('1 månad')
    expect(period([18, 30], 'years-or-months')).toBe('18-30 månader')
    expect(period([60], 'years-or-months')).toBe('5 år')
    expect(period([36, 60], 'years-or-months')).toBe('3-5 år')
    expect(period([60, 66], 'years-or-months')).toBe('5 år-66 månader')
    // The K2 note keeps whole years, rounded, as it always has.
    expect(period([18])).toBe('2 år')
    expect(period([36, 60])).toBe('3-5 år')
  })

  it('reads the assets on the books in the year: not bought after it, not sold before it; one sold in it was depreciated in it (ÅRL 5 kap. 8 § andra stycket)', () => {
    const read = depreciationPrincipleAssets(
      [
        asset({ id: 'later', acquisition_date: '2026-01-15' }),
        asset({ id: 'sold-before', disposed_at: '2024-12-31', useful_life_months: 300 }),
        asset({ id: 'sold', disposed_at: '2025-06-01', category: 'vehicle', useful_life_months: 96, bas_asset_account: '1240' }),
        asset({ id: 'sold-after', disposed_at: '2026-03-01', useful_life_months: 120 }),
      ],
      '2025-01-01',
      '2025-12-31',
    )
    expect(read).toEqual([
      { category: 'vehicle', useful_life_months: 96, disposed_at: null, bas_asset_account: '1240' },
      { category: 'building', useful_life_months: 120, disposed_at: null, bas_asset_account: '1110' },
    ])
  })
})
