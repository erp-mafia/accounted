/**
 * The bank-balance guard catches a hand-written comparison of two rows'
 * balances after them, and leaves the reads and the re-read patch that only
 * look alike.
 */
import { describe, it, expect } from 'vitest'
import { findRuleLines } from '../one-definition.mjs'
import rule from '../one-definition/bank-balance-distinct-rows.mjs'

const hits = (line: string) => findRuleLines(line, rule).length > 0

describe('bank-balance-distinct-rows', () => {
  it.each([
    'if (target.balance_after !== r.balance_after) return false',
    'const same = a.balance_after === b?.balance_after',
    'if (!equalOre(Number(a.balance_after), Number(b.balance_after))) continue',
  ])('catches %s', (line) => {
    expect(hits(line)).toBe(true)
  })

  it.each([
    'if (balancesProveDistinctMovements(target, r)) return false',
    'if (row.balance_after == null) return { end: null, closed: false, starts: [] }',
    'if (raw.balance_after != null && !sameOre(stored.balance_after, raw.balance_after)) patch.balance_after = raw.balance_after',
    'balance_after: transaction.balance_after ?? null,',
  ])('leaves %s', (line) => {
    expect(hits(line)).toBe(false)
  })
})
