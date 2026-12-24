/**
 * The guard of "a bank line pays Skatteverket" catches a question asked
 * without the company's own OCR, however the row is written, a part of the
 * rule asked of a bank row by hand, and the bank filter written by hand.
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
    'if (isSkatteverketPayment(tx, undefined as never)) return',
    'const text = precedentText(tx, null)',
    'const suggestions = getSuggestedCategories(tx, rules, history, null)',
    '.or(mayPaySkatteverket(null))',
    'return leadWithSkattekonto(list, tx, { inBooks, ownOcr: null })',
    'if (namesSkatteverket(tx.description)) return',
    'if (isSkattekontoBankgiro(tx.counterparty_account)) return',
    'const paysTax = /skatteverket|skv/i.test(tx.original_description ?? "")',
    "const paysTax = tx.description.toLowerCase().includes('skatteverket')",
    ".or('description.ilike.*skatteverket*')",
    ".ilike('description', '%skatteverket%')",
  ])('catches %s', (line) => {
    expect(hits(line)).toBe(true)
  })

  it.each([
    'if (isSkatteverketPayment(tx, ownOcr)) return',
    'const byHabit = transactions.filter((tx) => !isSkatteverketPayment(tx, ownOcr ?? null))',
    'export function precedentText(tx: RowText, ownOcr: string | null): string | null {',
    '.or(mayPaySkatteverket(ownOcr))',
    'let ownOcr: string | null = null',
    // A letter or a supplier, not a bank row.
    'const fromSkatteverket = namesSkatteverket(item.email_from) || namesSkatteverket(supplier?.name)',
    'const paysSkattekonto = isSkattekontoBankgiro(supplier?.bankgiro)',
    "if (/skatteverket|skattekonto/i.test(text)) link(id, 'skatteverket')",
  ])('leaves %s', (line) => {
    expect(hits(line)).toBe(false)
  })
})
