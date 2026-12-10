import { describe, it, expect } from 'vitest'
import {
  buildK3RedovisningsPrinciper,
  depreciatesPerComponent,
  depreciationPrincipleAssets,
  financialInstrumentHoldings,
  K3_CURRENT_TAX_PRINCIPLE,
  K3_DEFERRED_TAX_PRINCIPLE,
  type FinancialInstrumentHoldings,
} from '../k3-noter-builder'
import { depreciationPrinciples } from '../anlaggningstillgangar-note'
import { k3BrPostForAccount, toK3Presentation } from '../k3-presentation'
import { mapTrialBalancesToK2, type TrialBalanceRowLike } from '@/lib/bokslut/ixbrl/k2-mapper'
import type { Asset, AssetComponent } from '@/types'

/** Default: no komponentavskrivning, no leased assets. */
function principles(
  overrides: Partial<{
    hasComponents: boolean
    hasCapitalizedLease: boolean
  }> = {},
) {
  return buildK3RedovisningsPrinciper({
    hasComponents: false,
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
    expect(note.body).toContain('Aktuell skatt')
    expect(note.body).toContain('Uppskjuten skatt')
    expect(note.body).toContain('Leasing')
    expect(note.body).toContain('Finansiella instrument')
  })

  // The intäkter principle is the matrix's (pr.intakter), built from the
  // person's answer: the builder claims no recognition rule for every
  // business (K3 23.8's risker och fördelar are a rule for varor only).
  it('states no intäkter principle of its own', () => {
    const note = principles()
    expect(note.body).not.toMatch(/Intäktsredovisning|risker och förmåner|risker och fördelar/)
    expect(note.conceptTexts?.some((part) => part.concept === 'RedovisningsprinciperIntakter')).toBe(false)
  })

  it('states the K3 chapter 29 principle for aktuell skatt right before uppskjuten skatt', () => {
    const paragraphs = principles().body.split('\n\n')
    expect(paragraphs).toContain(K3_CURRENT_TAX_PRINCIPLE)
    expect(paragraphs.indexOf(K3_CURRENT_TAX_PRINCIPLE) + 1).toBe(paragraphs.indexOf(K3_DEFERRED_TAX_PRINCIPLE))
    // 29.3, 29.4, 29.8 and 29.9.
    expect(K3_CURRENT_TAX_PRINCIPLE).toContain('Skattekostnaden består av aktuell skatt och uppskjuten skatt.')
    expect(K3_CURRENT_TAX_PRINCIPLE).toContain('den del av tidigare räkenskapsårs inkomstskatt som ännu inte har redovisats')
    expect(K3_CURRENT_TAX_PRINCIPLE).toContain('till det sannolika beloppet enligt de skattesatser och skatteregler som gäller på balansdagen och nuvärdeberäknas inte')
    expect(K3_CURRENT_TAX_PRINCIPLE).toContain('redovisas direkt mot eget kapital')
  })

  it('states the K3 chapter 29 principle for uppskjuten skatt, in K3\'s own terms', () => {
    const note = principles()
    expect(note.body.split('\n\n')).toContain(K3_DEFERRED_TAX_PRINCIPLE)
    // 29.14: a temporary difference is the carrying amount against the tax value.
    expect(note.body).toContain('skillnader mellan redovisat och skattemässigt värde på tillgångar och skulder')
    // 29.19 a, b and c.
    expect(note.body).toContain('En uppskjuten skatteskuld redovisas för skattepliktiga temporära skillnader')
    expect(note.body).toContain('en uppskjuten skattefordran för avdragsgilla temporära skillnader')
    expect(note.body).toContain('möjligheten att i framtiden använda skattemässiga underskottsavdrag')
    // 29.29: the fordran at most what will probably be recovered.
    expect(note.body).toContain('högst det belopp som sannolikt kommer att återvinnas')
    // 29.25: decided rates, not discounted.
    expect(note.body).toContain('beslutade före balansdagen och nuvärdeberäknas inte')
    // 29.22: changes through the resultaträkning unless they belong in equity.
    expect(note.body).toContain('redovisas i resultaträkningen om de inte är hänförliga till en post som redovisas i eget kapital')
    // 29.37: the reserves gross in juridisk person.
    expect(note.body).toContain('obeskattade reserver redovisas med bruttobeloppet i balansräkningen')
  })

  it('states the method, not the books: no account, no note on uppskjuten skatt, no name K3 does not use', () => {
    const note = principles()
    // A mindre företag gives no note on uppskjuten skatt (ÅRL 5 kap. 36 §
    // and K3 29.34-29.36 are for större företag), so nothing points at one.
    expect(note.body).not.toMatch(/Uppskjutna skatter/)
    expect(note.body).not.toMatch(/framgår av noten/)
    // The document names the posts, never the accounts behind them.
    expect(note.body).not.toMatch(/2240|1370|8940|konto/)
    // K3 describes the method without naming it.
    expect(note.body).not.toMatch(/balansräkningsmetoden/)
  })

  it('puts the tax paragraphs between the asset principles and Leasing', () => {
    const paragraphs = principles({ hasComponents: true }).body.split('\n\n')
    const at = (prefix: string) => paragraphs.findIndex((paragraph) => paragraph.startsWith(prefix))
    expect(at('Komponentavskrivning:')).toBeLessThan(at('Aktuell skatt:'))
    expect(at('Aktuell skatt:')).toBeLessThan(at('Uppskjuten skatt:'))
    expect(at('Uppskjuten skatt:')).toBeLessThan(at('Leasing:'))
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

  it('says mark is not depreciated when the books hold mark, and only then', () => {
    expect(principles().body).not.toContain('Mark skrivs inte av.')
    expect(buildK3RedovisningsPrinciper({ hasComponents: false, hasCapitalizedLease: false, holdsLand: true }).body).toContain(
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
      ['RedovisningsprinciperSkatter', 'Aktuell skatt:'],
      ['RedovisningsprinciperSkatter', 'Uppskjuten skatt:'],
      ['RedovisningsprinciperLeasing', 'Leasing: Samtliga'],
      ['RedovisningsprinciperFinansiellaInstrument', 'Finansiella instrument:'],
    ])
    expect(note.body).toBe(note.conceptTexts?.map((part) => part.text).join('\n\n'))
  })

  it('tags the framework and the general valuation sentence as the general principles and the depreciation of materiella anläggningstillgångar with its own concept, as K3 example 3 does', () => {
    const note = buildK3RedovisningsPrinciper({ hasComponents: false, hasCapitalizedLease: false, holdsLand: true })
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

  it('carries aktuell and uppskjuten skatt as its two Skatter parts, side by side, whatever the books hold', () => {
    const note = principles({ hasCapitalizedLease: true })
    expect(note.conceptTexts?.filter((part) => part.concept === 'RedovisningsprinciperSkatter').map((part) => part.text)).toEqual([
      K3_CURRENT_TAX_PRINCIPLE,
      K3_DEFERRED_TAX_PRINCIPLE,
    ])
    expect(note.body).toBe(note.conceptTexts?.map((part) => part.text).join('\n\n'))
  })
})

describe('the finansiella instrument principle (K3 kapitel 11)', () => {
  const none: FinancialInstrumentHoldings = {
    tradeReceivables: false,
    shortTermInvestments: false,
    longTermSecurities: false,
    longTermReceivables: false,
    longTermLiabilities: false,
  }
  const paragraph = (held?: Partial<FinancialInstrumentHoldings>) =>
    buildK3RedovisningsPrinciper({
      hasComponents: false,
      hasCapitalizedLease: false,
      ...(held ? { financialInstruments: { ...none, ...held } } : {}),
    }).conceptTexts?.find((part) => part.concept === 'RedovisningsprinciperFinansiellaInstrument')?.text

  it('states chapter 11 and when an instrument is taken up, and nothing of what the books do not hold', () => {
    for (const text of [paragraph(), paragraph({})]) {
      expect(text).toBe(
        'Finansiella instrument: Finansiella instrument värderas utifrån anskaffningsvärdet enligt K3 kapitel 11. En finansiell tillgång eller finansiell skuld tas upp i balansräkningen när företaget blir part i instrumentets avtalsmässiga villkor.',
      )
      // The old text said every other instrument was at upplupet anskaffningsvärde.
      expect(text).not.toMatch(/upplupet anskaffningsvärde|Kundfordringar|transaktionskostnader/)
    }
  })

  it('names each kind of instrument the books hold, with what chapter 11 and ÅRL 4 kap. say of it', () => {
    expect(paragraph({ tradeReceivables: true })).toContain('Kundfordringar värderas till det belopp som beräknas inflyta, med hänsyn till befarade förluster.')
    expect(paragraph({ shortTermInvestments: true })).toContain(
      'Kortfristiga placeringar värderas till det lägsta av anskaffningsvärdet och nettoförsäljningsvärdet på balansdagen.',
    )
    expect(paragraph({ longTermSecurities: true })).toContain(
      'Långfristiga värdepappersinnehav värderas utifrån anskaffningsvärdet med avdrag för eventuella nedskrivningar.',
    )
    expect(paragraph({ longTermReceivables: true })).toContain('Långfristiga fordringar värderas till upplupet anskaffningsvärde.')
    expect(paragraph({ longTermLiabilities: true })).toContain('Långfristiga skulder värderas till upplupet anskaffningsvärde.')
    expect(paragraph({ longTermReceivables: true, longTermLiabilities: true })).toContain(
      'Långfristiga fordringar och långfristiga skulder värderas till upplupet anskaffningsvärde.',
    )
  })

  const row = (account_number: string, opening: number, closing: number) => ({
    account_number,
    opening_debit: opening > 0 ? opening : 0,
    opening_credit: opening < 0 ? -opening : 0,
    closing_debit: closing > 0 ? closing : 0,
    closing_credit: closing < 0 ? -closing : 0,
  })

  // The balance sheet as the K3 report prints it: this year's balances and
  // the previous year's, whose closing is this year's opening.
  const holdings = (rows: ReturnType<typeof row>[]) => {
    const year = (amount: (r: ReturnType<typeof row>) => number) => ({
      full: rows.map(
        (r): TrialBalanceRowLike => ({
          account_number: r.account_number,
          account_name: `Konto ${r.account_number}`,
          closing_debit: Math.max(amount(r), 0),
          closing_credit: Math.max(-amount(r), 0),
          period_debit: 0,
          period_credit: 0,
        }),
      ),
      preClosing: [],
    })
    const current = year((r) => r.closing_debit - r.closing_credit)
    const previous = year((r) => r.opening_debit - r.opening_credit)
    const k3 = toK3Presentation(mapTrialBalancesToK2(current, previous, { legalForm: 'aktiebolag' }), current, previous)
    return financialInstrumentHoldings(rows, {
      postOfAccount: (account) => k3BrPostForAccount(account, 'aktiebolag'),
      post: (concept) => k3.br[concept],
    })
  }

  it('reads the holdings from the balance sheet posts at the start or the end of the year', () => {
    expect(holdings([])).toEqual(none)
    expect(
      holdings([
        row('1510', 0, 12_000),
        row('1810', 5_000, 0),
        row('1351', 0, 0),
        row('1380', 0, 1),
        row('2350', -200_000, -150_000),
      ]),
    ).toEqual({ ...none, tradeReceivables: true, shortTermInvestments: true, longTermReceivables: true, longTermLiabilities: true })
    expect(holdings([row('1354', 10_000, 10_000)]).longTermSecurities).toBe(true)
    expect(holdings([row('2321', 0, -500_000)]).longTermLiabilities).toBe(true)
  })

  // The reviewer's repro: each sentence names a post the balance sheet has.
  it('names a kind only when the balance sheet prints its post', () => {
    // 1580 is an övrig fordran and 1560 a fordran hos koncernföretag: no Kundfordringar post.
    expect(holdings([row('1580', 0, 8_000)]).tradeReceivables).toBe(false)
    expect(holdings([row('1560', 0, 8_000)]).tradeReceivables).toBe(false)
    // Andelar i koncernföretag held short term are outside chapter 11 (K3 11.2 a).
    expect(holdings([row('1860', 0, 40_000)]).shortTermInvestments).toBe(false)
    // A balance the post rounds to 0 kronor prints no post.
    expect(holdings([row('1510', 0, 0.3)]).tradeReceivables).toBe(false)
    // K3's own post for uppskjuten skattefordran is no långfristig fordran.
    expect(holdings([row('1370', 0, 10_000)]).longTermReceivables).toBe(false)
  })

  it('leaves derivat and kapitalförsäkring out of what is at upplupet anskaffningsvärde (K3 11.2 k, 11.22, 11.23)', () => {
    expect(holdings([row('1384', 1_000, 1_000), row('1385', 50_000, 60_000)]).longTermReceivables).toBe(false)
    expect(holdings([row('1360', 0, 25_000)]).longTermReceivables).toBe(true)
    expect(holdings([row('2396', -3_000, -2_000)]).longTermLiabilities).toBe(false)
    // Beside a fordran the sentence describes, the post prints and the sentence follows.
    expect(holdings([row('1385', 50_000, 60_000), row('1380', 0, 2_000)]).longTermReceivables).toBe(true)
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
