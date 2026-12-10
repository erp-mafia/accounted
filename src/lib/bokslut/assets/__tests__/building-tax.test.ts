import { describe, expect, it } from 'vitest'
import {
  buildingTaxAdjustment,
  isTaxRealProperty,
  realPropertyOnTaxPlan,
  realPropertyWithLaterTaxPlan,
  realPropertyWithoutTaxPlan,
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

describe('the real property the K3 deferred tax is computed on (K3 29.14)', () => {
  const onPlan = building({ id: 'on-plan', name: 'Kontorshus' })
  const noRate = building({ id: 'no-rate', name: 'Lagerhus', tax_depreciation_rate: null })
  const lateDeclared = building({ id: 'late', name: 'Verkstad', tax_plan_applies_from: '2027-01-01' })
  const leasehold = building({ id: 'lease', name: 'Ombyggnad', category: 'leasehold_improvement', tax_depreciation_rate: null })
  const mark = building({ id: 'mark', name: 'Tomt', category: 'land', tax_depreciation_rate: null })
  const sold = building({ id: 'sold', name: 'Sålt hus', tax_depreciation_rate: null, disposed_at: '2026-06-30' })
  const bought = building({ id: 'bought', name: 'Nytt hus', tax_depreciation_rate: null, acquisition_date: '2027-02-01' })
  const machine = building({ id: 'machine', name: 'Svarv', category: 'machinery', tax_depreciation_rate: null })
  const register = [onPlan, noRate, lateDeclared, leasehold, mark, sold, bought, machine]

  it('splits what is held on the balansdag into a plan that reaches the year and no plan stated at all', () => {
    expect(realPropertyOnTaxPlan(register, Y2026).map((asset) => asset.id)).toEqual(['on-plan'])
    // Mark takes no plan and is never missing one; what was sold or not yet
    // bought on the balansdag, and an inventarie, are not asked about. A plan
    // stated after the year was closed is neither: the year was declared
    // without it.
    expect(realPropertyWithoutTaxPlan(register, Y2026).map((asset) => asset.name)).toEqual(['Lagerhus', 'Ombyggnad'])
  })

  it('reads a plan stated after a closed year as reaching only the years after it', () => {
    const Y2027 = { period_start: '2027-01-01', period_end: '2027-12-31' }
    expect(realPropertyOnTaxPlan([lateDeclared], Y2027).map((asset) => asset.id)).toEqual(['late'])
    expect(realPropertyWithoutTaxPlan([lateDeclared], Y2027)).toEqual([])
    expect(realPropertyWithLaterTaxPlan([lateDeclared], Y2027)).toEqual([])
  })

  it('names, apart from both, what is held with a plan stated that applies from a later year', () => {
    // Held on the balansdag with a plan that does not reach the year: only
    // the late one. Mark, a sold or unbought building and an inventarie are
    // never named, nor one with no plan or a plan that reaches the year.
    const soldLate = building({ id: 'sold-late', name: 'Sålt hus', tax_plan_applies_from: '2027-01-01', disposed_at: '2026-06-30' })
    expect(realPropertyWithLaterTaxPlan([...register, soldLate], Y2026).map((asset) => asset.name)).toEqual(['Verkstad'])
  })

  // Close 2025, state the plan (the database sets it to apply from 2026),
  // open 2025 again: the plan still does not reach 2025, which was declared
  // with the book depreciation as its deduction.
  it('leaves the year declared before the plan was stated as it was declared, also once it is opened again', () => {
    const Y2025 = { period_start: '2025-01-01', period_end: '2025-12-31' }
    const stated = building({ id: 'stated', name: 'Verkstad', tax_plan_applies_from: '2026-01-01' })
    expect(taxPlanForYear(stated, Y2025.period_start)).toBeNull()
    expect(realPropertyOnTaxPlan([stated], Y2025)).toEqual([])
    expect(realPropertyWithoutTaxPlan([stated], Y2025)).toEqual([])
    const declared = buildingTaxAdjustment([{ asset: stated, book: 30_000 }], Y2025)
    expect(declared.net).toBe(0)
    expect(declared.lines).toEqual([{ assetId: 'stated', name: 'Verkstad', book: 30_000, tax: null }])
    // The next year takes the plan.
    expect(realPropertyOnTaxPlan([stated], Y2026).map((asset) => asset.id)).toEqual(['stated'])
    expect(buildingTaxAdjustment([{ asset: stated, book: 30_000 }], Y2026).net).toBe(10_000)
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

  // A plan stated in 2026 after 2024 and 2025 were closed: those years were
  // declared without 4.9, so their book depreciation stood as the deduction.
  describe('a plan stated after closed years', () => {
    const Y2025 = { period_start: '2025-01-01', period_end: '2025-12-31' }
    const lease = (overrides: Partial<Asset> = {}) =>
      building({
        id: 'l-2',
        name: 'Ombyggnad',
        category: 'leasehold_improvement',
        acquisition_date: '2024-01-01',
        acquisition_cost: 100_000,
        tax_depreciation_rate: 5,
        ...overrides,
      })

    it('deducts at lease end only what the book did not (IL 19 kap. 28 §)', () => {
      // Book 20 000 a year; 40 000 deducted in 2024-2025 as book depreciation.
      const late = lease({ tax_plan_applies_from: '2026-01-01', disposed_at: '2026-12-31' })
      const adjustment = buildingTaxAdjustment([{ asset: late, book: 20_000, residual: 40_000, bookBeforePlan: 40_000 }], Y2026)
      // 5 000 on the plan and the 55 000 left of 100 000; the book 20 000 and 40 000 back.
      expect(adjustment.lines).toEqual([{ assetId: 'l-2', name: 'Ombyggnad', book: 60_000, tax: 60_000 }])
      expect(adjustment.net).toBe(0)
    })

    it('deducts the plan from acquisition when the plan was stated then, netting to zero', () => {
      const early = lease({ tax_plan_applies_from: '2024-01-01' })
      const years = [
        buildingTaxAdjustment([{ asset: early, book: 20_000 }], { period_start: '2024-01-01', period_end: '2024-12-31' }),
        buildingTaxAdjustment([{ asset: early, book: 20_000 }], Y2025),
        buildingTaxAdjustment(
          [{ asset: { ...early, disposed_at: '2026-12-31' }, book: 20_000, residual: 40_000 }],
          Y2026,
        ),
      ]
      expect(years.map((year) => year.net)).toEqual([15_000, 15_000, -30_000])
      // 5 000 + 5 000 + 5 000 + 85 000 deducted: the cost, no more.
      expect(years[2].lines[0].tax).toBe(90_000)
    })

    it('stops the yearly plan once book and plan together reach the basis', () => {
      const late = lease({ tax_plan_applies_from: '2026-01-01' })
      const year = (start: number) =>
        buildingTaxAdjustment([{ asset: late, book: 0, bookBeforePlan: 40_000 }], {
          period_start: `${start}-01-01`,
          period_end: `${start}-12-31`,
        }).lines[0].tax
      // 40 000 + 12 x 5 000 = 100 000 by the end of 2037.
      expect(year(2037)).toBe(5_000)
      expect(year(2038)).toBe(0)
    })

    it('gives the tax value net of the book charge before the plan', () => {
      const plan = taxPlanOf(lease())!
      expect(taxValueAt(plan, '2026-12-31', { appliesFrom: '2026-01-01', bookBeforePlan: 40_000 })).toBe(55_000)
      // The plan from acquisition: three years at 5 %.
      expect(taxValueAt(plan, '2026-12-31')).toBe(85_000)
    })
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
