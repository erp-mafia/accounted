/**
 * The currency-revaluation-not-its-reversal guard catches a door telling a
 * currency revaluation from its återföring by hand, and leaves reads of one
 * of the two fields alone.
 */
import { describe, it, expect } from 'vitest'
import { findRuleLines } from '../one-definition.mjs'
import rule from '../one-definition/currency-revaluation-not-its-reversal.mjs'

const hits = (line: string) => findRuleLines(line, rule).length > 0

describe('currency-revaluation-not-its-reversal', () => {
  it.each([
    "if (entry.source_type === 'currency_revaluation' && entry.source_id == null) return",
    "const own = original.source_id === null && original.source_type === 'currency_revaluation'",
    "const other = row.source_type !== 'currency_revaluation' || row.source_id != null",
    "if (entry.source_type !== 'currency_revaluation' || !entry.source_id) return null",
    "const own = !entry?.source_id && entry?.source_type === 'currency_revaluation'",
  ])('catches %s', (line) => {
    expect(hits(line)).toBe(true)
  })

  it.each([
    "if (entry.source_type !== 'currency_revaluation') return false",
    'if (row.source_id != null || row.entry_date !== monthEnd) return false',
    'if (!row.source_id) continue',
    "if (row.source_type === 'currency_revaluation') return valued.get(row.source_id)",
    "const turnedBack = rows.find((r) => r.source_type === 'currency_revaluation')!.source_id",
    "source_type: 'currency_revaluation',",
  ])('leaves %s', (line) => {
    expect(hits(line)).toBe(false)
  })
})
