/**
 * The k3-outside-support-code guard catches the outside-support rule written
 * again by hand, from the suffix or as a list of codes, and leaves the codes
 * where the checks raise them and the calls to the home.
 */
import { describe, it, expect } from 'vitest'
import { findRuleLines } from '../one-definition.mjs'
import rule from '../one-definition/k3-outside-support-code.mjs'

const hits = (line: string) => findRuleLines(line, rule).length > 0

describe('k3-outside-support-code', () => {
  it.each([
    'const OUTSIDE_SUPPORT_CODE = /^AR-K3-.+-UNSUPPORTED$/',
    'const held = issues.filter((issue) => issue.code.endsWith(\'-UNSUPPORTED\'))',
    "const STOP = new Set(['AR-K3-STORRE-UNSUPPORTED', 'AR-K3-FIRST-YEAR-UNSUPPORTED'])",
  ])('catches %s', (line) => {
    expect(hits(line)).toBe(true)
  })

  it.each([
    'if (isOutsideSupportCode(code)) return { label: t(\'action_sie\'), href: SIE_EXPORT_HREF }',
    "        'AR-K3-STORRE-UNSUPPORTED',",
    "      code: 'AR-K3-GOING-CONCERN-UNSUPPORTED',",
    "      else if (code === 'PAYMENT_SIGNING_REDIRECT_UNSUPPORTED') setRefusal('redirect')",
  ])('leaves %s', (line) => {
    expect(hits(line)).toBe(false)
  })
})
