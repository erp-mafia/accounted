import { describe, it, expect } from 'vitest'
import {
  anyAssetHasComponents,
  buildK3RedovisningsPrinciper,
  buildMateriellaAnlaggningsNot,
  buildUppskjutenSkattNot,
} from '../k3-noter-builder'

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

describe('buildMateriellaAnlaggningsNot', () => {
  it('returns null when there are no tangible assets', () => {
    const note = buildMateriellaAnlaggningsNot({
      noteNumber: 5,
      assets: [],
    })
    expect(note).toBeNull()
  })

  it('returns null when only immaterial assets exist (they belong in a separate note)', () => {
    const note = buildMateriellaAnlaggningsNot({
      noteNumber: 5,
      assets: [
        {
          name: 'Software License',
          category: 'immaterial',
          acquisition_date: '2025-01-01',
          acquisition_cost: 50_000,
          k3_components: null,
          disposed_at: null,
          useful_life_months: 60,
        },
      ],
    })
    expect(note).toBeNull()
  })

  it('emits the avskrivningstider summary for tangible assets without components', () => {
    const note = buildMateriellaAnlaggningsNot({
      noteNumber: 3,
      assets: [
        {
          name: 'Macbook Pro',
          category: 'computer',
          acquisition_date: '2025-01-01',
          acquisition_cost: 30_000,
          k3_components: null,
          disposed_at: null,
          useful_life_months: 36, // 3 år
        },
        {
          name: 'Skrivbord',
          category: 'equipment',
          acquisition_date: '2025-01-01',
          acquisition_cost: 5_000,
          k3_components: null,
          disposed_at: null,
          useful_life_months: 60, // 5 år
        },
      ],
    })
    expect(note).not.toBeNull()
    expect(note!.title).toBe('Materiella anläggningstillgångar')
    expect(note!.body).toMatch(/Datorer: 3 år/)
    expect(note!.body).toMatch(/Inventarier: 5 år/)
    // Should NOT mention komponentuppdelning since no components were given
    expect(note!.body).not.toMatch(/Komponentuppdelning/)
  })

  it('names a förbättringsutgift på annans fastighet in the avskrivningstider summary', () => {
    const note = buildMateriellaAnlaggningsNot({
      noteNumber: 3,
      assets: [
        {
          name: 'Ombyggnad hyrd lokal',
          category: 'leasehold_improvement',
          acquisition_date: '2025-01-01',
          acquisition_cost: 120_000,
          k3_components: null,
          disposed_at: null,
          useful_life_months: 84,
        },
      ],
    })
    expect(note!.body).toMatch(/Förbättringsutgifter på annans fastighet: 7 år/)
  })

  it('renders per-component sub-totals when an asset has K3 components', () => {
    const note = buildMateriellaAnlaggningsNot({
      noteNumber: 3,
      assets: [
        {
          name: 'Lokalbyggnad Sjövägen 12',
          category: 'building',
          acquisition_date: '2020-01-01',
          acquisition_cost: 5_000_000,
          k3_components: [
            {
              name: 'Stomme',
              acquisition_cost: 3_000_000,
              accumulated_depreciation: 300_000,
              useful_life_months: 600, // 50 år
            },
            {
              name: 'Tak',
              acquisition_cost: 800_000,
              accumulated_depreciation: 200_000,
              useful_life_months: 360, // 30 år
            },
            {
              name: 'Installationer',
              acquisition_cost: 1_200_000,
              accumulated_depreciation: 600_000,
              useful_life_months: 240, // 20 år
            },
          ],
          disposed_at: null,
          useful_life_months: 600,
        },
      ],
    })
    expect(note).not.toBeNull()
    expect(note!.body).toMatch(/Komponentuppdelning/)
    expect(note!.body).toMatch(/Stomme/)
    expect(note!.body).toMatch(/Tak/)
    expect(note!.body).toMatch(/Installationer/)
    // Per-component totals must reconcile: 3,000,000 + 800,000 + 1,200,000 = 5,000,000
    // Look for the summary line
    expect(note!.body).toMatch(/Summa:/)
    // Total acquisition cost text (with sv-SE separator)
    // Just confirm 5 000 000 appears as a sub-total somewhere
    expect(note!.body).toMatch(/5\s?000\s?000/)
  })

  // F3: mark has no useful life; the filed note may never read "0 år" for it.
  it('states that mark is not depreciated instead of giving it an avskrivningstid', () => {
    const land = {
      name: 'Tomt Sjövägen 12',
      category: 'land',
      acquisition_date: '2020-01-01',
      acquisition_cost: 900_000,
      k3_components: null,
      disposed_at: null,
      useful_life_months: 0,
    }
    const only = buildMateriellaAnlaggningsNot({ noteNumber: 3, assets: [land] })
    expect(only?.body).toContain('Mark skrivs inte av.')
    expect(only?.body).not.toMatch(/: 0 år|land|Avskrivningstider/)

    const withBuilding = buildMateriellaAnlaggningsNot({
      noteNumber: 3,
      assets: [land, { ...land, name: 'Kontorshus', category: 'building', useful_life_months: 600 }],
    })
    expect(withBuilding?.body).toMatch(/Byggnader: 50 år/)
    expect(withBuilding?.body).toContain('Mark skrivs inte av.')
    expect(withBuilding?.body).not.toMatch(/: 0 år/)
  })

  it('gives a mark component no avskrivningstid either', () => {
    const note = buildMateriellaAnlaggningsNot({
      noteNumber: 3,
      assets: [
        {
          name: 'Kontorshus',
          category: 'building',
          acquisition_date: '2020-01-01',
          acquisition_cost: 1_000_000,
          k3_components: [
            { name: 'Stomme', acquisition_cost: 900_000, accumulated_depreciation: 90_000, useful_life_months: 1200 },
            { name: 'Mark', acquisition_cost: 100_000, accumulated_depreciation: 0, useful_life_months: 0 },
          ],
          disposed_at: null,
          useful_life_months: 1200,
        },
      ],
    })
    expect(note?.body).toMatch(/Mark: .*\(skrivs inte av\)/)
    expect(note?.body).not.toMatch(/avskrivningstid 0 år/)
  })

  it('skips disposed assets in the calculation', () => {
    const note = buildMateriellaAnlaggningsNot({
      noteNumber: 3,
      assets: [
        {
          name: 'Old Macbook',
          category: 'computer',
          acquisition_date: '2020-01-01',
          acquisition_cost: 20_000,
          k3_components: null,
          disposed_at: '2025-06-01',
          useful_life_months: 36,
        },
      ],
    })
    expect(note).toBeNull()
  })
})

