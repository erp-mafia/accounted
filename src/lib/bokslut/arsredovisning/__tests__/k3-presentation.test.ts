import { describe, expect, it } from 'vitest'
import { groupPosts, K3_BALANSRAKNING_EGET_KAPITAL_SKULDER, statementSums } from '@/lib/bokslut/ixbrl/document/statements'
import {
  K2_BR_MAPPINGS,
  K2_BR_MAPPINGS_EKONOMISK_FORENING,
  K2_RR_MAPPINGS,
  k2BrPostForAccount,
  mapTrialBalancesToK2,
  type TrialBalanceRowLike,
} from '@/lib/bokslut/ixbrl/k2-mapper'
import { SIGN_RECLASSIFICATION_RULES } from '@/lib/reports/sign-reclassification'
import { buildBrRows, buildRrRows } from '../statement-rows'
import { K3_RR_SPLITS, K3_SPLITS, k3EquityPosts, toK3Presentation } from '../k3-presentation'
import { k2EquityPosts } from '../equity-specification'

function row(account: string, debitNet: number, name = `Konto ${account}`): TrialBalanceRowLike {
  return {
    account_number: account,
    account_name: name,
    closing_debit: debitNet > 0 ? debitNet : 0,
    closing_credit: debitNet < 0 ? -debitNet : 0,
    period_debit: 0,
    period_credit: 0,
  }
}

// A balanced year: assets 1010 dev costs, 1220 inventarier, 1370 deferred tax
// asset, 1640 tax receivable, 1930 bank; equity 2081, 2089, 2096, 2098, 2099;
// provisions 2240, 2250; payables 2440.
const FULL: TrialBalanceRowLike[] = [
  row('1010', 200_000),
  row('1019', -40_000),
  row('1220', 50_000),
  row('1370', 10_000),
  row('1640', 3_000),
  row('1930', 300_000),
  row('2081', -25_000),
  row('2089', -160_000),
  row('2096', -5_000),
  row('2098', -150_000),
  row('2099', -73_000),
  row('2240', -60_000),
  row('2250', -2_000),
  row('2440', -48_000),
]
const PRE_CLOSING: TrialBalanceRowLike[] = [row('3001', -200_000), row('5010', 127_000)]
const YEAR = { full: FULL, preClosing: PRE_CLOSING }

function k2() {
  return mapTrialBalancesToK2(YEAR, null, { legalForm: 'aktiebolag' })
}

/** The fixture year with these rows on top, kept balanced against bank (1930). */
function withRows(rows: TrialBalanceRowLike[]) {
  const debitNet = rows.reduce((sum, r) => sum + r.closing_debit - r.closing_credit, 0)
  const full = [...FULL.filter((r) => r.account_number !== '1930'), ...rows, row('1930', 300_000 - debitNet)]
  return { full, preClosing: PRE_CLOSING }
}

