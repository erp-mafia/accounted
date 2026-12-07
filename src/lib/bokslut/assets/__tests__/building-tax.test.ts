import { describe, expect, it } from 'vitest'
import {
  buildingTaxAdjustment,
  isTaxRealProperty,
  takesTaxPlan,
  taxDepreciationForYear,
  taxPlanForYear,
  taxPlanOf,
  taxValueAt,
} from '../building-tax'
import { roundOre } from '@/lib/money'
import type { Asset, AssetComponent } from '@/types'

/**
 * Tax depreciation on buildings and markanläggningar (IL 19 kap. 5-5 a §§,
 * 20 kap. 5 §) and INK2S 4.9: straight-line on the acquisition value from
 * completion or acquisition, pro rata the first year, the primäravdrag for a
 * new hyreshus, never past the basis, mark never; the book charge added back
 * and the tax plan deducted.
 */

const Y2026 = { period_start: '2026-01-01', period_end: '2026-12-31' }

function building(overrides: Partial<Asset> = {}): Asset {
  return {
    id: 'b-1',
    name: 'Kontorshus',
    category: 'building',
    acquisition_date: '2020-01-01',
    acquisition_cost: 1_000_000,
    salvage_value: 0,
    useful_life_months: 600,
    bas_asset_account: '1110',
    bas_accumulated_account: '1119',
    bas_expense_account: '7821',
    disposed_at: null,
    k3_components: null,
    components: [],
    value_adjustments: [],
    tax_depreciation_rate: 2,
    tax_depreciation_from: null,
    tax_primary_allowance: false,
    ...overrides,
  } as Asset
}

function component(id: string, cost: number, life: number | null): AssetComponent {
  return {
    id,
    user_id: 'u',
    company_id: 'c',
    asset_id: 'b-1',
    name: id,
    cost: String(cost),
    useful_life_months: life,
    salvage_value: '0',
    acquisition_date: '2020-01-01',
    depreciation_start_date: null,
    opening_accumulated_depreciation: '0',
    opening_depreciation_date: null,
    replaces_component_id: null,
    derecognised_at: null,
    derecognition_journal_entry_id: null,
    derecognition_depreciation: '0',
    sort_order: 0,
    created_at: '2020-01-01T00:00:00Z',
    updated_at: '2020-01-01T00:00:00Z',
  }
}

describe('the categories', () => {
  it('cover buildings, förbättringsutgifter på annans fastighet, markanläggningar and mark; mark takes no plan', () => {
    expect((['building', 'leasehold_improvement', 'land_improvement'] as const).every((category) => takesTaxPlan(category))).toBe(true)
    expect(takesTaxPlan('land')).toBe(false)
    expect(isTaxRealProperty({ category: 'land' })).toBe(true)
    expect(isTaxRealProperty({ category: 'leasehold_improvement' })).toBe(true)
    // Byggnadsinventarier follow 18 kap. (IL 19 kap. 27 §), as every inventarie.
    expect(isTaxRealProperty({ category: 'equipment' })).toBe(false)
    expect(takesTaxPlan('machinery')).toBe(false)
  })
})

describe('the tax plan', () => {
  it('needs a rate, never applies to mark, and leaves a mark component out of the basis', () => {
    expect(taxPlanOf(building({ tax_depreciation_rate: null }))).toBeNull()
    expect(taxPlanOf(building({ category: 'land' }))).toBeNull()
    const withComponents = building({
      components: [component('stomme', 700_000, 1200), component('mark', 300_000, null)],
    })
    expect(taxPlanOf(withComponents)?.basis).toBe(700_000)
  })

  it('deducts the rate a year, pro rata in the first year, never past the basis', () => {
    expect(taxDepreciationForYear(taxPlanOf(building())!, Y2026)).toBe(20_000)
    const fromJuly = taxPlanOf(building({ acquisition_date: '2026-07-01' }))!
    expect(taxDepreciationForYear(fromJuly, Y2026)).toBe(10_000)
    const nearlyDone = taxPlanOf(building({ acquisition_date: '1977-01-01', tax_depreciation_rate: 2 }))!
    // 49 years at 2 % leave 20 000; the 50th year takes it, the 51st nothing.
    expect(taxDepreciationForYear(nearlyDone, Y2026)).toBe(20_000)
    expect(taxDepreciationForYear(nearlyDone, { period_start: '2027-01-01', period_end: '2027-12-31' })).toBe(0)
  })

  it('adds the primäravdrag for six years from completion (IL 19 kap. 5 a §)', () => {
    const hyreshus = taxPlanOf(building({ acquisition_date: '2022-01-01', tax_primary_allowance: true }))!
    // Year five of six: 2 % plan and 2 % primäravdrag.
    expect(taxDepreciationForYear(hyreshus, Y2026)).toBe(40_000)
    // Year seven: the plan alone.
    expect(taxDepreciationForYear(hyreshus, { period_start: '2028-01-01', period_end: '2028-12-31' })).toBe(20_000)
  })

  it('gives the tax value at a balansdag', () => {
    // 2020-2026: seven years at 2 %.
    expect(taxValueAt(taxPlanOf(building())!, '2026-12-31')).toBe(860_000)
  })
})

