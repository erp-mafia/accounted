/**
 * The guard of "a bank line pays Skatteverket" catches a question asked
 * without the company's own OCR, however the row is written, and the bank
 * filter written by hand.
 */
import { describe, it, expect } from 'vitest'
import { findRuleLines } from '../one-definition.mjs'
import rule from '../one-definition/skatteverket-payment.mjs'

const hits = (line: string) => findRuleLines(line, rule).length > 0

describe('skatteverket-payment', () => {
  it.each([
    'if (isSkatteverketPayment(tx, null)) return',
    'if (isSkatteverketPayment(paymentRow(tx), null)) return',
    'rows.filter((row) => isSkatteverketPayment({ ...row, amount: Number(row.amount) }, null))',
    'const text = precedentText(tx, null)',
    ".or('description.ilike.*skatteverket*')",
  ])('catches %s', (line) => {
    expect(hits(line)).toBe(true)
  })

  it.each([
    'if (isSkatteverketPayment(tx, ownOcr)) return',
    'const byHabit = transactions.filter((tx) => !isSkatteverketPayment(tx, ownOcr ?? null))',
    'export function precedentText(tx: RowText, ownOcr: string | null): string | null {',
    '.or(mayPaySkatteverket(ownOcr))',
  ])('leaves %s', (line) => {
    expect(hits(line)).toBe(false)
  })
})