describe('toK3Presentation', () => {
  it('carves K3 posts out of the K2 posts and leaves every total unchanged', () => {
    const base = k2()
    const k3 = toK3Presentation(base, YEAR, null)
    expect(k3.presentation).toBe('k3')
    expect(k3.totals).toMatchObject(base.totals)
    expect(k3.br['BalanseradeUtgifterUtvecklingsarbetenLiknandeArbeten'].current).toBe(160_000)
    expect(k3.br['KoncessionerPatentLicenserVarumarkenLiknandeRattigheter'].current).toBe(0)
    expect(k3.br['UppskjutenSkattefordran'].current).toBe(10_000)
    expect(k3.br['AndraLangfristigaFordringar'].current).toBe(0)
    expect(k3.br['AktuellSkattefodran'].current).toBe(3_000)
    expect(k3.br['FondUtvecklingsutgifter'].current).toBe(160_000)
    expect(k3.br['Reservfond'].current).toBe(0)
    expect(k3.br['FondVerkligtVarde'].current).toBe(5_000)
    expect(k3.br['BalanseratResultat'].current).toBe(150_000)
    expect(k3.br['UppskjutenSkatteskuld'].current).toBe(60_000)
    expect(k3.br['AvsattningarOvrigSkatt'].current).toBe(2_000)
    expect(k3.br['OvrigaAvsattningar'].current).toBe(0)
  })

  it('does not touch the K2 mapping it was given', () => {
    const base = k2()
    const before = JSON.stringify(base)
    toK3Presentation(base, YEAR, null)
    expect(JSON.stringify(base)).toBe(before)
  })

  it('drops the K2 nudge to review 2089 under Reservfond', () => {
    const base = k2()
    expect(base.warnings.some((w) => w.startsWith('Fond för utvecklingsutgifter (2089)'))).toBe(true)
    expect(toK3Presentation(base, YEAR, null).warnings.some((w) => w.startsWith('Fond för utvecklingsutgifter (2089)'))).toBe(false)
  })

  it('treats an overpaid 25xx as aktuell skattefordran', () => {
    const full = [...FULL.filter((r) => r.account_number !== '1640' && r.account_number !== '1930'), row('2518', 8_000), row('2512', -5_000), row('1930', 300_000)]
    // keep the year balanced: 1640 (3 000) out, 25xx net debit 3 000 in
    const k3 = toK3Presentation(mapTrialBalancesToK2({ full, preClosing: PRE_CLOSING }, null), { full, preClosing: PRE_CLOSING }, null)
    expect(k3.br['AktuellSkattefodran'].current).toBe(3_000)
  })

  it('divides färdiga varor och handelsvaror into its two posts, the rounding to the larger one', () => {
    // 1450 100.60 and 1460 200.60 kr: 101 + 201 whole kronor, the K2 post 301.
    const year = withRows([row('1450', 100.6), row('1460', 200.6), row('2440', -301.2)])
    const base = mapTrialBalancesToK2(year, null)
    expect(base.br['LagerFardigaVarorHandelsvaror'].current).toBe(301)
    const k3 = toK3Presentation(base, year, null)
    expect(k3.br['LagerFardigaVaror'].current).toBe(101)
    expect(k3.br['LagerHandelsvaror'].current).toBe(200)
    expect(k3.br['LagerFardigaVarorHandelsvaror'].current).toBe(0)
    expect(k3.totals.varulager).toEqual(base.totals.varulager)
  })

  it('shows handelsvaror alone as its own post', () => {
    const year = withRows([row('1460', 80_000), row('1469', -2_000), row('2440', -78_000)])
    const k3 = toK3Presentation(mapTrialBalancesToK2(year, null), year, null)
    expect(k3.br['LagerHandelsvaror'].current).toBe(78_000)
    expect(k3.br['LagerFardigaVaror'].current).toBe(0)
    expect(k3.br['LagerFardigaVarorHandelsvaror'].current).toBe(0)
  })

  it('keeps färdiga varor och handelsvaror whole when one half has the other sign', () => {
    const year = withRows([row('1450', -5_000), row('1460', 80_000), row('2440', -75_000)])
    const k3 = toK3Presentation(mapTrialBalancesToK2(year, null), year, null)
    expect(k3.br['LagerFardigaVarorHandelsvaror'].current).toBe(75_000)
    expect(k3.br['LagerFardigaVaror'].current).toBe(0)
    expect(k3.br['LagerHandelsvaror'].current).toBe(0)
  })

  it('divides the inventory in both years when one year divides, so the comparison figures compare', () => {
    // 2025 alone would stay whole (handelsvaror against the post's sign);
    // 2024 divides, so 2025 divides too (ÅRL 3 kap. 5 §).
    const year = withRows([row('1450', 50_000), row('1460', -5_000), row('2440', -45_000)])
    const previous = withRows([row('1450', 30_000), row('1460', 20_000), row('2440', -50_000)])
    const base = mapTrialBalancesToK2(year, previous)
    const k3 = toK3Presentation(base, year, previous)
    expect(k3.br['LagerFardigaVaror']).toEqual({ current: 50_000, previous: 30_000 })
    expect(k3.br['LagerHandelsvaror']).toEqual({ current: -5_000, previous: 20_000 })
    expect(k3.br['LagerFardigaVarorHandelsvaror']).toEqual({ current: 0, previous: 0 })
    expect(k3.totals.varulager).toEqual(base.totals.varulager)
    // The other way round: the comparison year alone would stay whole.
    const swapped = toK3Presentation(mapTrialBalancesToK2(previous, year), previous, year)
    expect(swapped.br['LagerHandelsvaror']).toEqual({ current: 20_000, previous: -5_000 })
    expect(swapped.br['LagerFardigaVarorHandelsvaror']).toEqual({ current: 0, previous: 0 })
  })

  it('keeps the inventory whole in both years when neither divides', () => {
    const year = withRows([row('1450', 50_000), row('1460', -5_000), row('2440', -45_000)])
    const previous = withRows([row('1450', -1_000), row('1460', 20_000), row('2440', -19_000)])
    const k3 = toK3Presentation(mapTrialBalancesToK2(year, previous), year, previous)
    expect(k3.br['LagerFardigaVarorHandelsvaror']).toEqual({ current: 45_000, previous: 19_000 })
    expect(k3.br['LagerFardigaVaror']).toEqual({ current: 0, previous: 0 })
    expect(k3.br['LagerHandelsvaror']).toEqual({ current: 0, previous: 0 })
  })

  it('carves ersättningsfonder out of the other untaxed reserves', () => {
    const year = withRows([row('2161', -40_000), row('2196', -10_000), row('1510', 50_000)])
    const base = mapTrialBalancesToK2(year, null)
    expect(base.br['OvrigaObeskattadeReserver'].current).toBe(50_000)
    const k3 = toK3Presentation(base, year, null)
    expect(k3.br['Ersattningsfonder'].current).toBe(40_000)
    expect(k3.br['OvrigaObeskattadeReserver'].current).toBe(10_000)
    expect(k3.totals.obeskattadeReserver).toEqual(base.totals.obeskattadeReserver)
  })

  it('carves ersättningsfonder out whatever the other untaxed reserves hold, the rest keeping its sign', () => {
    // 2196 in debit: the K2 post (7 000) holds less than the fund.
    const year = withRows([row('2161', -10_000), row('2196', 3_000)])
    const base = mapTrialBalancesToK2(year, null)
    expect(base.br['OvrigaObeskattadeReserver'].current).toBe(7_000)
    const k3 = toK3Presentation(base, year, null)
    expect(k3.br['Ersattningsfonder'].current).toBe(10_000)
    expect(k3.br['OvrigaObeskattadeReserver'].current).toBe(-3_000)
    expect(k3.totals.obeskattadeReserver).toEqual(base.totals.obeskattadeReserver)
  })

  it('carves fond för verkligt värde out of a balanserat resultat in loss', () => {
    // 2098 in debit: Balanserat resultat (with 2096) has the other sign.
    const year = withRows([row('2096', -10_000), row('2098', 210_000)])
    const base = mapTrialBalancesToK2(year, null)
    const k3 = toK3Presentation(base, year, null)
    expect(k3.br['FondVerkligtVarde'].current).toBe(15_000)
    expect(k3.br['BalanseratResultat'].current).toBe(-60_000)
    expect(k3.totals.frittEgetKapital).toEqual(base.totals.frittEgetKapital)
  })

  it('gives the mapper’s rounding krona to the part with öre, never to one booked in whole kronor', () => {
    // 2161 1 000.50 and 2440 200.50: the mapper's smoothing lowers the K2
    // post to 1 000, so the fund takes the krona and nothing is left.
    const fund = (extra: TrialBalanceRowLike[]) => {
      const rows = [row('2161', -1_000.5), ...extra, row('2440', -200.5)]
      const debitNet = rows.reduce((sum, r) => sum + r.closing_debit - r.closing_credit, 0)
      const year = { full: [...rows, row('1930', -debitNet)], preClosing: [] }
      return { year, base: mapTrialBalancesToK2(year, year) }
    }
    const alone = fund([])
    expect(alone.base.br['OvrigaObeskattadeReserver']).toEqual({ current: 1_000, previous: 1_000 })
    const k3 = toK3Presentation(alone.base, alone.year, alone.year)
    expect(k3.br['Ersattningsfonder']).toEqual({ current: 1_000, previous: 1_000 })
    expect(k3.br['OvrigaObeskattadeReserver']).toEqual({ current: 0, previous: 0 })
    // With 2196 booked at 5 000 whole kronor beside it, 2196 still prints 5 000.
    const beside = fund([row('2196', -5_000)])
    expect(beside.base.br['OvrigaObeskattadeReserver']).toEqual({ current: 6_000, previous: 6_000 })
    const k3Beside = toK3Presentation(beside.base, beside.year, beside.year)
    expect(k3Beside.br['Ersattningsfonder']).toEqual({ current: 1_000, previous: 1_000 })
    expect(k3Beside.br['OvrigaObeskattadeReserver']).toEqual({ current: 5_000, previous: 5_000 })
  })

  it('rounds a carved-out half krona as the mapper does, leaving no row without an account', () => {
    // 8861 3 000.50 in debit: the mapper's whole kronor are -3 001, away
    // from zero, and the fund's change takes all of them.
    const preClosing = [...PRE_CLOSING, row('8861', 3_000.5)]
    const year = { full: FULL, preClosing }
    const base = mapTrialBalancesToK2(year, null)
    expect(base.rr['OvrigaBokslutsdispositioner'].current).toBe(-3_001)
    const k3 = toK3Presentation(base, year, null)
    expect(k3.rr['ForandringErsattningsfond'].current).toBe(-3_001)
    expect(k3.rr['OvrigaBokslutsdispositioner'].current).toBe(0)
    expect(buildRrRows(k3).map((r) => r.label)).not.toContain('Övriga bokslutsdispositioner')
    // Closed against 2099, the mapper's smoothing moves the post to -3 000:
    // the fund's change, which has the öre, takes that krona too.
    const closed = {
      full: [...FULL.filter((r) => r.account_number !== '2099' && r.account_number !== '1930'), row('2099', -69_999.5), row('1930', 296_999.5)],
      preClosing,
    }
    const closedBase = mapTrialBalancesToK2(closed, null)
    expect(closedBase.rr['OvrigaBokslutsdispositioner'].current).toBe(-3_000)
    const closedK3 = toK3Presentation(closedBase, closed, null)
    expect(closedK3.rr['ForandringErsattningsfond'].current).toBe(-3_000)
    expect(closedK3.rr['OvrigaBokslutsdispositioner'].current).toBe(0)
  })

  it('carves förändring av ersättningsfonder out of the other appropriations, from the pre-closing trial balance', () => {
    // An avsättning to the ersättningsfond (debit 8861) beside a larger credit
    // on 8899: the other appropriations net to a credit, the fund's change is
    // a debit, and it still moves whole.
    const preClosing = [...PRE_CLOSING, row('8861', 30_000), row('8899', -45_000)]
    const year = { full: FULL, preClosing }
    const base = mapTrialBalancesToK2(year, null)
    expect(base.rr['OvrigaBokslutsdispositioner'].current).toBe(15_000)
    const k3 = toK3Presentation(base, year, null)
    expect(k3.rr['ForandringErsattningsfond'].current).toBe(-30_000)
    expect(k3.rr['OvrigaBokslutsdispositioner'].current).toBe(45_000)
    expect(k3.totals.bokslutsdispositioner).toEqual(base.totals.bokslutsdispositioner)
    expect(base.rr['ForandringErsattningsfond']).toBeUndefined()
  })

  it('adds the sums the K3 form prints of its own, both years', () => {
    const year = withRows([
      row('2210', -20_000),
      row('2230', -5_000),
      row('2330', -1_000),
      row('2350', -90_000),
      row('2411', -12_000),
      row('2480', -3_000),
      row('1510', 131_000),
    ])
    const previous = withRows([row('2350', -100_000), row('1510', 100_000)])
    const k3 = toK3Presentation(mapTrialBalancesToK2(year, previous), year, previous)
    expect(k3.totals.avsattningarPensioner).toEqual({ current: 25_000, previous: 0 })
    expect(k3.totals.skulderKreditinstitutLangfristiga).toEqual({ current: 91_000, previous: 100_000 })
    expect(k3.totals.skulderKreditinstitutKortfristiga).toEqual({ current: 15_000, previous: 0 })
    const firstYear = toK3Presentation(mapTrialBalancesToK2(year, null), year, null)
    expect(firstYear.totals.skulderKreditinstitutLangfristiga).toEqual({ current: 91_000, previous: null })
  })
})

