import { describe, expect, it } from 'vitest'
import {
  externalPayLinesInsertColumns,
  isExternalPayLinesRun,
  splitGivenLeaveAtVacationCap,
} from '../external-pay-lines'

const sentRow = (item_type: string, amount: number, is_vacation_basis = false) => ({
  id: `li-${item_type}-${amount}`,
  item_type,
  amount,
  is_vacation_basis,
})

describe('isExternalPayLinesRun', () => {
  it('is true only for a run marked true', () => {
    expect(isExternalPayLinesRun({ external_pay_lines: true })).toBe(true)
    expect(isExternalPayLinesRun({ external_pay_lines: false })).toBe(false)
    expect(isExternalPayLinesRun({ external_pay_lines: 'true' })).toBe(false)
    expect(isExternalPayLinesRun({})).toBe(false)
    expect(isExternalPayLinesRun(null)).toBe(false)
    expect(isExternalPayLinesRun(undefined)).toBe(false)
  })
})

describe('externalPayLinesInsertColumns', () => {
  it('writes the column only for a given run, so an ordinary insert needs no migration', () => {
    expect(externalPayLinesInsertColumns(true)).toEqual({ external_pay_lines: true })
    expect(externalPayLinesInsertColumns(false)).toEqual({})
    expect(externalPayLinesInsertColumns(undefined)).toEqual({})
  })
})

describe('splitGivenLeaveAtVacationCap', () => {
  it('splits a sent VAB deduction in the share the register lies past the cap', () => {
    const derived = [
      { item_type: 'vab', amount: -1000, is_vacation_basis: false },
      { item_type: 'vab', amount: -3000, is_vacation_basis: true },
    ]
    const result = splitGivenLeaveAtVacationCap([sentRow('vab', -4100)], derived)

    expect(result).toEqual([
      { id: 'li-vab--4100', item_type: 'vab', amount: -1025, is_vacation_basis: false },
      { id: 'li-vab--4100', item_type: 'vab', amount: -3075, is_vacation_basis: true },
    ])
  })

  it('takes the past-cap part on the decimals, not on the float share', () => {
    // 3 of 10 days past the cap: 1 000,15 x 300 / 1 000 is exactly 300,045 kr.
    // The float share 0,3 gives 300,0449..., one öre short on the past-cap part.
    const derived = [
      { item_type: 'vab', amount: -700, is_vacation_basis: false },
      { item_type: 'vab', amount: -300, is_vacation_basis: true },
    ]
    expect(splitGivenLeaveAtVacationCap([sentRow('vab', -1000.15)], derived)).toEqual([
      { id: 'li-vab--1000.15', item_type: 'vab', amount: -700.1, is_vacation_basis: false },
      { id: 'li-vab--1000.15', item_type: 'vab', amount: -300.05, is_vacation_basis: true },
    ])
  })

  it('keeps the sum of every row to the öre', () => {
    const derived = [
      { item_type: 'parental_leave', amount: -1, is_vacation_basis: false },
      { item_type: 'parental_leave', amount: -2, is_vacation_basis: true },
    ]
    const sent = [sentRow('parental_leave', -1000.01), sentRow('parental_leave', -333.33)]
    const result = splitGivenLeaveAtVacationCap(sent, derived)

    for (const row of sent) {
      const parts = result.filter((part) => part.id === row.id)
      expect(parts).toHaveLength(2)
      expect(Math.round(parts.reduce((sum, part) => sum + part.amount, 0) * 100)).toBe(Math.round(row.amount * 100))
    }
  })

  it('moves the whole row when every registered day lies past the cap', () => {
    const derived = [{ item_type: 'vab', amount: -2000, is_vacation_basis: true }]
    expect(splitGivenLeaveAtVacationCap([sentRow('vab', -1800)], derived)).toEqual([
      { id: 'li-vab--1800', item_type: 'vab', amount: -1800, is_vacation_basis: true },
    ])
  })

  it('leaves the rows as sent when no registered day lies past the cap', () => {
    const sent = [sentRow('vab', -1800), sentRow('parental_leave', -900)]
    const derived = [
      { item_type: 'vab', amount: -2000, is_vacation_basis: false },
      { item_type: 'parental_leave', amount: -1000, is_vacation_basis: false },
    ]
    expect(splitGivenLeaveAtVacationCap(sent, derived)).toEqual(sent)
  })

  it('leaves the rows as sent when the register prices the days at 0 (hourly pay): no share is read from the day counts', () => {
    // Hourly pay's base holds only worked hours plus the within-cap absence
    // hours; the past-cap hours were never in it, so nothing is taken out.
    const sent = [sentRow('vab', -1000)]
    const derived = [
      { item_type: 'vab', amount: 0, quantity: 1, is_vacation_basis: false },
      { item_type: 'vab', amount: 0, quantity: 1, is_vacation_basis: true },
    ]
    expect(splitGivenLeaveAtVacationCap(sent, derived)).toEqual(sent)
  })

  it('leaves the rows as sent when the register holds no days of the type', () => {
    const sent = [sentRow('vab', -1800)]
    expect(splitGivenLeaveAtVacationCap(sent, [])).toEqual(sent)
    expect(
      splitGivenLeaveAtVacationCap(sent, [{ item_type: 'parental_leave', amount: -500, is_vacation_basis: true }]),
    ).toEqual(sent)
  })

  it('splits each capped type by its own share and passes other types through', () => {
    const sent = [sentRow('monthly_salary', 36000, true), sentRow('vab', -1000), sentRow('sick_day2_14', -800)]
    const derived = [
      { item_type: 'vab', amount: -500, is_vacation_basis: false },
      { item_type: 'vab', amount: -500, is_vacation_basis: true },
      { item_type: 'parental_leave', amount: -700, is_vacation_basis: true },
    ]
    const result = splitGivenLeaveAtVacationCap(sent, derived)

    expect(result).toEqual([
      sent[0],
      { ...sent[1], amount: -500 },
      { ...sent[1], amount: -500, is_vacation_basis: true },
      sent[2],
    ])
  })

  it('does not split a row already in the underlag a second time', () => {
    const derived = [
      { item_type: 'vab', amount: -500, is_vacation_basis: false },
      { item_type: 'vab', amount: -500, is_vacation_basis: true },
    ]
    const flagged = sentRow('vab', -1000, true)
    expect(splitGivenLeaveAtVacationCap([flagged], derived)).toEqual([flagged])
  })

  it('splits a sent repayment (a positive row) in the same share', () => {
    const derived = [
      { item_type: 'vab', amount: -250, is_vacation_basis: false },
      { item_type: 'vab', amount: -750, is_vacation_basis: true },
    ]
    expect(splitGivenLeaveAtVacationCap([sentRow('vab', 400)], derived)).toEqual([
      { id: 'li-vab-400', item_type: 'vab', amount: 100, is_vacation_basis: false },
      { id: 'li-vab-400', item_type: 'vab', amount: 300, is_vacation_basis: true },
    ])
  })
})
