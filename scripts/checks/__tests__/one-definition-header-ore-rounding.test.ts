/**
 * The header-ore-rounding guard catches a hand-written test of whether a
 * total is another figure rounded to whole kronor, and leaves the reads that
 * show or sort by the rounded amount.
 */
import { describe, it, expect } from 'vitest'
import { findRuleLines } from '../one-definition.mjs'
import rule from '../one-definition/header-ore-rounding.mjs'

const hits = (line: string) => findRuleLines(line, rule).length > 0

describe('header-ore-rounding', () => {
  it.each([
    "getDisplayTotal({ total: rowsTotal, currency: 'SEK', ore_rounding: true }, null).displayed === debitSide &&",
    'const rounded = getDisplayTotal({ total: exactTotal, currency, ore_rounding: true }, null)',
    'if (rounded.applies && rounded.displayed === invoiceTotal) return true',
    'if (getDisplayTotal(invoice, company).displayed !== total) return 0',
  ])('catches %s', (line) => {
    expect(hits(line)).toBe(true)
  })

  it.each([
    'const ore = headerOreRounding(header, rows)',
    'const rounding = getDisplayTotal(invoice, company)',
    '<span>{formatCurrency(rounding.displayed, invoice.currency)}</span>',
    'if (rounding.displayed <= 0) {',
    '{ total, currency: watchCurrency, ore_rounding: true, deduction_total: deductionTotal },',
  ])('leaves %s', (line) => {
    expect(hits(line)).toBe(false)
  })
})