describe('anyAssetHasComponents', () => {
  it('returns false for empty array', () => {
    expect(anyAssetHasComponents([])).toBe(false)
  })

  it('returns false when no asset has a components array', () => {
    expect(
      anyAssetHasComponents([
        {
          name: 'X',
          category: 'computer',
          acquisition_date: '2025-01-01',
          acquisition_cost: 1000,
          k3_components: null,
          disposed_at: null,
          useful_life_months: 36,
        },
      ]),
    ).toBe(false)
  })

  it('returns true when at least one asset has a valid components array', () => {
    expect(
      anyAssetHasComponents([
        {
          name: 'Y',
          category: 'building',
          acquisition_date: '2025-01-01',
          acquisition_cost: 1_000_000,
          k3_components: [
            {
              name: 'Stomme',
              acquisition_cost: 800_000,
              accumulated_depreciation: 0,
              useful_life_months: 600,
            },
          ],
          disposed_at: null,
          useful_life_months: 600,
        },
      ]),
    ).toBe(true)
  })

  it('ignores disposed assets when checking for components', () => {
    expect(
      anyAssetHasComponents([
        {
          name: 'Sold Building',
          category: 'building',
          acquisition_date: '2020-01-01',
          acquisition_cost: 1_000_000,
          k3_components: [
            {
              name: 'Stomme',
              acquisition_cost: 800_000,
              accumulated_depreciation: 0,
              useful_life_months: 600,
            },
          ],
          disposed_at: '2025-06-01',
          useful_life_months: 600,
        },
      ]),
    ).toBe(false)
  })

  it('rejects malformed component payloads (typeguard)', () => {
    expect(
      anyAssetHasComponents([
        {
          name: 'Bad data',
          category: 'building',
          acquisition_date: '2025-01-01',
          acquisition_cost: 1_000_000,
          // Missing required fields
          k3_components: [{ name: 'Stomme' }],
          disposed_at: null,
          useful_life_months: 600,
        },
      ]),
    ).toBe(false)
  })
})
