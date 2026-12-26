import { describe, expect, it } from 'vitest'
import { declaredAvgifterForRun } from '../declared-avgifter'
import {
  monthCalculationParams,
  rdDeductionForRun,
  rdDeductionSnapshot,
  RD_DEDUCTION_PARAM,
  type RdDeductionRunRow,
} from '../rd-deduction'
import { regionalSupportForRun, regionalSupportSnapshot } from '../regional-support'

// FoU-avdrag, lag (2023:747). The two worked examples are Skatteverket's own
// ("Forskningsavdrag", skatteverket.se, read 2026-12-23).

const PARAMS = {
  avgifterTotal: 0.3142,
  avgifterAlderspension: 0.1021,
  avgifterReduced65plus: 0.1021,
  avgifterYouthRate: 0.2081,
  avgifterYouthSalaryCap: 25000,
}

const row = (employee_id: string, avgifter_basis: number, over: Partial<RdDeductionRunRow> = {}): RdDeductionRunRow => ({
  employee_id,
  avgifter_basis,
  avgifter_rate: 0.3142,
  avgifter_category: 'standard',
  ...over,
})

const counting = (...ids: string[]) => ({ ...PARAMS, ...rdDeductionSnapshot('2026-12-23', ids) })

const figures = (rows: RdDeductionRunRow[], params: Record<string, unknown>) => {
  const deduction = rdDeductionForRun(rows, params)
  return deduction && { underlag: deduction.underlag, deduction: deduction.deduction }
}

describe('rdDeductionForRun: Skatteverket examples', () => {
  it('example 1: 50 000 kr at the full rate, 15 710 less 10 000 is 5 710', () => {
    const rows = [row('a', 50000)]
    const params = counting('a')
    expect(figures(rows, params)).toEqual({ underlag: 50000, deduction: 10000 })
    expect(declaredAvgifterForRun(rows, params).totalAmount - 10000).toBe(5710)
  })

  it('example 2: a youth payslip of 50 000 kr stops at the ålderspensionsavgift, 7 952', () => {
    // 25 000 at 20.81 % is 5 202, 25 000 at 31.42 % is 7 855, together 13 057;
    // the floor is 5 105, so at most 7 952 comes off, not 10 000.
    const rows = [row('a', 50000, { avgifter_category: 'youth', avgifter_rate: 0.2081 })]
    const params = counting('a')
    expect(declaredAvgifterForRun(rows, params).totalAmount).toBe(13057)
    expect(figures(rows, params)).toEqual({ underlag: 50000, deduction: 7952 })
  })
})

describe('rdDeductionForRun: a declaration filed by hand', () => {
  it('gives its ruta 470, 475 and 487: 40 000, 8 000 and 4 568 (reported in #5276)', () => {
    const rows = [row('a', 40000)]
    expect(figures(rows, counting('a'))).toEqual({ underlag: 40000, deduction: 8000 })
    expect(declaredAvgifterForRun(rows, counting('a')).totalAmount - 8000).toBe(4568)
  })
})