describe('INK2S 4.9', () => {
  it('adds the book charge back and deducts the tax plan, filed net', () => {
    const adjustment = buildingTaxAdjustment([{ asset: building(), book: 30_000 }], Y2026)
    expect(adjustment.net).toBe(10_000)
    expect(adjustment.lines).toEqual([{ assetId: 'b-1', name: 'Kontorshus', book: 30_000, tax: 20_000 }])
    expect(adjustment.warnings).toEqual([])
  })

  it('adds a write-down of mark back, and warns instead of adjusting without a tax plan', () => {
    const land = building({ id: 'm-1', name: 'Tomt', category: 'land', tax_depreciation_rate: null })
    const unplanned = building({ id: 'b-2', name: 'Lager', tax_depreciation_rate: null })
    const adjustment = buildingTaxAdjustment(
      [
        { asset: land, book: 50_000 },
        { asset: unplanned, book: 25_000 },
      ],
      Y2026,
    )
    expect(adjustment.net).toBe(50_000)
    expect(adjustment.warnings).toHaveLength(1)
    expect(adjustment.warnings[0]).toMatch(/Lager/)
  })

  // F6: a plan stated after 2025 was closed reaches 2026 on, never 2025:
  // 2025's INK2 was declared without it and may not move.
  it('applies a plan only to the years it reaches (tax_plan_applies_from)', () => {
    const planned = building({ tax_plan_applies_from: '2026-01-01' })
    const declared = buildingTaxAdjustment([{ asset: planned, book: 30_000 }], { period_start: '2025-01-01', period_end: '2025-12-31' })
    expect(declared.net).toBe(0)
    expect(declared.lines).toEqual([{ assetId: 'b-1', name: 'Kontorshus', book: 30_000, tax: null }])
    expect(buildingTaxAdjustment([{ asset: planned, book: 30_000 }], Y2026).net).toBe(10_000)
    expect(taxPlanForYear(planned, '2025-01-01')).toBeNull()
    expect(taxPlanForYear(planned, '2026-01-01')).not.toBeNull()
  })

  it('adjusts a förbättringsutgift på annans fastighet on its tax plan (IL 19 kap. 26 §)', () => {
    // 400 000 booked over a five-year lease (80 000 a year), 5 % a year for tax.
    const leasehold = building({
      id: 'l-1',
      name: 'Ombyggnad hyrd lokal',
      category: 'leasehold_improvement',
      acquisition_date: '2025-01-01',
      acquisition_cost: 400_000,
      bas_asset_account: '1120',
      bas_accumulated_account: '1129',
      bas_expense_account: '7840',
      tax_depreciation_rate: 5,
    })
    const adjustment = buildingTaxAdjustment([{ asset: leasehold, book: 80_000 }], Y2026)
    expect(adjustment.lines).toEqual([{ assetId: 'l-1', name: 'Ombyggnad hyrd lokal', book: 80_000, tax: 20_000 }])
    expect(adjustment.net).toBe(60_000)
    expect(adjustment.warnings).toEqual([])
  })

  it('names IL 19 kap. 26 § when a förbättringsutgift på annans fastighet has no tax plan', () => {
    const leasehold = building({ name: 'Ombyggnad', category: 'leasehold_improvement', tax_depreciation_rate: null })
    const adjustment = buildingTaxAdjustment([{ asset: leasehold, book: 80_000 }], Y2026)
    expect(adjustment.net).toBe(0)
    expect(adjustment.warnings).toEqual([expect.stringContaining('IL 19 kap. 26 §')])
  })

  // IL 19 kap. 28 § andra stycket: the year the nyttjanderätt ends, what was
  // not deducted is; the book residual written off is added back.
  it('deducts what is left of a förbättringsutgift på annans fastighet the year it leaves the register', () => {
    // 400 000 from 2025: book 80 000 a year, tax 5 %. Disposed 2026-06-30:
    // book 40 000 for the half year and 280 000 written off; tax 10 000 for
    // the half year and the 370 000 not deducted.
    const leasehold = building({
      id: 'l-1',
      name: 'Ombyggnad hyrd lokal',
      category: 'leasehold_improvement',
      acquisition_date: '2025-01-01',
      acquisition_cost: 400_000,
      disposed_at: '2026-06-30',
      tax_depreciation_rate: 5,
    })
    const adjustment = buildingTaxAdjustment([{ asset: leasehold, book: 40_000, residual: 280_000 }], Y2026)
    expect(adjustment.lines).toEqual([{ assetId: 'l-1', name: 'Ombyggnad hyrd lokal', book: 320_000, tax: 380_000 }])
    expect(adjustment.net).toBe(-60_000)
    expect(adjustment.warnings).toEqual([expect.stringContaining('IL 19 kap. 28 §')])
    expect(adjustment.warnings[0]).not.toMatch(/4\.10/)
    // 2025 added 60 000 back (80 000 booked, 20 000 deducted): over the life, nothing.
    const first = buildingTaxAdjustment(
      [{ asset: { ...leasehold, disposed_at: null }, book: 80_000 }],
      { period_start: '2025-01-01', period_end: '2025-12-31' },
    )
    expect(roundOre(first.net + adjustment.net)).toBe(0)
  })

  it('still points a building sold in the year to INK2S 4.10', () => {
    const sold = building({ disposed_at: '2026-06-30' })
    const adjustment = buildingTaxAdjustment([{ asset: sold, book: 10_000, residual: 500_000 }], Y2026)
    expect(adjustment.net).toBe(0)
    expect(adjustment.warnings).toEqual([expect.stringContaining('INK2S 4.10')])
  })

  it('leaves machinery out', () => {
    const machine = building({ category: 'machinery', tax_depreciation_rate: null })
    expect(buildingTaxAdjustment([{ asset: machine, book: 10_000 }], Y2026)).toEqual({ net: 0, lines: [], warnings: [] })
  })
})
