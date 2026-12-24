/**
 * What a run's AGI declares after the avdrag (lib/salary/avgifter-to-pay.ts):
 * the one amount the AGI, the run page, the Lönesammanställning, the MCP
 * answers and the forecast read.
 */
import { describe, expect, it } from 'vitest'
import { avgifterDeductionFields, avgifterToPayForRun, hasAvgifterDeductions, payslipsAsBooked } from '../avgifter-to-pay'
import { rdDeductionSnapshot } from '../rd-deduction'
import { regionalSupportSnapshot } from '../regional-support'

const RATES = { avgifterTotal: 0.3142, avgifterAlderspension: 0.1021 }
const row = (employee_id: string, avgifter_basis = 50_000) => ({
  employee_id,
  avgifter_basis,
  avgifter_rate: 0.3142,
  avgifter_category: 'standard',
  employee: { f_skatt_status: 'a_skatt' },
})
const rd = (...ids: string[]) => rdDeductionSnapshot('2026-12-23', ids)
const support = (...ids: string[]) => regionalSupportSnapshot(true, ids)

describe('avgifterToPayForRun', () => {
  it('is the declared avgift for a run without an avdrag', () => {
    expect(avgifterToPayForRun([row('a')], RATES)).toMatchObject({ rdDeduction: null, regionalSupport: null, amount: 15_710 })
  })

  it("follows Skatteverket's example: 15 710 less 10 000", () => {
    expect(avgifterToPayForRun([row('a')], { ...RATES, ...rd('a') }).amount).toBe(5_710)
  })

  it('takes both avdrag, the FoU-avdrag first, and never goes below ålderspensionsavgiften', () => {
    const both = avgifterToPayForRun([row('a')], { ...RATES, ...rd('a'), ...support('a') })
    expect(both.rdDeduction?.deduction).toBe(10_000)
    expect(both.regionalSupport?.deduction).toBe(605)
    expect(both.amount).toBe(5_105)
  })

  it('leaves a colleague without either at the full avgift', () => {
    expect(avgifterToPayForRun([row('a'), row('b')], { ...RATES, ...rd('a') }).amount).toBe(15_710 + 5_710)
  })
})

describe('payslipsAsBooked', () => {
  it('keeps the avdrag a run was booked with when the employee has F-skatt on the card today', () => {
    const today = { ...row('a'), employee: { first_name: 'Anna', f_skatt_status: 'f_skatt' } }
    const params = { ...RATES, ...rd('a') }
    expect(avgifterToPayForRun([today], params).rdDeduction).toBeNull()
    expect(avgifterToPayForRun(payslipsAsBooked([today]), params)).toMatchObject({ rdDeduction: { deduction: 10_000 }, amount: 5_710 })
    // The page still names the person, and a payslip whose employee is gone stays as it is.
    expect(payslipsAsBooked([today])[0].employee.first_name).toBe('Anna')
    expect(payslipsAsBooked([{ ...row('a'), employee: null }])[0].employee).toBeNull()
  })
})

describe('hasAvgifterDeductions', () => {
  it('says whether the run was calculated with one', () => {
    expect(hasAvgifterDeductions({ ...RATES, ...rd('a') })).toBe(true)
    expect(hasAvgifterDeductions({ ...RATES, ...support('a') })).toBe(true)
    expect(hasAvgifterDeductions(RATES)).toBe(false)
    expect(hasAvgifterDeductions(null)).toBe(false)
  })
})

describe('avgifterDeductionFields', () => {
  it('adds the avdrag there are and what is left to pay', () => {
    expect(avgifterDeductionFields([row('a')], { ...RATES, ...rd('a') })).toEqual({
      rd_deduction_amount: 10_000,
      avgifter_to_pay_amount: 5_710,
    })
    expect(avgifterDeductionFields([row('a')], { ...RATES, ...support('a') })).toEqual({
      regional_support_amount: 5_000,
      avgifter_to_pay_amount: 10_710,
    })
  })

  it('adds nothing without one, also when it was on and gave nothing', () => {
    expect(avgifterDeductionFields([row('a')], RATES)).toEqual({})
    expect(avgifterDeductionFields([row('b')], { ...RATES, ...rd('a') })).toEqual({})
  })
})
