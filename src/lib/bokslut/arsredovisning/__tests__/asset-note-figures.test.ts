import { describe, it, expect } from 'vitest'
import { createLedgerFakeDb, type LedgerRow } from '@/tests/ledger-fake-db'
import type { ComponentSplitRow } from '@/lib/bokslut/assets/component-history'
import { proposeAnnualPostings } from '@/lib/bokslut/assets/depreciation-engine'
import {
  componentsAsAssets,
  computeAssetNoteFigures,
  noteAsset,
  type PostedScheduleRow,
  type PeriodLike,
  type TransitionSplitOpening,
} from '../asset-note-figures'
import type { Asset, AssetComponent } from '@/types'

const FP2023: PeriodLike = { id: 'fp2023', period_start: '2023-01-01', period_end: '2023-12-31' }
const FP2024: PeriodLike = { id: 'fp2024', period_start: '2024-01-01', period_end: '2024-12-31' }
const FP2025: PeriodLike = { id: 'fp2025', period_start: '2025-01-01', period_end: '2025-12-31' }
const ALL_PERIODS = [FP2023, FP2024, FP2025]

function makeAsset(overrides: Partial<Asset> = {}): Asset {
  return {
    id: 'asset-1',
    user_id: 'user-1',
    company_id: 'company-1',
    name: 'Testinventarie',
    category: 'equipment',
    acquisition_date: '2024-01-01',
    acquisition_cost: 146_000,
    salvage_value: 0,
    useful_life_months: 60,
    depreciation_method: 'linear',
    bas_asset_account: '1220',
    bas_accumulated_account: '1229',
    bas_expense_account: '7832',
    restvarde_target: null,
    disposed_at: null,
    disposed_proceeds: null,
    disposed_proceeds_vat: 0,
    disposed_vat_treatment: null,
    jamkning_amount: 0,
    jamkning_remaining_months: null,
    jamkning_total_months: null,
    jamkning_original_input_vat: null,
    k3_components: null,
    notes: null,
    created_at: '2024-01-01T00:00:00Z',
    updated_at: '2024-01-01T00:00:00Z',
    ...overrides,
  } as Asset
}

function posted(
  assetId: string,
  periodId: string,
  amount: number | string,
): PostedScheduleRow {
  return {
    asset_id: assetId,
    fiscal_period_id: periodId,
    planned_depreciation: amount,
    journal_entry_id: `je-${assetId}-${periodId}`,
  }
}

function figuresFor(
  asset: Asset,
  schedules: PostedScheduleRow[],
  periods: PeriodLike[] = ALL_PERIODS,
  currentPeriodId = 'fp2025',
) {
  const map = computeAssetNoteFigures({
    assets: [asset],
    postedSchedules: schedules,
    fiscalPeriods: periods,
    currentPeriodId,
  })
  return map.get(asset.id)
}