describe('aktuell skattefordran', () => {
  /** A year of these balance rows, its equity on 2081 and no result. */
  const year = (rows: TrialBalanceRowLike[]) => {
    const debitNet = rows.reduce((sum, r) => sum + r.closing_debit - r.closing_credit, 0)
    const full = [...rows, row('2081', -Math.round(debitNet * 100) / 100)]
    return { full, preClosing: full }
  }
  const presented = (rows: TrialBalanceRowLike[]) => {
    const pair = year(rows)
    const base = mapTrialBalancesToK2(pair, null)
    return { base, k3: toK3Presentation(base, pair, null) }
  }

  it('takes the mapper’s rounding krona when its balance has öre, so Övriga fordringar prints nothing it does not hold', () => {
    // 1640 1 000.40 and bank 100.30: the assets come to 1 100.70, the posts
    // round to 1 100, and the mapper gives the krona to Övriga fordringar.
    const { base, k3 } = presented([row('1640', 1_000.4), row('1930', 100.3)])
    expect(base.br['OvrigaFordringarKortfristiga'].current).toBe(1_001)
    expect(k3.br['AktuellSkattefodran'].current).toBe(1_001)
    expect(k3.br['OvrigaFordringarKortfristiga'].current).toBe(0)
  })

  it('carves the receivable out when the mapper takes its rounding krona away', () => {
    // 1640 1 000.50 and bank 100.50: the posts round to 1 102 against assets
    // of 1 101, and the mapper lowers Övriga fordringar to 1 000.
    const { base, k3 } = presented([row('1640', 1_000.5), row('1930', 100.5)])
    expect(base.br['OvrigaFordringarKortfristiga'].current).toBe(1_000)
    expect(k3.br['AktuellSkattefodran'].current).toBe(1_000)
    expect(k3.br['OvrigaFordringarKortfristiga'].current).toBe(0)
  })

  it('leaves a receivable booked in whole kronor beside it as booked', () => {
    // 1680 at 5 000 beside the 1640 above: Övriga fordringar prints 5 000, not 4 999.
    const { base, k3 } = presented([row('1640', 1_000.5), row('1680', 5_000), row('1930', 100.5)])
    expect(base.br['OvrigaFordringarKortfristiga'].current).toBe(6_000)
    expect(k3.br['AktuellSkattefodran'].current).toBe(1_000)
    expect(k3.br['OvrigaFordringarKortfristiga'].current).toBe(5_000)
    expect(k3.totals.kortfristigaFordringar).toEqual(base.totals.kortfristigaFordringar)
  })

  it('takes a 1640-1649 account in debit and leaves one in credit with the aktuella skatteskulder', () => {
    const { base, k3 } = presented([row('1641', 500), row('1642', -200), row('1930', 1_000)])
    expect(base.br['Skatteskulder'].current).toBe(200)
    expect(k3.br['AktuellSkattefodran'].current).toBe(500)
    expect(k3.br['OvrigaFordringarKortfristiga'].current).toBe(0)
    expect(k3.br['Skatteskulder'].current).toBe(200)
    const printed = buildBrRows(k3)
    expect(printed.assets.find((r) => r.label === 'Aktuell skattefordran')?.current).toBe(500)
    expect(printed.equityLiabilities.find((r) => r.label === 'Aktuella skatteskulder')?.current).toBe(200)
  })

  it('takes the 25xx only when they net to a debit, and never a VAT receivable', () => {
    // 25xx netting to a credit stays tax owed; 26xx netting to a debit is a
    // momsfordran, which stays in Övriga fordringar.
    const owed = presented([row('1640', 800), row('2512', -3_000), row('2518', 1_000), row('1930', 5_000)])
    expect(owed.k3.br['AktuellSkattefodran'].current).toBe(800)
    expect(owed.k3.br['Skatteskulder'].current).toBe(2_000)
    const vat = presented([row('2611', -1_000), row('2641', 1_500), row('2512', -3_000), row('2518', 5_000), row('1930', 1_000)])
    expect(vat.base.br['OvrigaFordringarKortfristiga'].current).toBe(2_500)
    expect(vat.k3.br['AktuellSkattefodran'].current).toBe(2_000)
    expect(vat.k3.br['OvrigaFordringarKortfristiga'].current).toBe(500)
  })
})

