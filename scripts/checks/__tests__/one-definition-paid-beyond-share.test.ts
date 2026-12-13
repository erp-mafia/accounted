/**
 * The guard of "paid beyond its share" catches an outstanding held against
 * the invoice's own sign by hand, and leaves the readers that go through the
 * home or only ask whether something is left.
 */
import { describe, it, expect } from 'vitest'
import { findRuleLines } from '../one-definition.mjs'
import rule from '../one-definition/paid-beyond-share.mjs'

const hits = (line: string) => findRuleLines(line, rule).length > 0

describe('paid-beyond-share', () => {
  it.each([
    'if (Math.sign(outstandingOwn) !== Math.sign(customerShareOwn)) {',
    'if (Math.sign(totalOwn) != Math.sign(asOf.outstandingOwn)) continue',
    'const overpaid = outstandingOwn * shareOwn < 0',
    'return outstanding * totalOwn < 0',
  ])('catches %s', (line) => {
    expect(hits(line)).toBe(true)
  })

  it.each([
    'if (perInvoice && isPaidBeyondShare(outstandingOwn, customerShareOwn)) {',
    'if (Math.abs(outstandingOwn) < ORE_TOLERANCE) continue',
    'const outstanding = roundOre(total * (outstandingOwn / totalOwn))',
    'const sign = totalOwn < 0 ? -1 : 1',
  ])('leaves %s', (line) => {
    expect(hits(line)).toBe(false)
  })
})