describe('computeAssetNoteFigures', () => {
  it('uses posted schedule amounts verbatim (regression: 20 kr note drift)', () => {
    // 146,000 kr over 60 months books round(146000 * 12/60) = 29,200/year.
    // The old theoretical formula (base * 365 / (60 * 30.4375)) gave 29,180:
    // the exact 20 kr inconsistency reported against the ledger-driven RR/BR.
    const asset = makeAsset()
    const f = figuresFor(asset, [
      posted('asset-1', 'fp2024', 29_200),
      posted('asset-1', 'fp2025', 29_200),
    ])
    expect(f).toEqual({ ibAck: 29_200, aretsAvskrivning: 29_200, avgaendeAck: 0 })
  })

  it('falls back to the booking engine for the current year when nothing is posted', () => {
    const asset = makeAsset()
    const f = figuresFor(asset, [posted('asset-1', 'fp2024', 29_200)])
    // Engine full-year linear: round(146000 * 12/60) = 29,200, not 29,180.
    expect(f).toEqual({ ibAck: 29_200, aretsAvskrivning: 29_200, avgaendeAck: 0 })
  })

  it('iterates synthetic prior years through the engine for pre-onboarding assets', () => {
    // Acquired 2023-01-01 but only the current fiscal period exists in the
    // DB and nothing was ever posted: two synthetic 12-month windows.
    const asset = makeAsset({ acquisition_date: '2023-01-01' })
    const f = figuresFor(asset, [], [FP2025])
    expect(f).toEqual({ ibAck: 58_400, aretsAvskrivning: 29_200, avgaendeAck: 0 })
  })

  it('caps the engine-iterated fallback at the depreciable base after useful life', () => {
    const asset = makeAsset({ acquisition_date: '2010-01-01' })
    const f = figuresFor(asset, [], [FP2025])
    expect(f).toEqual({ ibAck: 146_000, aretsAvskrivning: 0, avgaendeAck: 0 })
  })

  it('sums K3 component depreciation via the engine fallback', () => {
    const asset = makeAsset({
      acquisition_date: '2025-01-01',
      acquisition_cost: 100_000,
      k3_components: [
        { name: 'Stomme', cost: 80_000, useful_life_months: 120 },
        { name: 'Tak', cost: 20_000, useful_life_months: 60, salvage_value: 0 },
      ],
    })
    const f = figuresFor(asset, [])
    // round(80000 * 12/120) + round(20000 * 12/60) = 8,000 + 4,000
    expect(f).toEqual({ ibAck: 0, aretsAvskrivning: 12_000, avgaendeAck: 0 })
  })

  it('ignores draft schedules (journal_entry_id null) everywhere', () => {
    const asset = makeAsset()
    const drafts: PostedScheduleRow[] = [
      { asset_id: 'asset-1', fiscal_period_id: 'fp2024', planned_depreciation: 999, journal_entry_id: null },
      { asset_id: 'asset-1', fiscal_period_id: 'fp2025', planned_depreciation: 999, journal_entry_id: null },
    ]
    const f = figuresFor(asset, drafts)
    // Both fall back to the engine: 2024 via prior-year iteration, 2025 live.
    expect(f).toEqual({ ibAck: 29_200, aretsAvskrivning: 29_200, avgaendeAck: 0 })
  })

  it('mirrors disposeAsset for in-period disposals: all posted rows reversed, nothing new charged', () => {
    const asset = makeAsset({
      acquisition_date: '2023-01-01',
      disposed_at: '2025-06-30',
      disposed_proceeds: 10_000,
    })
    const f = figuresFor(asset, [
      posted('asset-1', 'fp2023', 29_200),
      posted('asset-1', 'fp2024', 29_200),
    ])
    // disposeAsset reversed sumPostedDepreciation() = 58,400; no current-year
    // charge was ever booked, so the note must not invent one.
    expect(f).toEqual({ ibAck: 58_400, aretsAvskrivning: 0, avgaendeAck: 58_400 })
  })

  it('includes a posted current-year row in the disposal reversal so the asset nets to zero', () => {
    const asset = makeAsset({
      acquisition_date: '2023-01-01',
      disposed_at: '2025-06-30',
      disposed_proceeds: 10_000,
    })
    const f = figuresFor(asset, [
      posted('asset-1', 'fp2023', 29_200),
      posted('asset-1', 'fp2024', 29_200),
      posted('asset-1', 'fp2025', 29_200),
    ])
    expect(f).toEqual({ ibAck: 58_400, aretsAvskrivning: 29_200, avgaendeAck: 87_600 })
    expect(f!.ibAck + f!.aretsAvskrivning - f!.avgaendeAck).toBe(0)
  })

  it('previews engine amounts for disposals with no posted schedules at all', () => {
    const asset = makeAsset({
      acquisition_date: '2023-01-01',
      disposed_at: '2025-06-30',
      disposed_proceeds: 10_000,
    })
    const f = figuresFor(asset, [])
    // Fallback ibAck = 2 full engine years = 58,400. Current year clamps at
    // the disposal date: round(29200 * 181/365) = 14,480. The reversal takes
    // the asset's accumulated depreciation back to zero.
    expect(f).toEqual({ ibAck: 58_400, aretsAvskrivning: 14_480, avgaendeAck: 72_880 })
  })

  it('coerces NUMERIC string amounts from PostgREST', () => {
    const asset = makeAsset()
    const f = figuresFor(asset, [
      posted('asset-1', 'fp2024', '29200.00'),
      posted('asset-1', 'fp2025', '29200.00'),
    ])
    expect(f).toEqual({ ibAck: 29_200, aretsAvskrivning: 29_200, avgaendeAck: 0 })
  })

  it('omits assets disposed before the period', () => {
    const asset = makeAsset({
      acquisition_date: '2023-01-01',
      disposed_at: '2024-12-31',
      disposed_proceeds: 0,
    })
    const map = computeAssetNoteFigures({
      assets: [asset],
      postedSchedules: [],
      fiscalPeriods: ALL_PERIODS,
      currentPeriodId: 'fp2025',
    })
    expect(map.has('asset-1')).toBe(false)
  })

  describe('an asset split on components at the transition to K3 (35.18)', () => {
    // Bought 2023-01-01 for 146 000, 29 200 a year booked under K2 in 2023
    // and 2024. Split at the transition 2025-01-01: the 58 400 carried is in
    // the components' openings (and the asset's projection of them), dated
    // the day before; the 2023 and 2024 rows stay on the register.
    const SPLIT: TransitionSplitOpening = {
      asset_id: 'asset-1',
      split_date: '2025-01-01',
      original_cost: '146000.00',
      original_opening: '0.00',
      original_opening_date: null,
      original_salvage: '0.00',
    }
    function component(id: string, cost: number, opening: number, life: number): AssetComponent {
      return {
        id,
        asset_id: 'asset-1',
        name: id,
        cost,
        salvage_value: 0,
        useful_life_months: life,
        acquisition_date: '2023-01-01',
        depreciation_start_date: '2023-01-01',
        opening_accumulated_depreciation: opening,
        opening_depreciation_date: '2024-12-31',
        derecognised_at: null,
        sort_order: id === 'stomme' ? 0 : 1,
        created_at: '2025-01-01T00:00:00Z',
      } as unknown as AssetComponent
    }
    const splitAsset = () =>
      makeAsset({
        acquisition_date: '2023-01-01',
        opening_accumulated_depreciation: 58_400,
        opening_depreciation_date: '2024-12-31',
        components: [component('stomme', 116_800, 46_720, 120), component('motor', 29_200, 11_680, 36)],
        k3_components: [
          { component_id: 'stomme', name: 'stomme', cost: 116_800, useful_life_months: 120, salvage_value: 0 },
          { component_id: 'motor', name: 'motor', cost: 29_200, useful_life_months: 36, salvage_value: 0 },
        ],
      })
    const k2Rows = [posted('asset-1', 'fp2023', 29_200), posted('asset-1', 'fp2024', 29_200)]

    function splitFigures(schedules: PostedScheduleRow[], currentPeriodId: string, asset = splitAsset()) {
      return computeAssetNoteFigures({
        assets: [asset],
        postedSchedules: schedules,
        fiscalPeriods: ALL_PERIODS,
        currentPeriodId,
        transitionSplits: [SPLIT],
      }).get('asset-1')
    }

    it('counts the K2 depreciation carried into the components once in the first K3 year', () => {
      const f = splitFigures([...k2Rows, posted('asset-1', 'fp2025', 15_407)], 'fp2025')
      // The opening holds the 58 400; the 2023 and 2024 rows are in it.
      expect(f).toEqual({ ibAck: 58_400, aretsAvskrivning: 15_407, avgaendeAck: 0 })
    })

    it('counts the K2 depreciation once when the record of the split is gone: the rows posted on the asset as a whole are in the openings', () => {
      // Deleting the transition voucher deletes the transition and its split
      // row and leaves the components. The 2023 and 2024 rows carry no
      // component split; the 2025 row, posted per component, does.
      const row = (periodId: string, amount: number): PostedScheduleRow => ({
        ...posted('asset-1', periodId, amount),
        id: `schedule-${periodId}`,
      })
      const figures = (asset: Asset, componentSplits: Parameters<typeof componentsAsAssets>[0]['componentSplits']) =>
        [...computeAssetNoteFigures({
          ...componentsAsAssets({
            assets: [asset],
            postedSchedules: [row('fp2023', 29_200), row('fp2024', 29_200), row('fp2025', 15_407)],
            componentSplits,
            fiscalPeriods: ALL_PERIODS,
          }),
          fiscalPeriods: ALL_PERIODS,
          currentPeriodId: 'fp2025',
        }).values()]
      expect(figures(splitAsset(), [
        { schedule_id: 'schedule-fp2025', component_id: 'stomme', amount: 8_760 },
        { schedule_id: 'schedule-fp2025', component_id: 'motor', amount: 6_647 },
      ])).toEqual([
        { ibAck: 46_720, aretsAvskrivning: 8_760, avgaendeAck: 0 },
        { ibAck: 11_680, aretsAvskrivning: 6_647, avgaendeAck: 0 },
      ])
      // A plain asset's rows all count.
      const plain = makeAsset({ acquisition_date: '2023-01-01' })
      expect(figures(plain, [])).toEqual([{ ibAck: 58_400, aretsAvskrivning: 15_407, avgaendeAck: 0 }])
    })

    it('nets a building sold after a component was replaced to nothing, each part against what was written off on it', () => {
      // The motor went on 1 July 2025 (its voucher charged 2 920 up to the
      // day) and a new one came; the machine was sold on 30 September, with
      // the year's depreciation to that day posted per component.
      const split = splitAsset()
      const [stomme, motor] = split.components!
      const asset: Asset = {
        ...split,
        disposed_at: '2025-09-30',
        components: [
          stomme,
          { ...motor, derecognised_at: '2025-07-01', derecognition_journal_entry_id: 'je-gone', derecognition_depreciation: 2_920 },
          { ...motor, id: 'ny-motor', cost: 36_000, acquisition_date: '2025-07-01', depreciation_start_date: null, opening_accumulated_depreciation: 0, opening_depreciation_date: null, replaces_component_id: 'motor' },
        ],
      }
      const parts = componentsAsAssets({
        assets: [asset],
        postedSchedules: [...k2Rows, { ...posted('asset-1', 'fp2025', 9_570), id: 'schedule-fp2025' }],
        componentSplits: [
          { schedule_id: 'schedule-fp2025', component_id: 'stomme', amount: 6_570 },
          { schedule_id: 'schedule-fp2025', component_id: 'ny-motor', amount: 3_000 },
        ],
        fiscalPeriods: ALL_PERIODS,
      })
      const figures = computeAssetNoteFigures({ ...parts, fiscalPeriods: ALL_PERIODS, currentPeriodId: 'fp2025' })
      expect(parts.assets.map((part) => [part.acquisition_date, part.acquisition_cost, part.disposed_at, figures.get(part.id)])).toEqual([
        ['2023-01-01', 116_800, '2025-09-30', { ibAck: 46_720, aretsAvskrivning: 6_570, avgaendeAck: 53_290 }],
        ['2023-01-01', 29_200, '2025-07-01', { ibAck: 11_680, aretsAvskrivning: 2_920, avgaendeAck: 14_600 }],
        ['2025-07-01', 36_000, '2025-09-30', { ibAck: 0, aretsAvskrivning: 3_000, avgaendeAck: 3_000 }],
      ])
    })

    it('counts a component registered after a year was posted, per component or on the asset as a whole, as charged nothing in it', () => {
      const split = splitAsset()
      const asset: Asset = {
        ...split,
        components: [...split.components!, { ...split.components![0], id: 'hiss', cost: 24_000, acquisition_date: '2024-06-30', depreciation_start_date: null, opening_accumulated_depreciation: 0, opening_depreciation_date: null }],
      }
      const parts = componentsAsAssets({
        assets: [asset],
        postedSchedules: [...k2Rows, { ...posted('asset-1', 'fp2025', 15_407), id: 'schedule-fp2025' }],
        componentSplits: [
          { schedule_id: 'schedule-fp2025', component_id: 'stomme', amount: 8_760 },
          { schedule_id: 'schedule-fp2025', component_id: 'motor', amount: 6_647 },
        ],
        fiscalPeriods: ALL_PERIODS,
      })
      const figures = computeAssetNoteFigures({ ...parts, fiscalPeriods: ALL_PERIODS, currentPeriodId: 'fp2025' })
      expect(figures.get('asset-1:hiss')).toEqual({ ibAck: 0, aretsAvskrivning: 0, avgaendeAck: 0 })
    })

    it('previews the first K3 year from the components when nothing is posted yet, with the carried opening only', () => {
      const f = splitFigures(k2Rows, 'fp2025')
      expect(f?.ibAck).toBe(58_400)
      // round(70 080 * 12/96) + round(17 520 * 12/12) = 8 760 + 17 520
      expect(f?.aretsAvskrivning).toBe(26_280)
    })

    it('reads a year before the transition as the plain asset it was then', () => {
      const f = splitFigures([...k2Rows, posted('asset-1', 'fp2025', 15_407)], 'fp2024')
      expect(f).toEqual({ ibAck: 29_200, aretsAvskrivning: 29_200, avgaendeAck: 0 })
    })

    it('keeps an imported opening from before the split for the years before it', () => {
      const asset = splitAsset()
      const f = computeAssetNoteFigures({
        assets: [{ ...asset, opening_accumulated_depreciation: 68_400 }],
        postedSchedules: k2Rows,
        fiscalPeriods: ALL_PERIODS,
        currentPeriodId: 'fp2024',
        transitionSplits: [{ ...SPLIT, original_opening: '10000.00', original_opening_date: '2022-12-31' }],
      }).get('asset-1')
      expect(f).toEqual({ ibAck: 39_200, aretsAvskrivning: 29_200, avgaendeAck: 0 })
    })

    it('does not count a row whose period it cannot place on top of the carried opening', () => {
      const orphan: PostedScheduleRow = { ...posted('asset-1', 'fp-unknown', 29_200) }
      const f = splitFigures([...k2Rows, orphan, posted('asset-1', 'fp2025', 15_407)], 'fp2025')
      expect(f).toEqual({ ibAck: 58_400, aretsAvskrivning: 15_407, avgaendeAck: 0 })
    })

    it('reads the plain asset of a year before the transition with its cost from before the split', () => {
      // A component added after the split raised the registered cost.
      const asset = { ...splitAsset(), acquisition_cost: 176_000, salvage_value: 0 }
      const before = noteAsset(asset, { ...SPLIT, original_salvage: '1000.00' }, '2024-01-01')
      expect(before).toMatchObject({
        acquisition_cost: 146_000,
        salvage_value: 1_000,
        k3_components: null,
        components: [],
        opening_accumulated_depreciation: 0,
        opening_depreciation_date: null,
      })
      expect(noteAsset(asset, SPLIT, '2025-01-01')).toBe(asset)
      expect(noteAsset(asset, undefined, '2024-01-01')).toBe(asset)
    })

    it('reverses the opening and the K3 rows on a disposal after the transition, the K2 rows once', () => {
      const asset = { ...splitAsset(), disposed_at: '2025-06-30', disposed_proceeds: 0 }
      const f = splitFigures([...k2Rows, posted('asset-1', 'fp2025', 7_700)], 'fp2025', asset)
      expect(f).toEqual({ ibAck: 58_400, aretsAvskrivning: 7_700, avgaendeAck: 66_100 })
      expect(f!.ibAck + f!.aretsAvskrivning - f!.avgaendeAck).toBe(0)
    })
  })

  describe('a year nothing is posted for is previewed as the register proposes it', () => {
    const impairment = (amount: number, componentId: string | null = null) => ({
      id: `va-${componentId}`, asset_id: 'asset-1', component_id: componentId, kind: 'impairment', adjustment_date: '2024-12-31', amount,
      accumulated_account: '1228', journal_entry: { status: 'posted' },
    })
    const component = (id: string, cost: number, usefulLife: number, startDate: string | null = null) => ({
      id, asset_id: 'asset-1', name: id, cost, useful_life_months: usefulLife, salvage_value: 0, acquisition_date: '2024-01-01', depreciation_start_date: startDate,
      opening_accumulated_depreciation: 0, opening_depreciation_date: null, replaces_component_id: null, derecognised_at: null,
      derecognition_journal_entry_id: null, derecognition_depreciation: 0, sort_order: 0, created_at: '2024-01-01T00:00:00Z',
    })
    const split = (...components: Array<ReturnType<typeof component>>) => ({
      components,
      k3_components: components.map((row) => ({ component_id: row.id, name: row.id, cost: row.cost, useful_life_months: row.useful_life_months, salvage_value: 0 })),
    })

    // 146 000 kr over 60 months from 2024-01-01: 29 200 posted for 2024, 116 800 left.
    it.each([
      ['a plain asset', {}, 29_200],
      ['its nyttjandeperiod cut to 36 months: the rest over the 24 months left', { useful_life_months: 36 }, 58_400],
      ['written down by half of what was left: the rest over the 48 months left', { value_adjustments: [impairment(58_400)] }, 14_600],
      ['written down to nothing', { value_adjustments: [impairment(116_800)] }, 0],
      ['a building with one component written down to nothing', { ...split(component('stomme', 100_000, 600), component('tak', 46_000, 240)), value_adjustments: [impairment(43_700, 'tak')] }, 2_000],
    ])('%s', async (_, overrides, charge) => {
      const asset = makeAsset(overrides as unknown as Partial<Asset>)
      const componentSplits = [
        { schedule_id: 'ds-2024', component_id: 'stomme', amount: 2_000 },
        { schedule_id: 'ds-2024', component_id: 'tak', amount: 2_300 },
      ]
      const row = { ...posted('asset-1', 'fp2024', asset.components ? 4_300 : 29_200), id: 'ds-2024' }
      expect(await proposed(asset, [row], componentSplits)).toBe(charge)
      expect(previewed(asset, [row], componentSplits)).toEqual({ k2: charge, k3: charge })
    })

    it.each([
      ['taken into use the year after', '2026-01-15', 0],
      ['taken into use in the middle of the year', '2025-07-01', 14_720],
    ])('%s: nothing was written off before', async (_, depreciationStart, charge) => {
      const asset = makeAsset({ acquisition_date: '2024-11-01', depreciation_start_date: depreciationStart })
      expect(await proposed(asset, [])).toBe(charge)
      expect(figuresFor(asset, [])).toEqual({ ibAck: 0, aretsAvskrivning: charge, avgaendeAck: 0 })
      // Its one component holds the date, the asset does not.
      const ofOne = makeAsset({ acquisition_date: '2024-11-01', ...split(component('maskin', 146_000, 60, depreciationStart)) } as unknown as Partial<Asset>)
      expect(await proposed(ofOne, [])).toBe(charge)
      expect(previewed(ofOne, [])).toEqual({ k2: charge, k3: charge })
    })

    /** Årets avskrivningar for 2025 where a K2 note reads the asset's row, and a K3 note its components. */
    function previewed(asset: Asset, rows: PostedScheduleRow[], componentSplits: ComponentSplitRow[] = []) {
      const register = { assets: [asset], postedSchedules: rows, componentSplits, fiscalPeriods: ALL_PERIODS }
      const arets = (read: Omit<Parameters<typeof computeAssetNoteFigures>[0], 'currentPeriodId'>) =>
        [...computeAssetNoteFigures({ ...read, currentPeriodId: 'fp2025' }).values()].reduce((sum, f) => sum + f.aretsAvskrivning, 0)
      return { k2: arets(register), k3: arets({ ...componentsAsAssets(register), fiscalPeriods: ALL_PERIODS }) }
    }

    /** What the register would post for 2025 (proposeAnnualPostings). */
    async function proposed(asset: Asset, rows: PostedScheduleRow[], componentSplits: ComponentSplitRow[] = []): Promise<number> {
      const companyId = asset.company_id
      const inCompany = (row: object): LedgerRow => ({ company_id: companyId, ...row })
      const db = createLedgerFakeDb({
        companyId,
        tables: {
          assets: [inCompany(asset)],
          fiscal_periods: ALL_PERIODS.map(inCompany),
          depreciation_schedules: rows.map((row) => inCompany({ ...row, fiscal_period: ALL_PERIODS.find(({ id }) => id === row.fiscal_period_id) })),
          depreciation_schedule_components: componentSplits.map(inCompany),
        },
      })
      const { items } = await proposeAnnualPostings(db.supabase as never, companyId, 'fp2025')
      return items[0]?.amount ?? 0
    }
  })

  it('throws when the current period is missing from the period list', () => {
    expect(() =>
      computeAssetNoteFigures({
        assets: [makeAsset()],
        postedSchedules: [],
        fiscalPeriods: [FP2024],
        currentPeriodId: 'fp2025',
      }),
    ).toThrow('Current fiscal period not found')
  })
})
