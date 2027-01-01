/**
 * The part-paid-remainder guard catches the rest of a part-paid invoice worked
 * out in place, and leaves the reskontra's own open amount alone.
 */
import { describe, it, expect } from 'vitest'
import { findRuleLines } from '../one-definition.mjs'
import rule from '../one-definition/part-paid-remainder.mjs'

const hits = (line: string) => findRuleLines(line, rule).length > 0

describe('part-paid-remainder', () => {
  it.each([
    ': amountToPay - (invoice.paid_amount ?? 0)',
    'const left = getAmountToPay(invoice, company).toPay - Number(invoice.paid_amount)',
    'const left = roundOre(toPay - paidAmount)',
    'const left = roundOre(invoice.remaining_amount + getDisplayTotal(invoice, company).roundingDelta)',
    'amount: row.remaining_amount + row.ore_rounding_amount,',
  ])('catches %s', (line) => {
    expect(hits(line)).toBe(true)
  })

  it.each([
    'const left = remainderToPay(invoice, company)',
    'const remaining = invoice.remaining_amount ?? roundOre(invoice.total - (invoice.paid_amount ?? 0))',
    'const paidAmount = paidByCustomer(invoice, amountToPay)',
    'amount_to_pay: toPay, paid_amount: invoice.paid_amount,',
  ])('leaves %s', (line) => {
    expect(hits(line)).toBe(false)
  })
})
