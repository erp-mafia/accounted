/**
 * The bank-row-currency guard catches a row's currency falling back to its
 * account's by hand, and leaves the lines that read the definition or name a
 * currency for another reason.
 */
import { describe, it, expect } from 'vitest'
import { findRuleLines } from '../one-definition.mjs'
import rule from '../one-definition/bank-row-currency.mjs'

const hits = (line: string) => findRuleLines(line, rule).length > 0

describe('bank-row-currency', () => {
  it.each([
    'const rowCurrency = (tx.currency || account.currency).toUpperCase()',
    'currency: tx.currency || input.account.currency,',
    'currency: tx.transaction_amount.currency || accountCurrency,',
    "const currency = (stated?.currency ?? accountCurrency ?? 'SEK').toUpperCase()",
    'currency: row.currency ?? cashAccount.currency,',
  ])('catches %s', (line) => {
    expect(hits(line)).toBe(true)
  })

  it.each([
    'const rowCurrency = bankRowCurrency(tx.currency, account.currency)',
    "currency: tx.currency || 'SEK',",
    "const rowCurrency = (raw.currency || stored.currency || 'SEK').toUpperCase()",
    'if (!card.enabled || (currency !== null && card.currency.toUpperCase() !== currency)) {',
    'accountCurrency: account.currency.toUpperCase(),',
  ])('leaves %s', (line) => {
    expect(hits(line)).toBe(false)
  })
})
