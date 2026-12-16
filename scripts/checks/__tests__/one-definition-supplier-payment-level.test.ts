/**
 * The guard of the supplier payment level catches a level mapped from the
 * matcher's pass by hand, and leaves the shared answer alone.
 */
import { describe, it, expect } from 'vitest'
import { findRuleLines } from '../one-definition.mjs'
import rule from '../one-definition/supplier-payment-level.mjs'

const hits = (line: string) => findRuleLines(line, rule).length > 0

describe('supplier-payment-level', () => {
  it.each([
    "const LEVEL = { payment_reference: 'exakt', amount_bankgiro: 'stark' }",
    "const level = match.matchMethod === 'amount_date' ? 'trolig' : null",
  ])('catches %s', (line) => {
    expect(hits(line)).toBe(true)
  })

  it.each([
    'const level = supplierInvoiceMatchLevel(row, invoice)',
    "payment_reference: 'reason_payment_reference',",
    "if (level === 'exakt') preselect(row)",
  ])('leaves %s', (line) => {
    expect(hits(line)).toBe(false)
  })
})
