/**
 * The suggested-voucher-date guard catches a form opening on the last
 * verifikat's date by hand, and leaves a date the person or a row sets.
 */
import { describe, it, expect } from 'vitest'
import { findRuleLines } from '../one-definition.mjs'
import rule from '../one-definition/suggested-voucher-date.mjs'

const hits = (line: string) => findRuleLines(line, rule).length > 0

describe('suggested-voucher-date', () => {
  it.each([
    'setEntryDate(lastVoucher.entry_date)',
    'setEntryDate(previousEntry?.entry_date ?? todayIsoStockholm())',
    'const [entryDate, setEntryDate] = useState(lastEntry?.entry_date ?? todayIsoStockholm())',
  ])('catches %s', (line) => {
    expect(hits(line)).toBe(true)
  })

  it.each([
    'setEntryDate(e.target.value)',
    'setEntryDate(todayIsoStockholm())',
    'const [entryDate, setEntryDate] = useState(initialDate ?? todayIsoStockholm())',
    'setEntryDate(transaction.date)',
  ])('leaves %s', (line) => {
    expect(hits(line)).toBe(false)
  })
})
