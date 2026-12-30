/**
 * The paid-by-customer guard catches what a customer paid worked out in place
 * from paid_amount, and leaves the reskontra's own uses of the column.
 */
import { describe, it, expect } from 'vitest'
import { findRuleLines } from '../one-definition.mjs'
import rule from '../one-definition/paid-by-customer.mjs'

const hits = (line: string) => findRuleLines(line, rule).length > 0

describe('paid-by-customer', () => {
  it.each([
    "const paidAmount = invoice.paid_amount ?? (invoice.status === 'paid' ? amountToPay : 0)",
    'return invoice.paid_amount ?? getAmountToPay(invoice, company).toPay',
    'const paid = row.paid_amount ?? toPay',
    '<span className="tabular-nums">{formatCurrency(invoice.paid_amount ?? 0, invoice.currency)}</span>',
  ])('catches %s', (line) => {
    expect(hits(line)).toBe(true)
  })

  it.each([
    'const paidAmount = paidByCustomer(invoice, amountToPay)',
    'const remaining = invoice.remaining_amount ?? roundOre(invoice.total - (invoice.paid_amount ?? 0))',
    'paid_amount: invoice.paid_amount ?? null,',
  ])('leaves %s', (line) => {
    expect(hits(line)).toBe(false)
  })
})