describe('K3_SPLITS', () => {
  const accounts = (ranges: readonly { start: string; end: string }[]) =>
    ranges.flatMap((range) => {
      const out: string[] = []
      for (let n = Number(range.start); n <= Number(range.end); n++) out.push(String(n))
      return out
    })

  it('come out of the K2 post that holds every account in them, in its orientation', () => {
    for (const split of K3_SPLITS) {
      for (const legalForm of ['aktiebolag', 'ekonomisk_forening'] as const) {
        for (const account of accounts(split.ranges)) expect(k2BrPostForAccount(account, legalForm)).toBe(split.from)
      }
      const posts = [...K2_BR_MAPPINGS, ...K2_BR_MAPPINGS_EKONOMISK_FORENING].filter((post) => post.concept === split.from)
      for (const post of posts) expect(post.balance).toBe(split.orientation)
    }
    for (const split of K3_RR_SPLITS) {
      const post = K2_RR_MAPPINGS.find((candidate) => candidate.concept === split.from)
      expect(post?.balance).toBe(split.orientation)
      for (const account of accounts(split.ranges)) {
        expect(post?.ranges.some((range) => account >= range.start && account <= range.end)).toBe(true)
      }
    }
  })

  it('hold no account a sign reclassification moves to another post, so each carves out whole', () => {
    const moved = SIGN_RECLASSIFICATION_RULES.flatMap((rule) => accounts(rule.ranges))
    for (const split of K3_SPLITS) {
      expect(accounts(split.ranges).filter((account) => moved.includes(account))).toEqual([])
    }
  })
})

