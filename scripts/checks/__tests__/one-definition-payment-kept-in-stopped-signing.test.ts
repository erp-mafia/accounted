/**
 * The payment-kept-in-stopped-signing guard catches a stopped signing read by
 * hand, and leaves the callers that ask the definition and the readings of
 * other statuses.
 */
import { describe, it, expect } from 'vitest'
import { findRuleLines } from '../one-definition.mjs'
import rule from '../one-definition/payment-kept-in-stopped-signing.mjs'

const hits = (line: string) => findRuleLines(line, rule).length > 0

describe('payment-kept-in-stopped-signing', () => {
  it.each([
    "return order.status === 'submitted' && Boolean(order.provider_payment_id) && batchStatus === 'failed'",
    "const stopped = signing?.status === 'failed' && row.status === 'submitted'",
    "signing_stopped: row.status === 'submitted' && signing === 'failed',",
    "if (batch.status !== 'failed') continue",
  ])('catches %s', (line) => {
    expect(hits(line)).toBe(true)
  })

  it.each([
    'signing_stopped: isKeptInStoppedSigning(row, signing),',
    "return view.status === 'failed' && (view.sign_anew?.length ?? 0) > 0",
    "statuses.every((s) => s === 'rejected' || s === 'cancelled' || s === 'failed')",
    "if (order.status === 'failed' || order.status === 'rejected') return reason",
  ])('leaves %s', (line) => {
    expect(hits(line)).toBe(false)
  })
})
