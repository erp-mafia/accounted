import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'
import type { Asset } from '@/types'

vi.mock('../asset-chart-accounts', () => ({
  chartAwareDefaultAccounts: vi.fn(async (_s: unknown, _c: unknown, _cat: unknown, defaults: unknown) => defaults),
  ensureAssetAccountsInChart: vi.fn(async () => undefined),
  unusableAssetAccounts: vi.fn(async () => []),
}))

const {
  AssetTaxPlanLockedError,
  loadAccumulatedTaxDeductions,
  loadBuildingTaxAdjustment,
  loadBuildingTemporaryDifferences,
  reachableRealPropertyWithLaterTaxPlan,
  realPropertyAwaitingTaxPlan,
  setAssetTaxPlan,
  taxPlanReachesYear,
} = await import('../building-tax-service')

/**
 * F6: INK2 is computed afresh, never stored, so a tax plan stated or changed
 * today would move INK2S 4.9 and the taxable result of a year already
 * declared. A plan reaches only the years still open when it is stated
 * (tax_plan_applies_from, set by the database); once a year it reached is
 * closed or locked, it cannot be changed.
 */

function building(overrides: Partial<Asset> = {}): Asset {
  return {
    id: 'b-1',
    company_id: 'co',
    name: 'Kontorshus',
    category: 'building',
    acquisition_date: '2020-01-01',
    acquisition_cost: 1_000_000,
    disposed_at: null,
    components: [],
    value_adjustments: [],
    k3_components: null,
    tax_depreciation_rate: null,
    tax_depreciation_from: null,
    tax_primary_allowance: false,
    tax_plan_applies_from: null,
    ...overrides,
  } as Asset
}

const CLOSED_2025 = [
  { period_end: '2025-12-31', is_closed: true, locked_at: null, closing_entry_id: null },
  { period_end: '2026-12-31', is_closed: false, locked_at: null, closing_entry_id: null },
]

const PLAN = { tax_depreciation_rate: 2, tax_depreciation_from: null, tax_primary_allowance: false }

