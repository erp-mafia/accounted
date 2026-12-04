import { describe, expect, it } from 'vitest'
import { STRIPE_MIN_DEFER_MS, deferredFirstCharge } from '../defer'

const NOW = Date.parse('2026-12-03T12:00:00Z')

describe('deferredFirstCharge', () => {
  it("waits for the test's end when Stripe allows it", () => {
    expect(deferredFirstCharge('2026-12-31T22:59:59.000Z', NOW)).toBe('2026-12-31T22:59:59.000Z')
  })

  it("waits until Stripe's earliest allowed moment when the test ends sooner, never charging days it covers", () => {
    expect(deferredFirstCharge('2026-12-04T12:00:00.000Z', NOW)).toBe(new Date(NOW + STRIPE_MIN_DEFER_MS).toISOString())
  })

  it('defers nothing without an end ahead', () => {
    expect(deferredFirstCharge(null, NOW)).toBeNull()
    expect(deferredFirstCharge('2026-12-01T00:00:00.000Z', NOW)).toBeNull()
    expect(deferredFirstCharge('not a date', NOW)).toBeNull()
  })
})
