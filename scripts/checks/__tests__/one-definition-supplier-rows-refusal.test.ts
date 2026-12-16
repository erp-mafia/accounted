/**
 * The supplier-rows-refusal guard catches the refusal built by hand, and
 * leaves the doors that ask the definition.
 */
import { describe, it, expect } from 'vitest'
import { findRuleLines } from '../one-definition.mjs'
import rule from '../one-definition/supplier-rows-refusal.mjs'

const hits = (line: string) => findRuleLines(line, rule).length > 0

describe('supplier-rows-refusal', () => {
  it.each([
    "if (!invoice.items?.length) return { ok: false, code: 'SI_CASH_NO_ROWS' }",
    "return { error: 'Fakturan saknar rader', errorCode: 'SI_CASH_NO_ROWS', status: 409 }",
    "if (items.length === 0) return { ok: false, code: 'SI_BOOK_NO_ROWS' }",
    "return { errorCode: 'SI_BOOK_NO_ROWS' }",
  ])('catches %s', (line) => {
    expect(hits(line)).toBe(true)
  })

  it.each([
    "const noRows = supplierRowsRefusal({ verifikat: 'cash_payment', useCashEntry, ownLines: !!input.lines, items: invoice.items })",
    "const noRows = supplierRowsRefusal({ verifikat: 'registration', items })",
    "expect(body.error.code).toBe('SI_CASH_NO_ROWS')",
    'SI_CASH_NO_ROWS: {',
    'SI_BOOK_NO_ROWS: {',
  ])('leaves %s', (line) => {
    expect(hits(line)).toBe(false)
  })
})