describe('K3 sums of their own', () => {
  it('add the posts the K3 list prints under each of them', () => {
    const sums = statementSums(K3_BALANSRAKNING_EGET_KAPITAL_SKULDER, () => 'credit')
    for (const total of ['avsattningarPensioner', 'skulderKreditinstitutLangfristiga', 'skulderKreditinstitutKortfristiga'] as const) {
      const sum = sums.find((candidate) => candidate.total === total)
      expect(groupPosts(K3_BALANSRAKNING_EGET_KAPITAL_SKULDER, total)).toEqual(sum?.rows.map((r) => r.concept))
    }
  })
})

describe('buildBrRows with K3 posts', () => {
  it('prints the K3 posts in a K3 report and nothing new in a K2 one', () => {
    const base = k2()
    const k2Rows = buildBrRows(base)
    const k3Rows = buildBrRows(toK3Presentation(base, YEAR, null))
    const labels = (rows: { label: string }[]) => rows.map((r) => r.label)
    const k3Only = [
      'Balanserade utgifter för utvecklingsarbeten och liknande arbeten',
      'Uppskjuten skattefordran',
      'Aktuell skattefordran',
      'Fond för utvecklingsutgifter',
      'Fond för verkligt värde',
      'Uppskjuten skatteskuld',
      'Avsättningar för övriga skatter',
    ]
    for (const label of k3Only) {
      expect(labels([...k3Rows.assets, ...k3Rows.equityLiabilities])).toContain(label)
      expect(labels([...k2Rows.assets, ...k2Rows.equityLiabilities])).not.toContain(label)
    }
    const total = (rows: { label: string; current: number | null }[], label: string) => rows.find((r) => r.label === label)?.current
    expect(total(k3Rows.assets, 'Summa tillgångar')).toBe(total(k2Rows.assets, 'Summa tillgångar'))
    expect(total(k3Rows.equityLiabilities, 'Summa eget kapital')).toBe(total(k2Rows.equityLiabilities, 'Summa eget kapital'))
  })

  it('prints the K3 sums of their own under their headings, and only in a K3 report', () => {
    const year = withRows([row('2210', -20_000), row('2230', -5_000), row('2480', -3_000), row('1510', 28_000)])
    const base = mapTrialBalancesToK2(year, null)
    const k3Rows = buildBrRows(toK3Presentation(base, year, null)).equityLiabilities
    const k2Rows = buildBrRows(base).equityLiabilities
    const at = (label: string) => k3Rows.findIndex((r) => r.label === label)
    const pensions = k3Rows.slice(at('Avsättningar för pensioner och liknande förpliktelser'), at('Uppskjuten skatteskuld'))
    expect(pensions.map((r) => [r.label, r.current])).toEqual([
      ['Avsättningar för pensioner och liknande förpliktelser', null],
      ['Avsättningar för pensioner och liknande förpliktelser enligt tryggandelagen', 20_000],
      ['Övriga avsättningar för pensioner och liknande förpliktelser', 5_000],
      ['Summa avsättningar för pensioner och liknande förpliktelser', 25_000],
    ])
    expect(k3Rows.find((r) => r.label === 'Summa skulder till kreditinstitut')?.current).toBe(3_000)
    // No long-term debt to a kreditinstitut: that heading and sum print nothing.
    expect(k3Rows.filter((r) => r.label === 'Skulder till kreditinstitut')).toHaveLength(1)
    expect(k2Rows.map((r) => r.label)).not.toContain('Summa avsättningar för pensioner och liknande förpliktelser')
    expect(k2Rows.map((r) => r.label)).not.toContain('Summa skulder till kreditinstitut')
  })

  it('prints the rows of a K3 group whose posts net to 0, as K2 prints them', () => {
    const year = withRows([row('2410', -10_000), row('2480', 10_000), row('2161', -10_000), row('2196', 10_000)])
    const base = mapTrialBalancesToK2(year, null)
    const k3Rows = buildBrRows(toK3Presentation(base, year, null)).equityLiabilities
    const k2Rows = buildBrRows(base).equityLiabilities
    const printed = (rows: { label: string; current: number | null }[]) => rows.map((r) => [r.label, r.current])
    expect(printed(k2Rows)).toEqual(
      expect.arrayContaining([
        ['Övriga skulder till kreditinstitut', 10_000],
        ['Checkräkningskredit', -10_000],
      ]),
    )
    const at = (label: string) => k3Rows.findIndex((r) => r.label === label)
    expect(printed(k3Rows.slice(at('Kortfristiga skulder'), at('Kortfristiga skulder') + 5))).toEqual([
      ['Kortfristiga skulder', null],
      ['Skulder till kreditinstitut', null],
      ['Checkräkningskredit', -10_000],
      ['Övriga skulder till kreditinstitut', 10_000],
      ['Summa skulder till kreditinstitut', 0],
    ])
    // The fund carved out against a reserve in debit: the section nets to 0
    // and still prints both.
    expect(printed(k3Rows.slice(at('Obeskattade reserver'), at('Summa obeskattade reserver') + 1))).toEqual([
      ['Obeskattade reserver', null],
      ['Ersättningsfonder', 10_000],
      ['Andra obeskattade reserver', -10_000],
      ['Summa obeskattade reserver', 0],
    ])
  })

  it('prints both pension posts when they net to 0 beside another provision', () => {
    // 2210 in credit 10 000 against 2230 in debit 10 000; the fixture's
    // 2240 and 2250 keep Avsättningar printed.
    const year = withRows([row('2210', -10_000), row('2230', 10_000)])
    const k3Rows = buildBrRows(toK3Presentation(mapTrialBalancesToK2(year, null), year, null)).equityLiabilities
    const at = (label: string) => k3Rows.findIndex((r) => r.label === label)
    expect(k3Rows.slice(at('Avsättningar för pensioner och liknande förpliktelser'), at('Uppskjuten skatteskuld')).map((r) => [r.label, r.current])).toEqual([
      ['Avsättningar för pensioner och liknande förpliktelser', null],
      ['Avsättningar för pensioner och liknande förpliktelser enligt tryggandelagen', 10_000],
      ['Övriga avsättningar för pensioner och liknande förpliktelser', -10_000],
      ['Summa avsättningar för pensioner och liknande förpliktelser', 0],
    ])
  })

  it('prints the posts of a K3 sum the totals do not carry as the section’s own, so none is lost', () => {
    const year = withRows([row('2210', -20_000), row('2350', -90_000), row('2480', -3_000), row('1510', 113_000)])
    const base = mapTrialBalancesToK2(year, null)
    // The K3 lists over the K2 totals: an input built from the K2 posts.
    const rows = buildBrRows({ ...base, presentation: 'k3' }).equityLiabilities
    const printed = rows.map((r) => [r.label, r.current])
    expect(printed).toEqual(
      expect.arrayContaining([
        ['Avsättningar för pensioner och liknande förpliktelser enligt tryggandelagen', 20_000],
        ['Övriga skulder till kreditinstitut', 90_000],
        ['Checkräkningskredit', 3_000],
      ]),
    )
    expect(rows.map((r) => r.label)).not.toContain('Skulder till kreditinstitut')
    expect(rows.map((r) => r.label)).not.toContain('Summa avsättningar för pensioner och liknande förpliktelser')
  })
})

