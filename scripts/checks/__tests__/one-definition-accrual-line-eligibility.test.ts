/**
 * The guard of which invoice lines can carry a periodisering: a door that
 * writes the refusals by hand again is flagged, the home's own map is not.
 */
import { describe, it, expect } from 'vitest'
import { findRuleLines } from '../one-definition.mjs'
import rule from '../one-definition/accrual-line-eligibility.mjs'

const hits = (line: string) => findRuleLines(line, rule).length > 0

describe('accrual-line-eligibility', () => {
  it.each([
    "message: 'Textrader kan inte periodiseras',",
    "message: 'ROT/RUT-rader kan inte periodiseras',",
    "? 'Rader med grön teknik kan inte periodiseras'",
    "message: 'Endast rader med positivt belopp kan periodiseras',",
    'throw new Error("Endast rader med positivt belopp kan periodiseras")',
  ])('flags: %s', (line) => {
    expect(hits(line)).toBe(true)
  })

  it.each([
    'message: ACCRUAL_LINE_REFUSAL_MESSAGES[refusal],',
    "'Ett utlägg kan inte periodiseras, eftersom det bokförs i en enda verifikation när det registreras.',",
    'for (const refusal of invoiceLineAccrualRefusals(item)) {',
  ])('leaves: %s', (line) => {
    expect(hits(line)).toBe(false)
  })
})
