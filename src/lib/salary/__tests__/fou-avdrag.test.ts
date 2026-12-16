import { describe, it, expect } from 'vitest'
import {
  avgiftAfterDeductionsForRun,
  avgiftDeductionsForRun,
  claimsAvgiftDeduction,
  computeFouAvdrag,
  fouEmployeeIds,
  FOU_AVDRAG_MAX_PER_PERIOD,
} from '../fou-avdrag'
import type { RegionalSupportRunRow } from '../regional-support'

// FoU-avdrag: lag (2023:747) 6-8 §§, Skatteverket kontroller S_102/S_104,
// S_194 (FK475 <= 20 % of FK470, <= 3 000 000 kr) and B_001 (FK470 only
// full-rate underlag).

const PARAMS = { avgifterTotal: 0.3142, avgifterAlderspension: 0.1021, avgifterYouthSalaryCap: 25000 }

const row = (over: Partial<Parameters<typeof computeFouAvdrag>[0][number]> = {}) => ({
  basis: 40000,
  rate: 0.3142,
  category: 'standard' as string | null,
  overrideAmount: null as number | null,
  ...over,
})

describe('computeFouAvdrag', () => {
  it('deducts 20 % of the eligible underlag, öretal dropped', () => {
    expect(computeFouAvdrag([row()], PARAMS)).toEqual({ underlag: 40000, deduction: 8000 })
    expect(computeFouAvdrag([row({ basis: 12345.67 })], PARAMS)).toEqual({ underlag: 12345, deduction: 2469 })
  })

  it('caps the avdrag at 3 000 000 kr per month but declares the whole underlag', () => {
    const rows = Array.from({ length: 200 }, () => row({ basis: 100000 }))
    expect(computeFouAvdrag(rows, PARAMS)).toEqual({ underlag: 20_000_000, deduction: FOU_AVDRAG_MAX_PER_PERIOD })
  })

  it('leaves out 67+ rows, rows without avgift and manual avgift overrides', () => {
    expect(
      computeFouAvdrag(
        [
          row({ rate: 0.1021, category: 'reduced_65plus' }),
          row({ rate: 0, category: 'exempt' }),
          row({ basis: 0 }),
          row({ overrideAmount: 4568 }),
        ],
        PARAMS,
      ),
    ).toBeNull()
  })

  it('counts only the full-rate part of a youth payslip (B_001)', () => {
    expect(computeFouAvdrag([row({ basis: 30000, rate: 0.2081, category: 'youth' })], PARAMS)).toEqual({
      underlag: 5000,
      deduction: 1000,
    })
    expect(computeFouAvdrag([row({ basis: 20000, rate: 0.2081, category: 'youth' })], PARAMS)).toBeNull()
  })

  it('never takes the avgift below the ålderspensionsavgift', () => {
    // A hypothetical full sats of 25 % leaves 25 - 10,21 = 14,79 % of room.
    expect(computeFouAvdrag([row()], { ...PARAMS, avgifterTotal: 0.25 })).toEqual({
      underlag: 40000,
      deduction: 5916,
    })
  })
})

describe('fouEmployeeIds', () => {
  it('reads the frozen ids and ignores anything else', () => {
    expect([...fouEmployeeIds({ salary_fou_employee_ids: ['a', 1, null, 'b'] })]).toEqual(['a', 'b'])
    expect(fouEmployeeIds({ salary_fou_employee_ids: 'a' }).size).toBe(0)
    expect(fouEmployeeIds(null).size).toBe(0)
  })
})