describe('buildRrRows with K3 posts', () => {
  it('prints förändring av ersättningsfonder in a K3 report and nothing new in a K2 one', () => {
    const preClosing = [...PRE_CLOSING, row('8861', 30_000), row('8899', -45_000)]
    const year = { full: FULL, preClosing }
    const base = mapTrialBalancesToK2(year, null)
    const k3Rows = buildRrRows(toK3Presentation(base, year, null))
    const k2Rows = buildRrRows(base)
    expect(k3Rows.find((r) => r.label === 'Förändring av ersättningsfonder')?.current).toBe(-30_000)
    expect(k3Rows.find((r) => r.label === 'Övriga bokslutsdispositioner')?.current).toBe(45_000)
    expect(k2Rows.map((r) => r.label)).not.toContain('Förändring av ersättningsfonder')
    expect(k2Rows.find((r) => r.label === 'Övriga bokslutsdispositioner')?.current).toBe(15_000)
    const result = (rows: { label: string; current: number | null }[]) => rows.find((r) => r.label === 'Årets resultat')?.current
    expect(result(k3Rows)).toBe(result(k2Rows))
  })

  it('prints förändring av ersättningsfonder and the other appropriations when they net to 0', () => {
    // 8861 in debit 30 000 against 8899 in credit 30 000: the K2 post is 0.
    const preClosing = [...PRE_CLOSING, row('8861', 30_000), row('8899', -30_000)]
    const year = { full: FULL, preClosing }
    const base = mapTrialBalancesToK2(year, null)
    expect(base.rr['OvrigaBokslutsdispositioner'].current).toBe(0)
    const k3Rows = buildRrRows(toK3Presentation(base, year, null))
    const at = (label: string) => k3Rows.findIndex((r) => r.label === label)
    expect(k3Rows.slice(at('Bokslutsdispositioner'), at('Summa bokslutsdispositioner') + 1).map((r) => [r.label, r.current])).toEqual([
      ['Bokslutsdispositioner', null],
      ['Förändring av ersättningsfonder', -30_000],
      ['Övriga bokslutsdispositioner', 30_000],
      ['Summa bokslutsdispositioner', 0],
    ])
  })
})

describe('k3EquityPosts', () => {
  it('gives 2089 and 2096 their own posts and takes them out of Reservfond and Balanserat resultat', () => {
    const posts = k3EquityPosts('aktiebolag')
    expect(posts.map((p) => p.concept)).toEqual([
      'Aktiekapital',
      'EjRegistreratAktiekapital',
      'OverkursfondBunden',
      'Uppskrivningsfond',
      'Reservfond',
      'FondUtvecklingsutgifter',
      'Overkursfond',
      'FondVerkligtVarde',
      'BalanseratResultat',
      'AretsResultatEgetKapital',
    ])
    const ranges = (concept: string) => posts.find((p) => p.concept === concept)!.ranges
    expect(ranges('Reservfond')).toEqual([
      { start: '2083', end: '2084' },
      { start: '2086', end: '2086' },
      { start: '2088', end: '2088' },
    ])
    expect(ranges('BalanseratResultat')).toEqual([
      { start: '2090', end: '2095' },
      { start: '2098', end: '2098' },
    ])
    // K2 is untouched.
    expect(k2EquityPosts('aktiebolag').find((p) => p.concept === 'Reservfond')!.ranges).toContainEqual({ start: '2088', end: '2089' })
  })
})
