/**
 * The supplier-cash-rows-refusal guard catches the refusal built by hand, and
 * leaves the doors that ask the definition.
 */
import { describe, it, expect } from 'vitest'
import { findRuleLines } from '../one-definition.mjs'
import rule from '../one-definition/supplier-cash-rows-refusal.mjs'

const hits = (line: string) => findRuleLines(line, rule).length > 0

describe('supplier-cash-rows-refusal', () => {
  it.each([
    "if (!invoice.items?.length) return { ok: false, code: 'SI_CASH_NO_ROWS' }",
    "return { error: 'Fakturan saknar rader', errorCode: 'SI_CASH_NO_ROWS', status: 409 }",
  ])('catches %s', (line) => {
    expect(hits(line)).toBe(true)
  })

  it.each([
    'const noRows = supplierCashRowsRefusal({ useCashEntry, ownLines: !!input.lines, items: invoice.items })',
    "expect(body.error.code).toBe('SI_CASH_NO_ROWS')",
    'SI_CASH_NO_ROWS: {',
  ])('leaves %s', (line) => {
    expect(hits(line)).toBe(false)
  })
})