describe('rdDeductionForRun: who and how much', () => {
  it('makes no avdrag unless the run snapshot names the employee', () => {
    expect(rdDeductionForRun([row('a', 50000)], PARAMS)).toBeNull()
    expect(rdDeductionForRun([row('a', 50000)], null)).toBeNull()
    expect(rdDeductionForRun([row('b', 50000)], counting('a'))).toBeNull()
    expect(rdDeductionForRun([row('a', 50000, { employee_id: null })], counting('a'))).toBeNull()
  })

  it('drops öretal per person, so runs of one month add up to their declaration', () => {
    const rows = [row('a', 12347.9), row('b', 12347.9)]
    const together = rdDeductionForRun(rows, counting('a', 'b'))
    // 20 % of 12 347 is 2 469.40.
    expect(together).toMatchObject({ underlag: 24694, deduction: 4938 })
    expect(Object.fromEntries(together!.byEmployee)).toEqual({ a: 2469, b: 2469 })
    const apart = [rows[0], rows[1]].map((r) => rdDeductionForRun([r], counting(r.employee_id!))!.deduction)
    expect(apart[0] + apart[1]).toBe(4938)
  })

  it('counts nobody with only ålderspensionsavgift, no avgift, a manual avgift, F-skatt or a borttag', () => {
    const rows = [
      row('senior', 50000, { avgifter_rate: 0.1021, avgifter_category: 'reduced_65plus' }),
      row('exempt', 50000, { avgifter_rate: 0, avgifter_category: 'exempt' }),
      row('manual', 50000, { avgifter_amount_override: 5710 }),
      row('fskatt', 0, { avgifter_rate: 0, avgifter_category: 'exempt' }),
      row('removed', 50000, { removed_from_agi: true }),
      row('nopay', 0),
    ]
    expect(rdDeductionForRun(rows, counting(...rows.map((r) => r.employee_id!)))).toBeNull()
  })

  it('stops at 3 000 000 kr a month for everybody together, on the whole underlag', () => {
    // 20 % of 8 000 000 is 1 600 000 each.
    const rows = [row('a', 8_000_000), row('b', 8_000_000)]
    const deduction = rdDeductionForRun(rows, counting('a', 'b'))!
    expect(deduction).toMatchObject({ underlag: 16_000_000, deduction: 3_000_000 })
    expect(Object.fromEntries(deduction.byEmployee)).toEqual({ a: 1_600_000, b: 1_400_000 })
  })

  it('never breaks the checks of the declaration: S_194 and the floor, whatever the pay', () => {
    for (let basis = 1; basis < 90000; basis += 777.77) {
      for (const category of ['standard', 'youth']) {
        const rows = [row('a', basis, { avgifter_category: category, avgifter_rate: category === 'youth' ? 0.2081 : 0.3142 })]
        const params = counting('a')
        const deduction = rdDeductionForRun(rows, params)
        if (!deduction) continue
        expect(deduction.deduction).toBeLessThanOrEqual(deduction.underlag * 0.2)
        const left = declaredAvgifterForRun(rows, params).totalAmount - deduction.deduction
        // Whole kronor per sats: under a krona per sats below the exact floor.
        expect(left).toBeGreaterThan(deduction.underlag * 0.1021 - 2)
      }
    }
  })
})

describe('the snapshot', () => {
  it('is absent when nobody counts and before the rule applied', () => {
    expect(rdDeductionSnapshot('2026-12-23', [])).toEqual({})
    expect(rdDeductionSnapshot('2023-12-22', ['a'])).toEqual({})
  })

  it('freezes the rule the run was calculated with', () => {
    const params = rdDeductionSnapshot('2024-01-01', ['a'])
    expect(params).toEqual({ [RD_DEDUCTION_PARAM]: { employee_ids: ['a'], percent: 20, max_per_month: 3_000_000 } })
  })

  it('counts everybody the runs of one month counted, and leaves a single run alone', () => {
    const month = monthCalculationParams([PARAMS, counting('a'), counting('b')])
    expect(month).toMatchObject({ ...PARAMS, [RD_DEDUCTION_PARAM]: { employee_ids: ['a', 'b'] } })
    expect(monthCalculationParams([PARAMS])).toBe(PARAMS)
    expect(monthCalculationParams([null])).toBeNull()
  })
})

describe('with regionalt stöd (lag 2001:1170, 7 §)', () => {
  const both = (fou: string[], regional: string[]) => ({ ...counting(...fou), ...regionalSupportSnapshot(true, regional) })

  it('takes the FoU-avdrag first and regionalt stöd from what is left above the floor', () => {
    // 30 000 at 31.42 %: 9 426 less 6 000 is 3 426, and the floor is 3 063.
    const rows = [row('a', 30000)]
    const params = both(['a'], ['a'])
    expect(figures(rows, params)).toEqual({ underlag: 30000, deduction: 6000 })
    expect(regionalSupportForRun(rows, params)).toEqual({ underlag: 30000, deduction: 363 })
    expect(9426 - 6000 - 363).toBe(3063)
  })

  it('leaves the colleagues their whole 10 %', () => {
    const rows = [row('a', 30000), row('b', 30000)]
    expect(regionalSupportForRun(rows, both(['a'], ['a', 'b']))).toEqual({ underlag: 60000, deduction: 3363 })
    expect(regionalSupportForRun(rows, both(['a'], ['b']))).toEqual({ underlag: 30000, deduction: 3000 })
  })

  it('gives regionalt stöd nothing on a youth payslip the FoU-avdrag took to the floor', () => {
    const rows = [row('a', 20000, { avgifter_category: 'youth', avgifter_rate: 0.2081 })]
    const params = both(['a'], ['a'])
    // 20 % would be 4 000; the room above 10.21 % is 2 120.
    expect(figures(rows, params)).toEqual({ underlag: 20000, deduction: 2120 })
    expect(regionalSupportForRun(rows, params)).toBeNull()
  })
})

it('leaves the declared avgifter themselves unchanged: the avdrag has boxes of its own', () => {
  expect(declaredAvgifterForRun([row('a', 50000)], counting('a'))).toEqual(declaredAvgifterForRun([row('a', 50000)], PARAMS))
})
