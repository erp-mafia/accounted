import { describe, it, expect } from 'vitest'
import {
  depreciationPrincipleLines,
  depreciationPrinciples,
  isDepreciationPrincipleRow,
  holdsWriteDowns,
  _buildRollforwardForTests,
  type AnlaggningAsset,
} from '../anlaggningstillgangar-note'

const PERIOD_START = '2025-01-01'
const PERIOD_END = '2025-12-31'

// Depreciation figures are resolved upstream (asset-note-figures.ts) from
// posted schedules; this suite supplies them and pins the aggregation and
// formatting only. The exact-amount assertions replace the old approximate
// bands: the builder must pass figures through verbatim.
function makeAsset(overrides: Partial<AnlaggningAsset> = {}): AnlaggningAsset {
  return {
    category: 'equipment',
    acquisition_date: '2024-01-01',
    acquisition_cost: 60_000,
    salvage_value: 0,
    useful_life_months: 60,
    disposed_at: null,
    figures: { ibAck: 0, aretsAvskrivning: 0, avgaendeAck: 0 },
    ...overrides,
  }
}

describe('buildRollforward: the roll-forward per group', () => {
  it('skips assets disposed before the period', () => {
    const rows = _buildRollforwardForTests(
      [
        makeAsset({
          acquisition_date: '2020-01-01',
          acquisition_cost: 100_000,
          disposed_at: '2024-12-31',
          figures: { ibAck: 100_000, aretsAvskrivning: 0, avgaendeAck: 0 },
        }),
      ],
      PERIOD_START,
      PERIOD_END,
    )
    expect(rows).toEqual([])
  })

  it('records IB anskaffningsvärde and booked depreciation for assets acquired before the period', () => {
    const rows = _buildRollforwardForTests(
      [
        makeAsset({
          figures: { ibAck: 12_000, aretsAvskrivning: 12_000, avgaendeAck: 0 },
        }),
      ],
      PERIOD_START,
      PERIOD_END,
    )
    expect(rows).toHaveLength(1)
    const r = rows[0]
    expect(r.ibAnskaffning).toBe(60_000)
    expect(r.tillkommande).toBe(0)
    expect(r.ubAnskaffning).toBe(60_000)
    expect(r.ibAck).toBe(12_000)
    expect(r.aretsAvskrivning).toBe(12_000)
    expect(r.ubAck).toBe(24_000)
    expect(r.ubRedovisat).toBe(36_000)
  })

  it('rounds exact half-öre figures with roundOre, not by their binary representation', () => {
    const rows = _buildRollforwardForTests(
      [
        makeAsset({
          acquisition_cost: 10.075,
          figures: { ibAck: 0, aretsAvskrivning: 1.005, avgaendeAck: 0 },
        }),
      ],
      PERIOD_START,
      PERIOD_END,
    )
    const r = rows[0]
    expect(r.ibAnskaffning).toBe(10.08)
    expect(r.ubAnskaffning).toBe(10.08)
    expect(r.aretsAvskrivning).toBe(1.01)
    expect(r.ubAck).toBe(1.01)
  })

  it('records tillkommande for assets acquired during the period without any IB ack', () => {
    const rows = _buildRollforwardForTests(
      [
        makeAsset({
          acquisition_date: '2025-07-01',
          figures: { ibAck: 999, aretsAvskrivning: 6_049, avgaendeAck: 0 },
        }),
      ],
      PERIOD_START,
      PERIOD_END,
    )
    expect(rows).toHaveLength(1)
    const r = rows[0]
    expect(r.ibAnskaffning).toBe(0)
    expect(r.tillkommande).toBe(60_000)
    // ibAck only accrues for assets acquired before the period, even if the
    // upstream figure carried a nonzero value.
    expect(r.ibAck).toBe(0)
    expect(r.aretsAvskrivning).toBe(6_049)
  })

  it('records avgående and the reversed accumulated depreciation for in-period disposals', () => {
    const rows = _buildRollforwardForTests(
      [
        makeAsset({
          acquisition_date: '2023-01-01',
          disposed_at: '2025-06-30',
          figures: { ibAck: 24_000, aretsAvskrivning: 5_951, avgaendeAck: 29_951 },
        }),
      ],
      PERIOD_START,
      PERIOD_END,
    )
    expect(rows).toHaveLength(1)
    const r = rows[0]
    expect(r.ibAnskaffning).toBe(60_000)
    expect(r.avgaende).toBe(60_000)
    expect(r.ubAnskaffning).toBe(0)
    expect(r.avgaendeAck).toBe(29_951)
    expect(r.ubAck).toBe(0)
    expect(r.ubRedovisat).toBe(0)
  })

  it('groups multiple assets in the same category', () => {
    const rows = _buildRollforwardForTests(
      [
        makeAsset({
          figures: { ibAck: 12_000, aretsAvskrivning: 12_000, avgaendeAck: 0 },
        }),
        makeAsset({
          acquisition_date: '2025-01-01',
          acquisition_cost: 40_000,
          figures: { ibAck: 0, aretsAvskrivning: 8_000, avgaendeAck: 0 },
        }),
      ],
      PERIOD_START,
      PERIOD_END,
    )
    expect(rows).toHaveLength(1)
    const r = rows[0]
    expect(r.ibAnskaffning).toBe(60_000)
    expect(r.tillkommande).toBe(40_000)
    expect(r.ubAnskaffning).toBe(100_000)
    expect(r.aretsAvskrivning).toBe(20_000)
    expect(r.ubAck).toBe(32_000)
  })

  it('separates categories', () => {
    const rows = _buildRollforwardForTests(
      [
        makeAsset({
          figures: { ibAck: 12_000, aretsAvskrivning: 12_000, avgaendeAck: 0 },
        }),
        makeAsset({
          category: 'computer',
          acquisition_cost: 20_000,
          useful_life_months: 36,
          figures: { ibAck: 6_667, aretsAvskrivning: 6_667, avgaendeAck: 0 },
        }),
      ],
      PERIOD_START,
      PERIOD_END,
    )
    expect(rows).toHaveLength(2)
    expect(rows.find((r) => r.category === 'equipment')?.ibAnskaffning).toBe(60_000)
    expect(rows.find((r) => r.category === 'computer')?.ibAnskaffning).toBe(20_000)
  })

  it('passes upstream figures through verbatim without recomputing', () => {
    // Deliberately "impossible" figures for the asset's schedule: the
    // builder must not derive anything from cost/life/dates on its own.
    const rows = _buildRollforwardForTests(
      [
        makeAsset({
          figures: { ibAck: 1_234.56, aretsAvskrivning: 7_890.12, avgaendeAck: 0 },
        }),
      ],
      PERIOD_START,
      PERIOD_END,
    )
    expect(rows[0].ibAck).toBe(1_234.56)
    expect(rows[0].aretsAvskrivning).toBe(7_890.12)
    expect(rows[0].ubAck).toBe(9_124.68)
  })

  it('caps at the depreciable base only via upstream figures (fully depreciated asset)', () => {
    const rows = _buildRollforwardForTests(
      [
        makeAsset({
          acquisition_date: '2010-01-01',
          figures: { ibAck: 60_000, aretsAvskrivning: 0, avgaendeAck: 0 },
        }),
      ],
      PERIOD_START,
      PERIOD_END,
    )
    expect(rows[0].ibAck).toBe(60_000)
    expect(rows[0].aretsAvskrivning).toBe(0)
    expect(rows[0].ubAck).toBe(60_000)
    expect(rows[0].ubRedovisat).toBe(0)
  })
})

