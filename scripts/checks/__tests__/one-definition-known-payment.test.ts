/**
 * The known-payment guard catches a hand-written filter for the forecast's
 * known outgoing payments, and leaves the forecast's own tagging and reads
 * that only look alike.
 */
import { describe, it, expect } from 'vitest'
import { findRuleLines } from '../one-definition.mjs'
import rule from '../one-definition/known-payment.mjs'

const hits = (line: string) => findRuleLines(line, rule).length > 0

describe('known-payment', () => {
  it.each([
    "const known = forecast.flows.filter((f) => f.kind === 'known' && !f.estimate)",
    "if (!flow.estimate && flow.kind === 'known') total += flow.amount",
    "return flow.direction === 'out' && flow.kind === 'known'",
  ])('catches %s', (line) => {
    expect(hits(line)).toBe(true)
  })

  it.each([
    'const known = forecast.flows.filter(isKnownPayment)',
    "flows.push({ date, direction: 'out', amount, kind: 'known', source: 'vat', estimate: false })",
    "const inflow = flows.filter((f) => f.direction === 'in')",
    "kind: v.filed ? 'known' : 'derived',",
  ])('leaves %s', (line) => {
    expect(hits(line)).toBe(false)
  })
})
