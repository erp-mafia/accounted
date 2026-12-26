/**
 * The bulk-ignore-record guard catches a new write of the ignore flag, on one
 * line or with its fields on lines of their own, and leaves types, filters
 * and reads of the flag alone.
 */
import { describe, it, expect } from 'vitest'
import { findRuleLines } from '../one-definition.mjs'
import rule from '../one-definition/bulk-ignore-record.mjs'

const hits = (source: string) => findRuleLines(source, rule).length > 0

describe('bulk-ignore-record', () => {
  it.each([
    "supabase.from('transactions').update({ is_ignored: true })",
    ".update({ is_business: null, is_ignored: selection.ignored })",
    ".update({\n  is_business: true,\n  is_ignored: false,\n})",
    ".update({\n  is_ignored: ignored\n})",
  ])('catches %s', (source) => {
    expect(hits(source)).toBe(true)
  })

  it.each([
    '  is_ignored: boolean',
    '  is_ignored: boolean | null',
    '    is_ignored: row.is_ignored === true,',
    ".eq('is_ignored', false)",
    "  is_ignored: z.literal(true),",
  ])('leaves %s', (source) => {
    expect(hits(source)).toBe(false)
  })
})
