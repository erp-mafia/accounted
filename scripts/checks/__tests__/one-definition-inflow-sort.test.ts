/**
 * The inflow-sort guard catches the sorter's destinations, its reminder words
 * or the inbox's bill rule written again, and leaves the calls to the one
 * definition and the unrelated late-payment words elsewhere alone.
 */
import { describe, it, expect } from 'vitest'
import { findRuleLines } from '../one-definition.mjs'
import rule from '../one-definition/inflow-sort.mjs'

const hits = (line: string) => findRuleLines(line, rule).length > 0

describe('inflow-sort', () => {
  it.each([
    "const PLACES = ['inkommande', 'link_invoice', 'task', 'bank_pair', 'dokument']",
    'const REMINDER = /påminnelse|reminder/i',
    "  return kind === 'government_letter' || arkivType === 'other'",
  ])('catches %s', (line) => {
    expect(hits(line)).toBe(true)
  })

  it.each([
    'const decision = sortReading({ door, reading, kindHint, facts })',
    "if (inboxSawABill(item.extracted_data, 'other')) return 'inkommande'",
    'const LATE_PAYMENT_TEXT = /påminnelse|dröjsmål|försen|inkasso|reminder|late (fee|payment)|overdue/i',
  ])('leaves %s', (line) => {
    expect(hits(line)).toBe(false)
  })
})
