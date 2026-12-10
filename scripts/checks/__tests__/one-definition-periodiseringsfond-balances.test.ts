/**
 * The periodiseringsfond guard catches a journal-line read that starts in the
 * fond accounts (the fonder summed by hand instead of read off the trial
 * balance), and leaves reads of other accounts and the trial balance's rows.
 */
import { describe, it, expect } from 'vitest'
import { findRuleLines } from '../one-definition.mjs'
import rule from '../one-definition/periodiseringsfond-balances.mjs'

const hits = (line: string) => findRuleLines(line, rule).length > 0

describe('periodiseringsfond-balances', () => {
  it.each([
    "q.gte('account_number', '2110').lte('account_number', '2199'),",
    "filterLines: (q) => q.gte('account_number', '2120').lte('account_number', '2129'),",
    ".gte( 'account_number' , '2100' )",
  ])('catches %s', (line) => {
    expect(hits(line)).toBe(true)
  })

  it.each([
    'for (const { accountNumber, opening, closing } of fondMovementsFromTrialBalance(rows)) {',
    "q.gte('account_number', '2150').lte('account_number', '2159'),",
    "q.gte('account_number', '1930')",
    "q.gte('entry_date', '2110-01-01')",
  ])('leaves %s', (line) => {
    expect(hits(line)).toBe(false)
  })
})