describe('depreciationPrinciples (the K2 Avskrivningar note)', () => {
  const lines = (assets: Parameters<typeof depreciationPrinciples>[0]) => depreciationPrincipleLines(depreciationPrinciples(assets))

  // F3: "• land: 0 år" under "Avskrivningar görs linjärt" reached the filed
  // K2 document.
  it('states that mark is not depreciated instead of listing it with 0 år', () => {
    expect(
      lines([
        { category: 'building', useful_life_months: 600, disposed_at: null },
        { category: 'land', useful_life_months: 0, disposed_at: null },
        { category: 'equipment', useful_life_months: 60, disposed_at: null },
      ]),
    ).toEqual([
      'Avskrivningar görs linjärt över bedömd nyttjandeperiod:',
      '• Byggnader: 50 år',
      '• Inventarier: 5 år',
      'Mark skrivs inte av.',
    ])
    expect(lines([{ category: 'land', useful_life_months: 0, disposed_at: null }])).toEqual(['Mark skrivs inte av.'])
    expect(lines([{ category: 'land', useful_life_months: 0, disposed_at: '2025-03-01' }])).toEqual([])
  })

  it('gives a category one row with the span of its periods, and leaves disposed assets out', () => {
    expect(
      depreciationPrinciples([
        { category: 'computer', useful_life_months: 36, disposed_at: null },
        { category: 'computer', useful_life_months: 60, disposed_at: null },
        { category: 'computer', useful_life_months: 120, disposed_at: '2025-03-01' },
      ]),
    ).toEqual({ rows: [{ label: 'Datorer', period: '3-5 år', post: null }], holdsLand: false })
  })

  describe('per balance sheet post', () => {
    const posts = {
      postOfAccount: (account: string) => (account < '1220' ? 'MaskinerAndraTekniskaAnlaggningar' : 'InventarierVerktygInstallationer'),
      labelOfPost: (post: string) => (post === 'MaskinerAndraTekniskaAnlaggningar' ? 'Maskiner och andra tekniska anläggningar' : 'Inventarier, verktyg och installationer'),
    }

    it('names the post each row is booked on', () => {
      expect(
        depreciationPrinciples(
          [
            { category: 'machinery', useful_life_months: 120, disposed_at: null, bas_asset_account: '1210' },
            { category: 'equipment', useful_life_months: 60, disposed_at: null, bas_asset_account: '1220' },
            { category: 'computer', useful_life_months: 36, disposed_at: null, bas_asset_account: '1250' },
          ],
          posts,
        ).rows,
      ).toEqual([
        { label: 'Maskiner', period: '10 år', post: 'MaskinerAndraTekniskaAnlaggningar' },
        { label: 'Inventarier', period: '5 år', post: 'InventarierVerktygInstallationer' },
        { label: 'Datorer', period: '3 år', post: 'InventarierVerktygInstallationer' },
      ])
    })

    it('splits a category booked on two posts into a row per post, each named with its post', () => {
      const principles = depreciationPrinciples(
        [
          { category: 'vehicle', useful_life_months: 60, disposed_at: null, bas_asset_account: '1215' },
          { category: 'vehicle', useful_life_months: 96, disposed_at: null, bas_asset_account: '1240' },
        ],
        posts,
      )
      expect(principles.rows).toEqual([
        { label: 'Fordon (Maskiner och andra tekniska anläggningar)', period: '5 år', post: 'MaskinerAndraTekniskaAnlaggningar' },
        { label: 'Fordon (Inventarier, verktyg och installationer)', period: '8 år', post: 'InventarierVerktygInstallationer' },
      ])
      expect(depreciationPrincipleLines(principles)).toEqual([
        'Avskrivningar görs linjärt över bedömd nyttjandeperiod:',
        '• Fordon (Maskiner och andra tekniska anläggningar): 5 år',
        '• Fordon (Inventarier, verktyg och installationer): 8 år',
      ])
    })

    it('keeps an asset without an account in a post as a row without one', () => {
      expect(
        depreciationPrinciples([{ category: 'equipment', useful_life_months: 60, disposed_at: null }], posts).rows,
      ).toEqual([{ label: 'Inventarier', period: '5 år', post: null }])
    })
  })

  it('tells a row of the text from its other lines', () => {
    expect(isDepreciationPrincipleRow('• Inventarier: 5 år')).toBe(true)
    expect(isDepreciationPrincipleRow('Avskrivningar görs linjärt över bedömd nyttjandeperiod:')).toBe(false)
    expect(isDepreciationPrincipleRow('Mark skrivs inte av.')).toBe(false)
  })
})

