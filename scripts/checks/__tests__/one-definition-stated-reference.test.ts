/**
 * The guard of the number a document states: what says that there is none
 * (NA, as BIS Billing 3 asks for where there is no purchase order) is written
 * out in one place, whether it is compared by hand or in a pattern.
 */
import { describe, expect, it } from 'vitest'
import { findRuleLines } from '../one-definition.mjs'
import rule from '../one-definition/stated-reference.mjs'

const hits = (line: string) => findRuleLines(line, rule).length > 0

describe('stated-reference', () => {
  it.each([
    "if (value === 'NA') return null",
    "return reference.toUpperCase() !== 'N/A' ? reference : null",
    "case 'n/a':",
    String.raw`const NONE = /^n\/?a$/i`,
    String.raw`const NO_REFERENCE = /^(n[\s./-]*a\.?|0+|none|null)$/iu`,
    'const NO_ORDER = /^(?:NA|none)$/i',
  ])('flags: %s', (line) => {
    expect(hits(line)).toBe(true)
  })

  it.each([
    'const orderNumber = statedReference(invoice.OrderReference?.ID)',
    "if (country === 'NL') return null",
    "const isNamed = name === 'Nadia'",
    'const NAME = /^name$/i',
    'const PREFIX = /^na[a-z]+/i',
  ])('leaves: %s', (line) => {
    expect(hits(line)).toBe(false)
  })
})