describe('avgiftDeductionsForRun', () => {
  const runRow = (over: Partial<RegionalSupportRunRow> = {}): RegionalSupportRunRow => ({
    employee_id: 'ceo',
    avgifter_basis: 40000,
    avgifter_rate: 0.3142,
    avgifter_category: 'standard',
    ...over,
  })

  it('is nothing unless the snapshot names the employee', () => {
    expect(avgiftDeductionsForRun([runRow()], PARAMS)).toEqual({ fou: null, regional: null, total: 0 })
  })

  it('counts only the employees in the snapshot', () => {
    const params = { ...PARAMS, salary_fou_employee_ids: ['ceo'] }
    expect(avgiftDeductionsForRun([runRow(), runRow({ employee_id: 'sales' })], params).fou).toEqual({
      underlag: 40000,
      deduction: 8000,
    })
    expect(avgiftDeductionsForRun([runRow({ employee_id: null })], params).fou).toBeNull()
  })

  it('reads the rows the AGI declares: borttag and F-skatt rows form no underlag', () => {
    const params = { ...PARAMS, salary_fou_employee_ids: ['ceo'] }
    expect(avgiftDeductionsForRun([runRow()], params).total).toBe(8000)
    expect(avgiftDeductionsForRun([runRow({ removed_from_agi: true })], params).fou).toBeNull()
    expect(avgiftDeductionsForRun([runRow({ employee: { f_skatt_status: 'f_skatt' } })], params).fou).toBeNull()
  })

  it('gives FK487, what Skatteverket draws: 12 568 less 8 000', () => {
    const params = { ...PARAMS, salary_fou_employee_ids: ['ceo'] }
    expect(avgiftAfterDeductionsForRun([runRow()], params)).toBe(4568)
    expect(avgiftAfterDeductionsForRun([runRow(), runRow({ employee_id: 'sales' })], params)).toBe(17136)
  })

  it('has no amount after deductions when the run claims none', () => {
    expect(avgiftAfterDeductionsForRun([runRow()], PARAMS)).toBeNull()
  })

  it('never rounds FK487 below the ålderspensionsavgift on an underlag of a few kronor', () => {
    // 5 kr: avgift 1 kr, floor ceil(0,51) = 1 kr, so nothing is left to deduct.
    const params = { ...PARAMS, salary_fou_employee_ids: ['ceo'] }
    expect(avgiftDeductionsForRun([runRow({ avgifter_basis: 5 })], params).fou).toBeNull()
  })

  it('keeps a row with a manual avgift out of the floor both avdrag share', () => {
    const params = { ...PARAMS, salary_fou_employee_ids: ['ceo'], salary_regional_support: true }
    const zeroed = { employee_id: 'board', avgifter_amount_override: 0 }
    // The booking reads the stored basis, the AGI the overridden one: same answer.
    const stored = avgiftDeductionsForRun([runRow(), runRow(zeroed)], params)
    const overridden = avgiftDeductionsForRun([runRow(), runRow({ ...zeroed, avgifter_basis_override: 0 })], params)
    expect(stored.regional?.deduction).toBe(484)
    expect(stored).toEqual(overridden)
  })

  it('leaves regionalt stöd alone without a FoU-avdrag', () => {
    const result = avgiftDeductionsForRun([runRow({ employee_id: 'sales' })], {
      ...PARAMS,
      salary_regional_support: true,
      salary_fou_employee_ids: ['ceo'],
    })
    expect(result).toEqual({ fou: null, regional: { underlag: 40000, deduction: 4000 }, total: 4000 })
  })

  it('takes the FoU-avdrag first and caps regionalt stöd at the ålderspensionsavgift (lag 2001:1170 5 och 7 §§)', () => {
    const result = avgiftDeductionsForRun([runRow()], {
      ...PARAMS,
      salary_regional_support: true,
      salary_fou_employee_ids: ['ceo'],
    })
    // 12 568 - 8 000 - ceil(40 000 × 10,21 %) = 484.
    expect(result).toEqual({
      fou: { underlag: 40000, deduction: 8000 },
      regional: { underlag: 40000, deduction: 484 },
      total: 8484,
    })
  })
})

describe('claimsAvgiftDeduction', () => {
  it('is true for a run with FoU employees or regionalt stöd, and for no other', () => {
    expect(claimsAvgiftDeduction({ salary_fou_employee_ids: ['ceo'] })).toBe(true)
    expect(claimsAvgiftDeduction({ salary_regional_support: true })).toBe(true)
    expect(claimsAvgiftDeduction({ salary_fou_employee_ids: [] })).toBe(false)
    expect(claimsAvgiftDeduction(null)).toBe(false)
  })
})