describe('buildRollforward: write-downs (ÅRL 5:8 § p. 5)', () => {
  const movement = (over: Partial<{ opening: number; writtenDown: number; reversed: number; disposed: number; closing: number }>) => ({
    opening: 0,
    writtenDown: 0,
    reversed: 0,
    disposed: 0,
    closing: 0,
    ...over,
  })

  it('carries the year\'s write-down and reversal, and takes them off the redovisat värde', () => {
    const assets = [
      makeAsset({
        category: 'machinery',
        acquisition_cost: 200_000,
        figures: { ibAck: 40_000, aretsAvskrivning: 20_000, avgaendeAck: 0 },
        writeDowns: movement({ opening: 10_000, writtenDown: 30_000, reversed: 5_000, closing: 35_000 }),
      }),
    ]
    const [row] = _buildRollforwardForTests(assets, PERIOD_START, PERIOD_END)
    expect(row).toMatchObject({ ibNed: 10_000, aretsNed: 30_000, aterfordaNed: 5_000, ubNed: 35_000 })
    // 200 000 - 60 000 - 35 000
    expect(row.ubRedovisat).toBe(105_000)
    expect(holdsWriteDowns(assets)).toBe(true)
  })

  it('takes a disposed asset\'s write-downs off with it', () => {
    const [row] = _buildRollforwardForTests(
      [
        makeAsset({
          disposed_at: '2025-09-30',
          figures: { ibAck: 12_000, aretsAvskrivning: 9_000, avgaendeAck: 21_000 },
          writeDowns: movement({ opening: 8_000, disposed: 8_000 }),
        }),
      ],
      PERIOD_START,
      PERIOD_END,
    )
    expect(row).toMatchObject({ avgaendeNed: 8_000, ubNed: 0, ubRedovisat: 0 })
  })

  it('holds no write-downs for a group without any', () => {
    const assets = [makeAsset({ writeDowns: movement({}) })]
    expect(_buildRollforwardForTests(assets, PERIOD_START, PERIOD_END)[0]).toMatchObject({ ibNed: 0, aretsNed: 0, ubNed: 0 })
    expect(holdsWriteDowns(assets)).toBe(false)
  })
})
