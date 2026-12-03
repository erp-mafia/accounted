/**
 * The behandlingshistorik actor kind guard catches an import read by hand,
 * and leaves the lines that write the event or call the definition.
 */
import { describe, it, expect } from 'vitest'
import { findRuleLines } from '../one-definition.mjs'
import rule from '../one-definition/behandlingshistorik-actor-kind.mjs'

const hits = (line: string) => findRuleLines(line, rule).length > 0

describe('behandlingshistorik-actor-kind', () => {
  it.each([
    "  const imported = e.details.includes('Bokföringssätt: Importerad (SIE)')",
    "  if (e.code === 'journal_entry.imported_correction_history') return 'import'",
    "  const own = e.code !== 'journal_entry.imported_correction_history'",
  ])('catches %s', (line) => {
    expect(hits(line)).toBe(true)
  })

  it.each([
    "      code: 'journal_entry.imported_correction_history',",
    '  migration: IMPORTED_VOUCHER_COMMIT_METHOD,',
    '  const kind = behandlingshistorikActorKind(event)',
  ])('leaves %s', (line) => {
    expect(hits(line)).toBe(false)
  })
})