function client(asset: Asset, assetsAfter: unknown[] = []) {
  return createTableMockSupabase({
    assets: [{ data: asset }, ...assetsAfter.map((row) => (row instanceof Error ? { error: { message: row.message } } : { data: row }))],
    fiscal_periods: { data: CLOSED_2025 },
    company_settings: { data: { bookkeeping_locked_through: null } },
  })
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('setAssetTaxPlan', () => {
  it('states a plan from the first year still open, and says so on a dry run', async () => {
    const { supabase, findCall } = client(building())
    const preview = await setAssetTaxPlan(supabase as never, 'co', 'b-1', PLAN, { dryRun: true })
    expect(preview).toMatchObject({ tax_depreciation_rate: 2, tax_plan_applies_from: '2026-01-01' })
    expect(findCall('assets', 'update')).toBeUndefined()
  })

  it('changes a plan whose years are all still open', async () => {
    const asset = building({ tax_depreciation_rate: 2, tax_plan_applies_from: '2026-01-01' })
    const { supabase, findCall } = client(asset, [null, asset])
    await setAssetTaxPlan(supabase as never, 'co', 'b-1', { ...PLAN, tax_depreciation_rate: 3 })
    expect(findCall('assets', 'update')).toEqual([{ tax_depreciation_rate: 3, tax_depreciation_from: null, tax_primary_allowance: false }])
  })

  it('refuses to change or clear a plan a closed year was declared with', async () => {
    const asset = building({ tax_depreciation_rate: 2, tax_plan_applies_from: '2025-01-01' })
    for (const input of [{ ...PLAN, tax_depreciation_rate: 3 }, { ...PLAN, tax_depreciation_rate: null }]) {
      const { supabase, findCall } = client(asset)
      await expect(setAssetTaxPlan(supabase as never, 'co', 'b-1', input)).rejects.toBeInstanceOf(AssetTaxPlanLockedError)
      expect(findCall('assets', 'update')).toBeUndefined()
    }
  })

  it('writes nothing when the plan already stands', async () => {
    const asset = building({ tax_depreciation_rate: '2.000', tax_plan_applies_from: '2025-01-01' })
    const { supabase, findCall, tables } = client(asset)
    await expect(setAssetTaxPlan(supabase as never, 'co', 'b-1', PLAN)).resolves.toBe(asset)
    expect(findCall('assets', 'update')).toBeUndefined()
    expect(tables()).not.toContain('fiscal_periods')
  })

  it('states a plan on a förbättringsutgift på annans fastighet, at most 10 percent (IL 19 kap. 26 §)', async () => {
    const leasehold = building({ category: 'leasehold_improvement', name: 'Ombyggnad hyrd lokal' })
    const { supabase } = client(leasehold)
    await expect(
      setAssetTaxPlan(supabase as never, 'co', 'b-1', { ...PLAN, tax_depreciation_rate: 5 }, { dryRun: true }),
    ).resolves.toMatchObject({ tax_depreciation_rate: 5, tax_plan_applies_from: '2026-01-01' })
    const over = client(leasehold)
    await expect(
      setAssetTaxPlan(over.supabase as never, 'co', 'b-1', { ...PLAN, tax_depreciation_rate: 12 }),
    ).rejects.toMatchObject({ code: 'INVALID_TAX_PLAN', message: expect.stringContaining('IL 19 kap. 26 §') })
    const primary = client(leasehold)
    await expect(
      setAssetTaxPlan(primary.supabase as never, 'co', 'b-1', { ...PLAN, tax_depreciation_rate: 5, tax_primary_allowance: true }),
    ).rejects.toMatchObject({ code: 'INVALID_TAX_PLAN' })
    expect(over.findCall('assets', 'update')).toBeUndefined()
  })

  it('refuses a plan on machinery and on mark', async () => {
    for (const category of ['machinery', 'land'] as const) {
      const { supabase } = client(building({ category }))
      await expect(setAssetTaxPlan(supabase as never, 'co', 'b-1', PLAN)).rejects.toMatchObject({ code: 'INVALID_TAX_PLAN' })
    }
  })

  it('reads the database\'s refusal as the same error', async () => {
    const asset = building({ tax_depreciation_rate: 2, tax_plan_applies_from: '2026-01-01' })
    const { supabase } = client(asset, [new Error('TAX_PLAN_USED_BY_CLOSED_YEAR')])
    await expect(
      setAssetTaxPlan(supabase as never, 'co', 'b-1', { ...PLAN, tax_depreciation_rate: 3 }),
    ).rejects.toMatchObject({ code: 'TAX_PLAN_USED_BY_CLOSED_YEAR' })
  })
})

describe('loadBuildingTaxAdjustment: a förbättringsutgift på annans fastighet at the end of the lease', () => {
  const Y2026 = { id: 'fp-2026', period_start: '2026-01-01', period_end: '2026-12-31' }
  const leasehold = building({
    id: 'l-1',
    name: 'Ombyggnad hyrd lokal',
    category: 'leasehold_improvement',
    acquisition_date: '2025-01-01',
    acquisition_cost: 400_000,
    disposed_at: '2026-06-30',
    tax_depreciation_rate: 5,
    tax_plan_applies_from: '2025-01-01',
  })
  // Book 80 000 a year: 2025 in full, 2026 up to the disposal.
  const history = [
    { id: 's-2025', asset_id: 'l-1', planned_depreciation: '80000', fiscal_period: { period_end: '2025-12-31' } },
    { id: 's-2026', asset_id: 'l-1', planned_depreciation: '40000', fiscal_period: { period_end: '2026-12-31' } },
  ]

  function ledger(asset: Asset) {
    return createTableMockSupabase({
      assets: { data: [asset] },
      depreciation_schedules: (calls) => {
        const select = String(calls.find((call) => call.method === 'select')?.args[0] ?? '')
        // The carrying amount reads every posted year; the year's charge only 2026.
        return { data: select.includes('fiscal_period:') ? history : [history[1]] }
      },
    })
  }

  it('adds back the residual the disposal wrote off and deducts what was left of the tax basis (IL 19 kap. 28 §)', async () => {
    const { supabase } = ledger(leasehold)
    const adjustment = await loadBuildingTaxAdjustment(supabase as never, 'co', Y2026)
    // Book 40 000 + 280 000 written off; tax 10 000 + 370 000 not deducted before.
    expect(adjustment.lines).toEqual([{ assetId: 'l-1', name: 'Ombyggnad hyrd lokal', book: 320_000, tax: 380_000 }])
    expect(adjustment.net).toBe(-60_000)
  })

  it('reads no carrying amount for one still held', async () => {
    const { supabase, calls } = ledger({ ...leasehold, disposed_at: null })
    const adjustment = await loadBuildingTaxAdjustment(supabase as never, 'co', Y2026)
    expect(adjustment.lines).toEqual([{ assetId: 'l-1', name: 'Ombyggnad hyrd lokal', book: 40_000, tax: 20_000 }])
    expect(calls.filter((call) => call.method === 'select' && String(call.args[0]).includes('fiscal_period:'))).toEqual([])
  })
})

// A plan stated in 2026 after 2024 and 2025 were closed and declared without
// it: their posted book depreciation stood as the deduction.
describe('a plan stated after closed years', () => {
  const Y2026 = { id: 'fp-2026', period_start: '2026-01-01', period_end: '2026-12-31' }
  const lease = building({
    id: 'l-2',
    name: 'Ombyggnad',
    category: 'leasehold_improvement',
    acquisition_date: '2024-01-01',
    acquisition_cost: 100_000,
    tax_depreciation_rate: 5,
    tax_plan_applies_from: '2026-01-01',
  })
  const history = ['2024', '2025', '2026'].map((year) => ({
    id: `s-${year}`,
    asset_id: 'l-2',
    planned_depreciation: '20000',
    fiscal_period: { period_end: `${year}-12-31` },
  }))

  function ledger(asset: Asset) {
    return createTableMockSupabase({
      assets: { data: [asset] },
      depreciation_schedules: (calls) => {
        const select = String(calls.find((call) => call.method === 'select')?.args[0] ?? '')
        return { data: select.includes('fiscal_period:') ? history : [history[2]] }
      },
    })
  }

  it('deducts at lease end only what the posted book depreciation did not (IL 19 kap. 28 §)', async () => {
    const { supabase } = ledger({ ...lease, disposed_at: '2026-12-31' })
    const adjustment = await loadBuildingTaxAdjustment(supabase as never, 'co', Y2026)
    // 40 000 stood in 2024-2025; 5 000 on the plan and the 55 000 left.
    expect(adjustment.lines).toEqual([{ assetId: 'l-2', name: 'Ombyggnad', book: 60_000, tax: 60_000 }])
    expect(adjustment.net).toBe(0)
  })

  it('gives the K3 tax value net of the book depreciation before the plan', async () => {
    const { supabase } = ledger(lease)
    const [difference] = await loadBuildingTemporaryDifferences(supabase as never, 'co', Y2026)
    expect(difference).toMatchObject({ carryingAmount: 40_000, taxValue: 55_000 })
  })

  it('takes the register as the caller read it, and leaves out what has no plan for the year', async () => {
    const { supabase, tables } = ledger(lease)
    const unplanned = { ...lease, id: 'l-3', name: 'Utan plan', tax_depreciation_rate: null }
    const differences = await loadBuildingTemporaryDifferences(supabase as never, 'co', Y2026, { assets: [lease, unplanned] })
    expect(differences.map((difference) => difference.name)).toEqual(['Ombyggnad'])
    // The register is not read a second time.
    expect(tables()).not.toContain('assets')
  })
})

/**
 * The K3 deferred tax waits on a tax plan only for real property with no
 * plan stated, in a year a plan stated now still reaches: a year closed,
 * locked or behind the lock date keeps the declaration it was filed with,
 * its book depreciation the deduction.
 */
describe('a tax plan the year can still take', () => {
  const Y2026 = { id: 'fy-2026', period_start: '2026-01-01', period_end: '2026-12-31' }
  const years = (rows: unknown[], lockedThrough: string | null = null) =>
    createTableMockSupabase({
      fiscal_periods: { data: rows },
      company_settings: { data: { bookkeeping_locked_through: lockedThrough } },
    })

  it('reaches the first year still open, and no year before it', async () => {
    const { supabase } = years(CLOSED_2025)
    expect(await taxPlanReachesYear(supabase as never, 'co', Y2026)).toBe(true)
    expect(await taxPlanReachesYear(supabase as never, 'co', { period_start: '2025-01-01' })).toBe(false)
  })

  it('reaches no year that is closed, locked, behind the lock date or followed by a closed one', async () => {
    const closed = years([{ ...CLOSED_2025[1], is_closed: true, closing_entry_id: 'je-close' }])
    expect(await taxPlanReachesYear(closed.supabase as never, 'co', Y2026)).toBe(false)
    const locked = years([{ ...CLOSED_2025[1], locked_at: '2027-02-01T00:00:00Z' }])
    expect(await taxPlanReachesYear(locked.supabase as never, 'co', Y2026)).toBe(false)
    const lockDate = years(CLOSED_2025, '2026-12-31')
    expect(await taxPlanReachesYear(lockDate.supabase as never, 'co', Y2026)).toBe(false)
    const later = years([...CLOSED_2025.slice(0, 1), CLOSED_2025[1], { period_end: '2027-12-31', is_closed: true, locked_at: null, closing_entry_id: null }])
    expect(await taxPlanReachesYear(later.supabase as never, 'co', Y2026)).toBe(false)
  })

  it('names real property without a plan only while a plan can still reach the year', async () => {
    const unplanned = building({ id: 'b-2', name: 'Lagerhus' })
    const planned = building({ tax_depreciation_rate: 2 })
    const open = years(CLOSED_2025)
    const awaiting = await realPropertyAwaitingTaxPlan(open.supabase as never, 'co', Y2026, [planned, unplanned])
    expect(awaiting.map((asset) => asset.name)).toEqual(['Lagerhus'])
    const closed = years([{ ...CLOSED_2025[1], is_closed: true }])
    expect(await realPropertyAwaitingTaxPlan(closed.supabase as never, 'co', Y2026, [planned, unplanned])).toEqual([])
    // Every one on its plan: the years are not read.
    const none = years(CLOSED_2025)
    expect(await realPropertyAwaitingTaxPlan(none.supabase as never, 'co', Y2026, [planned])).toEqual([])
    expect(none.tables()).toEqual([])
  })

  it('waits on no plan that was stated after the year was closed, also once the year is open again', async () => {
    // Stated while 2026 was closed, so it applies from 2027: 2026 was
    // declared without it, with the book depreciation as the deduction.
    const stated = building({ id: 'b-3', name: 'Verkstad', tax_depreciation_rate: 2, tax_plan_applies_from: '2027-01-01' })
    const reopened = years(CLOSED_2025)
    expect(await realPropertyAwaitingTaxPlan(reopened.supabase as never, 'co', Y2026, [stated])).toEqual([])
  })

  it('names a plan that applies from a later year only while a plan stated now reaches the year', async () => {
    // Stated while 2026 was behind the lock date, so it applies from 2027.
    const stated = building({ id: 'b-3', name: 'Verkstad', tax_depreciation_rate: 2, tax_plan_applies_from: '2027-01-01' })
    const movedBack = years(CLOSED_2025, '2025-12-31')
    expect((await reachableRealPropertyWithLaterTaxPlan(movedBack.supabase as never, 'co', Y2026, [stated])).map((asset) => asset.name)).toEqual(['Verkstad'])
    const stillBehind = years(CLOSED_2025, '2027-02-28')
    expect(await reachableRealPropertyWithLaterTaxPlan(stillBehind.supabase as never, 'co', Y2026, [stated])).toEqual([])
    // A plan that reaches the year: the years are not read.
    const reaching = years(CLOSED_2025)
    expect(await reachableRealPropertyWithLaterTaxPlan(reaching.supabase as never, 'co', Y2026, [building({ tax_depreciation_rate: 2, tax_plan_applies_from: '2026-01-01' })])).toEqual([])
    expect(reaching.tables()).toEqual([])
  })
})

describe('loadAccumulatedTaxDeductions (INK2S 4.17 and 4.18)', () => {
  // SKV 294: "företagets sammanlagda värdeminskningsavdrag som skett fram
  // till beskattningsårets utgång och som ska återföras när byggnaden säljs".
  const Y2026 = { id: 'fp-2026', period_start: '2026-01-01', period_end: '2026-12-31' }

  function register(assets: Asset[]) {
    return createTableMockSupabase({ assets: { data: assets } }).supabase as never
  }

  it('sums what the plans deducted through the year end, per category', async () => {
    const result = await loadAccumulatedTaxDeductions(
      register([
        // 2 % of 1 000 000 a year, 2020-2026: 7 x 20 000.
        building({ id: 'b-1', name: 'Kontorshus', tax_depreciation_rate: 2 }),
        // 5 % of 200 000 a year, 2025-2026: 2 x 10 000.
        building({ id: 'm-1', name: 'Parkering', category: 'land_improvement', acquisition_date: '2025-01-01', acquisition_cost: 200_000, tax_depreciation_rate: 5 }),
      ]),
      'co',
      Y2026,
    )
    expect(result.buildings).toEqual({ amount: 140_000, assets: ['Kontorshus'], withoutPlan: [] })
    expect(result.landImprovements).toEqual({ amount: 20_000, assets: ['Parkering'], withoutPlan: [] })
  })

  it('names a held building without a plan and leaves out what left the register, a leasehold improvement and mark', async () => {
    const result = await loadAccumulatedTaxDeductions(
      register([
        building({ id: 'b-2', name: 'Lagret' }),
        building({ id: 'b-3', name: 'Såld', tax_depreciation_rate: 2, disposed_at: '2026-06-30' }),
        building({ id: 'l-1', name: 'Ombyggnad', category: 'leasehold_improvement', tax_depreciation_rate: 5 }),
        building({ id: 'g-1', name: 'Tomt', category: 'land' }),
        building({ id: 'b-4', name: 'Nästa år', tax_depreciation_rate: 2, acquisition_date: '2027-02-01' }),
      ]),
      'co',
      Y2026,
    )
    expect(result.buildings).toEqual({ amount: 0, assets: [], withoutPlan: ['Lagret'] })
    expect(result.landImprovements).toEqual({ amount: 0, assets: [], withoutPlan: [] })
  })
})
