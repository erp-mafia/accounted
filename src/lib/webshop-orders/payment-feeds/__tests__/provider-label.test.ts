import { describe, expect, it } from 'vitest'
import { paymentFeedLabel } from '../provider-label'

describe('paymentFeedLabel', () => {
  it('names Svea for its checkout, never for the bank', () => {
    expect(paymentFeedLabel('Svea')).toBe('Svea Checkout')
    expect(paymentFeedLabel(' svea ')).toBe('Svea Checkout')
  })

  it("keeps every other provider's own name", () => {
    expect(paymentFeedLabel('Qliro')).toBe('Qliro')
    expect(paymentFeedLabel('Klarna')).toBe('Klarna')
  })
})
